# Generate the release config outside the checkout so GoReleaser sees a clean tree.
require "yaml"

config = YAML.safe_load(File.read(".goreleaser.yml"))
# The first published branded stable release carries both historical update formats.
if ARGV.fetch(0) == "v0.5.27"
  config["builds"] << config["builds"].first.merge("id" => "compat", "binary" => "multica")
  legacy = config["archives"].first.merge("ids" => ["compat"])
  config["archives"] << legacy.merge("id" => "versioned", "name_template" => "multica-cli-{{ .Version }}-{{ .Os }}-{{ .Arch }}")
  config["archives"] << legacy.merge("id" => "legacy", "name_template" => "multica_{{ .Os }}_{{ .Arch }}")
end
puts YAML.dump(config)
