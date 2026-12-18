# Generate the release config outside the checkout so GoReleaser sees a clean tree.
require "yaml"

config = YAML.safe_load(File.read(".goreleaser.yml"))
# Self-updaters can skip any number of stable releases.
unless ARGV.fetch(0).include?("-")
  config["builds"] << config["builds"].first.merge("id" => "compat", "binary" => "multica")
  legacy = config["archives"].first.merge("ids" => ["compat"])
  config["archives"] << legacy.merge("id" => "versioned", "name_template" => "multica-cli-{{ .Version }}-{{ .Os }}-{{ .Arch }}")
  config["archives"] << legacy.merge("id" => "legacy", "name_template" => "multica_{{ .Os }}_{{ .Arch }}")
end
puts YAML.dump(config)
