# Publish the file list emitted by desktop-release-assets.rb. The only stable
# visibility change is the final edit, after checking GitHub's stored bytes.
require "digest"
require "json"
require "open3"
require "rubygems/version"

REPO = ENV.fetch("GITHUB_REPOSITORY")
TAG, list, notes = ARGV
PREVIEW = TAG.include?("-")
abort "Invalid release tag" unless TAG.match?(/\Av\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?\z/)

def gh(*args)
  output, status = Open3.capture2("gh", *args)
  abort "GitHub #{args.first} request failed" unless status.success?
  output
end

def release(*args)
  gh("release", *args, "--repo", REPO)
end

def check_destination
  latest = JSON.parse(gh("api", "repos/#{REPO}/releases/latest")).fetch("tag_name")
  abort "Refusing to roll back Latest" unless Gem::Version.new(TAG[1..]) > Gem::Version.new(latest[1..])
  info = JSON.parse(release("view", TAG, "--json", "databaseId,isDraft,isPrerelease,tagName"))
  unless info.fetch("tagName") == TAG && info.fetch("isDraft") && !info.fetch("isPrerelease")
    abort "Expected a stable CLI draft"
  end
  info.fetch("databaseId")
end

def remote_assets(id, names)
  pages = gh("api", "--paginate", "--slurp", "repos/#{REPO}/releases/#{id}/assets?per_page=100")
  assets = JSON.parse(pages).flatten.to_h { |asset| [asset.fetch("name"), asset] }
  extra = assets.keys.grep(/\A(?:MissionOS-Compat-|latest.*\.yml\z)|\.exe\z/i) - names
  abort "Unexpected desktop assets in draft: #{extra.join(', ')}" unless extra.empty?
  assets
end

def verify_asset(assets, name, digest, size = nil)
  file = assets.fetch(name)
  unless file["state"] == "uploaded" && file.fetch("size").positive? &&
         (!size || file["size"] == size) && file["digest"] == "sha256:#{digest}"
    abort "GitHub asset missing or corrupt: #{name}"
  end
end

def verify_cli(assets)
  checksums = release("download", TAG, "--pattern", "checksums.txt", "--output", "-")
  verify_asset(assets, "checksums.txt", Digest::SHA256.hexdigest(checksums), checksums.bytesize)
  hashes = checksums.lines.to_h do |line|
    digest, name = line.split
    abort "Malformed CLI checksum" unless name && digest.match?(/\A[0-9a-f]{64}\z/)
    [name, digest]
  end
  %w[darwin linux windows].product(%w[amd64 arm64]).each do |os, arch|
    ext = os == "windows" ? "zip" : "tar.gz"
    ["MissionOS-CLI-#{TAG[1..]}-#{os}-#{arch}", "multica-cli-#{TAG[1..]}-#{os}-#{arch}", "multica_#{os}_#{arch}"].each do |base|
      name = "#{base}.#{ext}"
      verify_asset(assets, name, hashes.fetch(name))
    end
  end
end

def upload(path)
  args = ["gh", "release", "upload", TAG, path, "--repo", REPO]
  args << "--clobber"
  3.times do |attempt|
    if system(*args)
      sleep 8
      return
    end
    sleep (attempt + 1) * 20
  end
  abort "Failed to upload #{path}"
end

paths = File.readlines(list, chomp: true)
channel = PREVIEW ? "latest-lechun-preview" : "latest-lechun"
feeds = ["", "-arm64", "-mac", "-x64-mac", "-linux", "-linux-arm64"].map { |suffix| "#{channel}#{suffix}.yml" }
feeds.concat(%w[latest.yml latest-arm64.yml]) unless PREVIEW
actual = paths.grep(/\.yml\z/).map { |path| File.basename(path) }
abort "Unexpected desktop manifests" unless actual.sort == feeds.sort
if PREVIEW
  unless system("gh", "release", "view", TAG, "--repo", REPO, out: File::NULL)
    release("create", TAG, "--verify-tag", "--title", "MissionOS #{TAG}", "--prerelease",
            "--notes", "MissionOS desktop installers for macOS, Windows and Linux.")
  end
  abort "Expected a prerelease" unless release("view", TAG, "--json", "isPrerelease", "-q", ".isPrerelease").strip == "true"
  paths.each { |path| upload(path) }
  exit
end

expected = paths.to_h { |path| [File.basename(path), [Digest::SHA256.file(path).hexdigest, File.size(path)]] }
id = check_destination
assets = remote_assets(id, expected.keys)
verify_cli(assets)
packages, manifests = paths.partition { |path| !path.end_with?(".yml") }
[packages, manifests].each do |batch|
  batch.each do |path|
    upload(path)
  end
  assets = remote_assets(id, expected.keys)
  batch.each do |path|
    name = File.basename(path)
    verify_asset(assets, name, *expected.fetch(name))
  end
end
expected.each { |name, metadata| verify_asset(assets, name, *metadata) }
verify_cli(assets)
abort "Release changed during upload" unless check_destination == id
release("edit", TAG, "--title", "MissionOS #{TAG}", "--notes-file", notes, "--draft=false", "--latest")
