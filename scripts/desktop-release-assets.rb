# Print upload paths only after checking the entire desktop release.
require "digest"
require "yaml"

tag, root = ARGV
version = tag.delete_prefix("v")
preview = version.include?("-")
channel = preview ? "latest-lechun-preview" : "latest-lechun"
prefix = preview ? "MissionOS-Preview" : "MissionOS"

# Each feed must point to an updater package for its own architecture.
targets = {
  "mac" => %w[mac-arm64.zip mac-arm64.dmg],
  "x64-mac" => %w[mac-x64.zip mac-x64.dmg],
  "" => %w[windows-x64.exe],
  "arm64" => %w[windows-arm64.exe],
  "linux" => %w[linux-x86_64.AppImage linux-amd64.deb linux-x86_64.rpm],
  "linux-arm64" => %w[linux-arm64.AppImage linux-arm64.deb linux-aarch64.rpm]
}

paths = {}
Dir.glob(File.join(root, "**", "*")).each do |file|
  next unless File.file?(file)
  name = File.basename(file)
  abort "Duplicate or empty release asset: #{name}" if paths.key?(name) || File.zero?(file)
  paths[name] = file
end

packages = []
feeds = []
targets.each do |suffix, formats|
  feed = [channel, suffix].reject(&:empty?).join("-") + ".yml"
  feeds << feed
  names = formats.map { |format| "#{prefix}-#{version}-#{format}" }
  packages.concat(names)
  names.each { |name| paths.fetch(name) }
  data = YAML.safe_load(File.read(paths.fetch(feed)))
  abort "Wrong version in #{feed}" unless data.fetch("version") == version
  files = data.fetch("files")
  urls = files.map { |item| item.fetch("url") }
  abort "Wrong update target in #{feed}" unless urls.sort == names.sort && data["path"] == names.first
  files.each do |item|
    name = item.fetch("url")
    abort "Size mismatch for #{name}" if item.key?("size") && item["size"] != File.size(paths.fetch(name))
    hash = Digest::SHA512.file(paths.fetch(name)).base64digest
    abort "SHA512 mismatch for #{name}" unless item.fetch("sha512") == hash
  end
  primary = files.find { |item| item["url"] == data["path"] }
  abort "Invalid legacy update fields in #{feed}" unless primary && primary["sha512"] == data["sha512"]
end

# Older Windows updaters request these names on every Latest release.
# Copy the verified bytes, including the exact URL, size and both hashes.
aliases = preview ? {} : { "latest.yml" => "latest-lechun.yml", "latest-arm64.yml" => "latest-lechun-arm64.yml" }
blockmaps = packages.map { |name| "#{name}.blockmap" } & paths.keys
unexpected = paths.keys - packages - blockmaps - feeds - aliases.keys
abort "Unexpected assets: #{unexpected.join(', ')}" unless unexpected.empty?
aliases.each do |name, source|
  bytes = File.binread(paths.fetch(source))
  if paths.key?(name)
    abort "Conflicting Windows manifest: #{name}" unless File.binread(paths.fetch(name)) == bytes
  else
    paths[name] = File.join(root, name)
    File.open(paths[name], "wbx") { |file| file.write(bytes) }
  end
  feeds << name
end
(packages + blockmaps + feeds).each { |name| puts paths.fetch(name) }
