import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const desktop = readFileSync(new URL("../.github/workflows/desktop-release.yml", import.meta.url), "utf8");

function metadataScript() {
  const step = workflow.match(/      - name: Validate tag name\n([\s\S]*?)(?=\n      - name:)/)?.[1];
  const script = step?.split("        run: |\n")[1];
  assert.ok(script, "release metadata validation must remain executable in isolation");
  return script.split("\n").map((line) => line.replace(/^          /, "")).join("\n");
}

function withRepo(run) {
  const cwd = mkdtempSync(join(tmpdir(), "missionos-release-policy-"));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    git("init", "-b", "main");
    git("-c", "user.name=Release test", "-c", "user.email=release-test@example.invalid", "commit", "--allow-empty", "-m", "fixture");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const output = join(cwd, "outputs");
    const validate = (tag, event = "workflow_dispatch", refType = "branch") => spawnSync("bash", ["-e", "-o", "pipefail", "-c", metadataScript()], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, RELEASE_TAG: tag, GITHUB_REF_NAME: "main", GITHUB_REF_TYPE: refType, GITHUB_EVENT_NAME: event, DEFAULT_BRANCH: "main", GITHUB_OUTPUT: output },
    });
    run({ git, validate, output });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("manual recovery is additive and publishing checkouts use the verified commit", () => {
  assert.match(workflow, /^  workflow_dispatch:\n    inputs:\n      tag:/m);
  assert.match(workflow, /RELEASE_TAG:.*inputs\.tag.*github\.ref_name/);
  assert.match(workflow, /commit_sha: \$\{\{ steps\.release_meta\.outputs\.commit_sha \}\}/);
  for (const checkout of workflow.matchAll(/uses: actions\/checkout@[^\n]+\n([\s\S]*?)(?=\n      - name:|\n  [a-z]|$)/g)) {
    assert.match(checkout[1], /ref: \$\{\{ (github\.event\.repository\.default_branch|steps\.release_meta\.outputs\.commit_sha|needs\.verify\.outputs\.commit_sha) \}\}/);
  }
  assert.doesNotMatch(workflow, /\$GITHUB_REF_NAME|\$\{GITHUB_REF_NAME\}/);
  assert.match(workflow, /ALLOW_VULN_BYPASS_FOR_TAG != env\.RELEASE_TAG/);
  assert.match(workflow, /run: go tool govulncheck \.\/\.\.\./);
  assert.doesNotMatch(workflow, /COMMIT=\$\{\{ github\.sha \}\}|type=sha,prefix=sha-/);
  assert.match(workflow, /COMMIT=\$\{\{ needs\.verify\.outputs\.commit_sha \}\}/);
});

test("manual recovery resolves an existing annotated beta tag without using main as the version", () => withRepo(({ git, validate, output }) => {
  git("-c", "user.name=Release test", "-c", "user.email=release-test@example.invalid", "tag", "-a", "v0.5.3-beta.7", "-m", "annotated preview");
  const result = validate("v0.5.3-beta.7");
  assert.equal(result.status, 0, result.stderr);
  const fields = readFileSync(output, "utf8");
  assert.match(fields, /^tag_name=v0\.5\.3-beta\.7$/m);
  assert.match(fields, /^is_stable=false$/m);
  assert.ok(fields.includes(`commit_sha=${git("rev-parse", "HEAD")}`));
}));

test("automatic tag pushes and stable tags on main retain the original release path", () => withRepo(({ git, validate, output }) => {
  git("tag", "v0.5.3");
  const result = validate("v0.5.3", "push", "tag");
  assert.equal(result.status, 0, result.stderr);
  assert.match(readFileSync(output, "utf8"), /^is_stable=true$/m);
}));

test("recovery rejects missing tags, branches, malformed input and non-tag push events", () => withRepo(({ validate }) => {
  for (const tag of ["main", "v0.5.3-beta.999", "v0.5.3;echo unsafe", "v0.5.3\nextra"]) {
    assert.notEqual(validate(tag).status, 0, tag);
  }
  assert.notEqual(validate("v0.5.3", "push", "branch").status, 0);
}));

test("stable recovery rejects a tagged commit outside main", () => withRepo(({ git, validate }) => {
  git("checkout", "-b", "fixture-other");
  git("-c", "user.name=Release test", "-c", "user.email=release-test@example.invalid", "commit", "--allow-empty", "-m", "not on main");
  git("tag", "v0.5.3");
  assert.notEqual(validate("v0.5.3").status, 0);
}));

test("desktop packaging uses a patched toolchain and scans the exact tagged source before building", () => {
  assert.match(desktop, /go-version: "1\.26\.x"\n\s+check-latest: true/);
  assert.match(desktop, /name: Scan Go vulnerabilities[\s\S]*?working-directory: server\n\s+run: go tool govulncheck \.\/\.\.\./);
  assert.ok(desktop.indexOf("name: Scan Go vulnerabilities") < desktop.indexOf("name: Build signed macOS installer"));
});

test("desktop builds use the source verified by the runtime tests and exercise Windows login", () => {
  const [verify, build] = desktop.split("\n  build:\n");
  assert.match(verify, /git checkout --detach "refs\/tags\/\$RELEASE_TAG"[\s\S]*git rev-parse HEAD/);
  const goTests = verify.split("\n").find((line) => line.includes("run: go test "));
  assert.match(goTests, /WorkBuddy.*CodexStaticModels.*DshDiscovery/);
  assert.ok(verify.indexOf(goTests) > verify.indexOf("git checkout --detach"));
  assert.match(verify, /vitest run workbuddy --passWithNoTests=false/);
  assert.match(verify, /vitest run .*create-agent-dialog\.test\.tsx .*model-dropdown\.test\.tsx/);
  assert.match(build, /needs: verify[\s\S]*ref: \$\{\{ needs.verify.outputs.commit \}\}/);
  assert.match(build, /name: Test Windows WorkBuddy[\s\S]*TestWorkBuddyCLILogin\|TestWorkBuddyDefaultAuthorization[\s\S]*name: Build Windows/);
  assert.match(build, /sha256sum --check -[\s\S]*test-windows-upgrade.ps1/);
  const checks = readFileSync("scripts/test-windows-upgrade.ps1", "utf8");
  assert.match(checks, /'--updated', '\/S'/);
  assert.match(checks, /legacy\.exe/);
  assert.match(checks, /current\.exe/);
  assert.match(checks, /DisplayVersion/);
  assert.doesNotMatch(desktop, /agentintegration|MULTICA_RUN_REAL_AGENT_SMOKE/);
});

test("Windows upgrade checks accept an absent uninstall key but keep registry errors fatal", () => {
  const checks = readFileSync("scripts/test-windows-upgrade.ps1", "utf8");
  const lookup = checks.split("function Get-InstallEntries {")[1].split("\n}")[0];
  assert.match(lookup, /try\s*\{\s*\$null = Get-Item -LiteralPath \$uninstall -ErrorAction Stop\s*\}\s*catch \[System\.Management\.Automation\.ItemNotFoundException\]\s*\{\s*return\s*\}\s*Get-ItemProperty "\$uninstall\\\*"/);
  assert.doesNotMatch(lookup, /SilentlyContinue|ErrorAction Ignore/);
  assert.match(checks, /if \(\$entries\.Count -ne 1/);
});

test("Windows diagnostic builds compare both installers without publishing or relaxing exit checks", () => {
  const diagnostic = readFileSync(".github/workflows/windows-upgrade-diagnostics.yml", "utf8");
  assert.match(diagnostic, /contents: read/);
  assert.match(diagnostic, /--win --x64 --publish never/);
  assert.doesNotMatch(diagnostic, /contents: write|upload-artifact|--arm64|continue-on-error/);
  assert.equal(diagnostic.match(/test-windows-upgrade\.ps1 -Arch x64/g)?.length, 2);
  const checks = readFileSync("scripts/test-windows-upgrade.ps1", "utf8");
  assert.match(checks, /Invoke-Setup 'duplicate registration' .*\$update 2/);
  assert.match(checks, /Invoke-Setup 'duplicate profile' .*\$update 2/);
  assert.match(checks, /if \(\$process.ExitCode -ne \$Expected\).*?Show-SetupCrash.*?throw /s);
});

function desktopScript(name) {
  const step = desktop.split(`      - name: ${name}\n`)[1].split("\n      - name:")[0];
  return step.split("        run: |\n")[1];
}

test("one Mac runner signs both architectures and cleans up the macOS 26 keychain on failure", () => {
  assert.equal(desktop.match(/- platform: mac\n/g)?.length, 1);
  assert.match(desktop, /- platform: mac\n\s+arch: arm64-x64\n\s+runner: macos-15/);
  const script = desktopScript("Build signed macOS installers");
  const runner = mkdtempSync(join(tmpdir(), "desktop-signing-"));
  const mocks = `
    sw_vers() { echo "$MACOS_VERSION"; }
    security() {
      [[ "$MACOS_VERSION" == 26.* ]] || return 20
      case "$1" in
        create-keychain) password=$3; touch "$4" ;;
        unlock-keychain) [[ "$3" == "$password" ]] ;;
        import)
          [[ "$(cat "$2")" == certificate && "$*" == *" -P fixture-password"* ]] || return 25
          echo imported >&2 ;;
        set-key-partition-list)
          [[ "$password" != fixture-password && "$*" == *" -k $password "* ]] || return 21
          echo configured >&2 ;;
        delete-keychain) echo deleted >&2 ;;
      esac
    }
    pnpm() {
      [[ "$*" == *"package:lechun-preview -- --mac --arm64 --x64 -c.forceCodeSigning=true"* ]] || return 22
      if [[ "$MACOS_VERSION" == 26.* ]]; then
        [[ -f "$CSC_KEYCHAIN" && -z "\${CSC_LINK-}" && -z "\${CSC_KEY_PASSWORD-}" ]] || return 23
      else
        [[ -z "\${CSC_KEYCHAIN-}" && -n "$CSC_LINK" && "$CSC_KEY_PASSWORD" == fixture-password ]] || return 24
      fi
      return "$BUILD_STATUS"
    }
  `;
  try {
    for (const [version, status] of [["15.7", 0], ["26.1", 0], ["26.1", 42]]) {
      const result = spawnSync("bash", ["-c", mocks + script], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH, RUNNER_TEMP: runner, RELEASE_TAG: "v1.0.0-beta.1",
          MACOS_VERSION: version, BUILD_STATUS: String(status),
          CSC_LINK: Buffer.from("certificate").toString("base64"), CSC_KEY_PASSWORD: "fixture-password",
        },
      });
      assert.equal(result.status, status, result.stderr);
      assert.equal(result.stderr.trim(), version.startsWith("26.") ? "imported\nconfigured\ndeleted" : "");
      assert.deepEqual(readdirSync(runner), []);
    }
  } finally {
    rmSync(runner, { recursive: true, force: true });
  }
});

test("macOS verification requires both installers and checks both notarization tickets", () => {
  const script = desktopScript("Verify macOS Developer ID signature and notarization");
  const cwd = mkdtempSync(join(tmpdir(), "desktop-verify-"));
  const mocks = `
    set -eu
    for arch in arm64 x64; do
      output="apps/desktop/dist/mac-$arch"
      app="$output/mac/MissionOS Preview.app"
      bin="$app/Contents/Resources/app.asar.unpacked/resources/bin"
      mkdir -p "$bin"
      for cli in missionos multica; do touch "$bin/$cli"; chmod +x "$bin/$cli"; done
      if [[ "$MISSING" != "$arch" ]]; then
        echo fixture > "$output/MissionOS-Preview-1.0.0-beta.1-mac-$arch.dmg"
      fi
    done
    codesign() {
      echo 'Authority=Developer ID Application: Beijing Chaoti Yueqian Technology Co., Ltd. (664B2JZZP9)'
      echo 'TeamIdentifier=664B2JZZP9'
    }
    plutil() { echo "MissionOS Preview"; }
    lipo() {
      [[ "$2" == -verify_arch ]] || return 1
      case "$1" in
        */mac-arm64/*) [[ "$3" == arm64 ]] ;;
        */mac-x64/*) [[ "$3" == x86_64 ]] ;;
        *) return 1 ;;
      esac
    }
    xcrun() { echo "$*"; }
    spctl() { echo 'source=Notarized Developer ID'; }
  `;
  try {
    const verify = (missing) => spawnSync("bash", ["-c", mocks + script], {
      cwd, encoding: "utf8", env: { PATH: process.env.PATH, RELEASE_TAG: "v1.0.0-beta.1", MISSING: missing },
    });
    assert.notEqual(verify("x64").status, 0);
    const result = verify("");
    assert.equal(result.status, 0, result.stderr);
    for (const arch of ["arm64", "x64"]) {
      assert.ok(result.stdout.includes(`stapler validate apps/desktop/dist/mac-${arch}/mac/MissionOS Preview.app`));
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("only the manual desktop workflow builds installers", () => {
  assert.doesNotMatch(workflow, /^  desktop:|scripts\/package\.mjs/m);
  for (const os of ["linux", "windows"]) {
    for (const arch of ["x64", "arm64"]) {
      assert.ok(desktop.includes("- platform: " + os + "\n            arch: " + arch));
    }
  }
  assert.match(desktop, /ruby scripts\/desktop-release-assets.rb/);
  assert.doesNotMatch(desktop, /builder-debug\.yml|multica-desktop-/);
});

test("every stable CLI release includes both legacy archives", () => {
  for (const tag of ["v0.5.26", "v0.5.26-beta.8", "v3.1.0"]) {
    const config = execFileSync("ruby", ["scripts/cli-release-config.rb", tag], { encoding: "utf8" });
    assert.match(config, /binary: missionos/);
    assert.match(config, /project_name: MissionOS/);
    assert.match(config, /\.ProjectName }}-CLI-/);
    assert.equal(config.includes("binary: multica"), !tag.includes("-"));
    assert.equal(config.includes("multica-cli-"), !tag.includes("-"));
    assert.equal(config.includes("multica_{{"), !tag.includes("-"));
  }
});

for (const preview of [false, true]) {
  const version = preview ? "0.5.26-beta.8" : "0.5.26";
  test("validates all packages before uploading manifests for " + version, () => {
    const dir = mkdtempSync(join(tmpdir(), "desktop-release-"));
    const run = () => spawnSync("ruby", ["scripts/desktop-release-assets.rb", "v" + version, dir], { encoding: "utf8" });
    const prefix = (preview ? "MissionOS-Preview-" : "MissionOS-") + version + "-";
    const channel = preview ? "latest-lechun-preview" : "latest-lechun";
    const targets = {
      "-mac": ["mac-arm64.zip", "mac-arm64.dmg"],
      "-x64-mac": ["mac-x64.zip", "mac-x64.dmg"],
      "": ["windows-x64.exe"],
      "-arm64": ["windows-arm64.exe"],
      "-linux": ["linux-x86_64.AppImage", "linux-amd64.deb", "linux-x86_64.rpm"],
      "-linux-arm64": ["linux-arm64.AppImage", "linux-arm64.deb", "linux-aarch64.rpm"],
    };
    try {
      function writeDistribution(channel, prefix) {
        for (const [suffix, formats] of Object.entries(targets)) {
          const files = formats.map((format) => {
            const url = prefix + format;
            writeFileSync(join(dir, url), url);
            return { url, sha512: createHash("sha512").update(url).digest("base64") };
          });
          writeFileSync(join(dir, channel + suffix + ".yml"), JSON.stringify({
            version, files, path: files[0].url, sha512: files[0].sha512,
          }));
        }
      }
      writeDistribution(channel, prefix);
      writeFileSync(join(dir, prefix + "windows-x64.exe.blockmap"), "blockmap");
      const result = run();
      assert.equal(result.status, 0, result.stderr);
      const paths = result.stdout.trim().split("\n");
      assert.equal(paths.length, preview ? 19 : 21);
      assert.ok(paths.slice(preview ? -6 : -8).every((path) => path.endsWith(".yml")));
      assert.equal(new Set(paths).size, paths.length);
      assert.equal(paths.filter((path) => path.endsWith(".exe")).length, 2);
      const aliases = ["latest.yml", "latest-arm64.yml"];
      if (preview) {
        assert.ok(aliases.every((name) => !paths.includes(join(dir, name))));
      } else {
        for (const name of aliases) {
          assert.ok(paths.includes(join(dir, name)));
          assert.deepEqual(readFileSync(join(dir, name)),
            readFileSync(join(dir, name.replace("latest", "latest-lechun"))));
        }
        assert.equal(run().status, 0, "validation is repeatable");
        const oldFeed = join(dir, "latest.yml");
        const valid = readFileSync(oldFeed);
        writeFileSync(oldFeed, readFileSync(join(dir, "latest-arm64.yml")));
        assert.match(run().stderr, /Conflicting Windows manifest/);
        writeFileSync(oldFeed, valid);
      }
      const primary = join(dir, channel + ".yml");
      const original = readFileSync(primary);
      const wrong = JSON.parse(original);
      wrong.path = wrong.files[0].url = prefix + "windows-arm64.exe";
      writeFileSync(primary, JSON.stringify(wrong));
      assert.match(run().stderr, /Wrong update target/);
      writeFileSync(primary, original);
      writeFileSync(join(dir, prefix + "mac-arm64.zip"), "corrupt");
      const failure = run();
      assert.notEqual(failure.status, 0);
      assert.match(failure.stderr, /SHA512 mismatch/);
      assert.equal(failure.stdout, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("stable CLI uploads only to a draft and desktop is the sole promotion gate", () => {
  assert.match(workflow, /is_stable == 'true' && '--skip=publish'/);
  assert.match(workflow, /gh release create .*--draft/);
  assert.doesNotMatch(workflow, /--latest\b/);
  assert.doesNotMatch(desktop, /matrix.distribution|compat\.yml|backfill/i);
  assert.equal(desktop.match(/- platform: /g).length, 5);
  for (const source of [desktop, workflow]) assert.match(source, /stable-release-assets/);
  assert.match(desktop, /desktop-release-assets.rb.*\n\s+ruby scripts\/publish-desktop-release.rb/);
});

test("promotion verifies remote content, protects live releases and requires both Windows aliases", () => {
  const cwd = mkdtempSync(join(tmpdir(), "desktop-publish-"));
  const list = join(cwd, "list");
  const names = ["MissionOS-2.0.0-windows-x64.exe", "MissionOS-2.0.0-windows-arm64.exe",
    "latest.yml", "latest-arm64.yml"];
  for (const suffix of ["", "-arm64", "-mac", "-x64-mac", "-linux", "-linux-arm64"]) {
    names.push("latest-lechun" + suffix + ".yml");
  }
  const files = names.map((name) => join(cwd, name));
  // Intercept both subprocess entry points. No credentials or network in this test.
  const fake = String.raw`
require "digest"
require "json"
require "open3"
SCENARIO = ENV.fetch("SCENARIO")
def asset(name, bytes)
  { name: name, size: bytes.bytesize, digest: "sha256:" + Digest::SHA256.hexdigest(bytes), state: "uploaded" }
end
ASSETS = {}
SUMS = +""
%w[darwin linux windows].product(%w[amd64 arm64]).each do |os, arch|
  ext = os == "windows" ? "zip" : "tar.gz"
  ["MissionOS-CLI-2.0.0-#{os}-#{arch}", "multica-cli-2.0.0-#{os}-#{arch}", "multica_#{os}_#{arch}"].each do |base|
    name = "#{base}.#{ext}"
    ASSETS[name] = asset(name, name)
    SUMS << "#{Digest::SHA256.hexdigest(name)}  #{name}\n"
  end
end
ASSETS["checksums.txt"] = asset("checksums.txt", SUMS)
ASSETS.delete("MissionOS-CLI-2.0.0-windows-amd64.zip") if SCENARIO == "missing-cli"
ASSETS["extra"] = asset("MissionOS-Compat-2.0.0-windows-x64.exe", "old") if SCENARIO == "duplicate-installer"
ASSETS["extra"] = asset("latest-mac.yml", "old") if SCENARIO == "extra-manifest"
def Open3.capture2(cmd, *args)
  raise unless cmd == "gh"
  output = case args.first(2)
  when ["api", "repos/example/repo/releases/latest"]
    { tag_name: SCENARIO == "rollback" ? "v3.0.0" : "v1.0.0" }.to_json
  when ["release", "view"]
    { databaseId: 1, tagName: "v2.0.0", isPrerelease: false, isDraft: SCENARIO != "published" }.to_json
  when ["release", "download"] then SUMS
  when ["api", "--paginate"] then [ASSETS.values].to_json
  when ["release", "edit"]
    raise unless args.include?("--latest") && args.include?("--draft=false")
    puts "promote"
    ""
  else raise args.inspect
  end
  [output, Struct.new(:success?).new(true)]
end
def sleep(*) end
def system(cmd, *args)
  raise unless cmd == "gh" && args.first(2) == ["release", "upload"]
  name = File.basename(args[3])
  puts "upload #{name}"
  return false if SCENARIO == "upload-failed"
  bad = (SCENARIO == "corrupt-feed" && name == "latest.yml") ||
        (SCENARIO == "corrupt-exe" && name.end_with?(".exe"))
  ASSETS[name] = asset(name, bad ? "corrupt" : name)
  true
end
`;
  try {
    files.forEach((file, i) => writeFileSync(file, names[i]));
    writeFileSync(list, files.join("\n"));
    const stub = join(cwd, "fake.rb");
    writeFileSync(stub, fake);
    const run = (scenario) => spawnSync("ruby", [
      "-r", stub, "scripts/publish-desktop-release.rb", "v2.0.0", list, "notes",
    ], { encoding: "utf8", env: { PATH: process.env.PATH, SCENARIO: scenario, GITHUB_REPOSITORY: "example/repo" } });
    const complete = run("success");
    assert.equal(complete.status, 0, complete.stderr);
    assert.equal(complete.stdout, names.map((name) => "upload " + name + "\n").join("") + "promote\n");
    for (const scenario of ["missing-cli", "rollback", "published", "duplicate-installer", "extra-manifest",
      "upload-failed", "corrupt-exe", "corrupt-feed"]) {
      const result = run(scenario);
      assert.notEqual(result.status, 0, scenario);
      assert.doesNotMatch(result.stdout, /promote/);
      if (scenario !== "corrupt-feed") assert.doesNotMatch(result.stdout, /upload latest/);
      if (!["upload-failed", "corrupt-exe", "corrupt-feed"].includes(scenario)) assert.equal(result.stdout, "");
    }
    writeFileSync(list, files.join("\n").replace("/latest.yml", "/latest-mac.yml"));
    const missing = run("success");
    assert.notEqual(missing.status, 0);
    assert.equal(missing.stdout, "");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
