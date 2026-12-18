import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  builderArgsForTarget,
  deriveVersion,
  DESCRIBE_ARGS,
  envWithLocalBins,
  normalizeGitVersion,
  parsePackageArgs,
  resolveBuildMatrix,
  stripLeadingSeparator,
  updateChannelForTarget,
} from "./package.mjs";
import { stripForwardedSeparator } from "./package-lechun.mjs";
import {
  applyReleaseRuntimeConfig,
  isPrereleaseTag,
  resolveReleaseRuntimeConfig,
} from "./release-runtime-config.mjs";

describe("Desktop distribution", () => {
  it.each([
    ["compat", "MissionOS", "ai.multica.desktop"],
    ["lechun", "MissionOS", "ai.multica.desktop.lechun"],
    ["lechun-preview", "MissionOS Preview", "ai.multica.desktop.lechun.preview"],
  ])("resolves %s installer branding after inheritance", async (variant, name, appId) => {
    const require = createRequire(import.meta.url);
    const builder = createRequire(require.resolve("electron-builder"));
    const { getConfig, validateConfiguration } = builder("app-builder-lib/out/util/config/config");
    const config = await getConfig(resolve(fileURLToPath(import.meta.url), "../.."), `electron-builder.${variant}.yml`, {
      extraMetadata: { version: "0.5.26" },
    });
    await validateConfiguration(config, { isEnabled: false });
    const prefix = variant === "compat" ? "MissionOS-Compat" : name.replace(" ", "-");
    if (variant === "compat") {
      expect(config).toMatchObject({
        protocols: [{ schemes: ["multica"] }],
        extraMetadata: { multicaDesktopVariant: "official" },
        deb: { packageName: "multica" },
        rpm: { packageName: "Multica" },
      });
    }
    expect(config).toMatchObject({
      appId,
      productName: name,
      extraMetadata: { productName: name },
      publish: { channel: variant === "compat" ? "latest" : `latest-${variant}` },
      mac: {
        target: ["dmg", "zip"],
        artifactName: prefix + "-${version}-mac-${arch}.${ext}",
      },
      dmg: { artifactName: prefix + "-${version}-mac-${arch}.${ext}" },
      linux: {
        target: ["AppImage", "deb", "rpm"],
        artifactName: prefix + "-${version}-linux-${arch}.${ext}",
        desktop: { entry: { StartupWMClass: name } },
      },
      win: {
        target: ["nsis"],
        executableName: name,
        artifactName: prefix + "-${version}-windows-${arch}.${ext}",
      },
      nsis: { shortcutName: name, uninstallDisplayName: name },
    });
  });
});

describe("stable GitHub updates", () => {
  afterEach(() => vi.unstubAllEnvs());
  it.each(["latest", "latest-lechun"].flatMap((channel) => [
    ["darwin", "arm64", channel + "-mac.yml", "mac-arm64.zip", channel],
    ["darwin", "x64", channel + "-x64-mac.yml", "mac-x64.zip", channel + "-x64"],
    ["win32", "x64", channel + ".yml", "windows-x64.exe", channel],
    ["win32", "arm64", channel + "-arm64.yml", "windows-arm64.exe", channel + "-arm64"],
    ["linux", "x64", channel + "-linux.yml", "linux-x86_64.AppImage", channel],
    ["linux", "arm64", channel + "-linux-arm64.yml", "linux-arm64.AppImage", channel],
  ]))("resolves renamed %s %s packages from %s", async (platform, arch, feed, suffix, channel) => {
    vi.stubEnv("TEST_UPDATER_ARCH", arch);
    const { GitHubProvider } = createRequire(import.meta.url)("electron-updater/out/providers/GitHubProvider");
    const compat = !channel.startsWith("latest-lechun");
    const target = { platform: { darwin: "mac", win32: "win", linux: "linux" }[platform], arch };
    const args = builderArgsForTarget(target, parsePackageArgs([]), "2.1.0", {
      variant: compat ? "official" : "lechun",
    });
    if (channel !== "latest") expect(args).toContain("-c.publish.channel=" + channel);
    const base = "/lechun-dev/multica/releases";
    const name = (compat ? "MissionOS-Compat-" : "MissionOS-") + "2.1.0-" + suffix;
    const executor = {
      async request({ path }) {
        if (path === base + ".atom") {
          return '<feed><entry><link href="https://github.com/lechun-dev/multica/releases/tag/v2.1.0"/></entry></feed>';
        }
        if (path === base + "/latest") return JSON.stringify({ tag_name: "v2.1.0" });
        expect(path).toBe(base + "/download/v2.1.0/" + feed);
        return JSON.stringify({ version: "2.1.0", files: [{ url: name, sha512: "digest" }] });
      },
    };
    const provider = new GitHubProvider(
      { owner: "lechun-dev", repo: "multica", provider: "github" },
      { channel: channel === "latest" ? null : channel, allowPrerelease: false, currentVersion: "0.4.1" },
      { platform, executor },
    );
    const info = await provider.getLatestVersion();
    const [file] = provider.resolveFiles(info);
    expect(file.url.pathname).toBe(base + "/download/v2.1.0/" + name);
    expect(file.info.sha512).toBe("digest");
  });
});

describe("release runtime config", () => {
  it("recognizes semver prerelease tags only", () => {
    expect(isPrereleaseTag("v0.4.71-beta.6")).toBe(true);
    expect(isPrereleaseTag("v0.4.71")).toBe(false);
    expect(isPrereleaseTag("release-beta.6")).toBe(false);
  });

  it("uses the private staging deployment for prerelease builds", () => {
    expect(resolveReleaseRuntimeConfig("v0.4.71-beta.6", {})).toEqual({
      apiUrl: "https://mission-staging.lechun.cc",
      wsUrl: "wss://mission-staging.lechun.cc/ws",
      appUrl: "https://mission-staging.lechun.cc",
    });
  });

  it("allows GitHub variables to override the staging deployment", () => {
    expect(
      resolveReleaseRuntimeConfig("v0.4.71-rc.1", {
        STAGING_API_URL: "https://api.preview.lechun.cc/",
        STAGING_WS_URL: "wss://api.preview.lechun.cc/ws/",
        STAGING_APP_URL: "https://preview.lechun.cc/",
      }),
    ).toEqual({
      apiUrl: "https://api.preview.lechun.cc",
      wsUrl: "wss://api.preview.lechun.cc/ws",
      appUrl: "https://preview.lechun.cc",
    });
  });

  it("blocks official infrastructure in Lechun prerelease builds", () => {
    expect(() =>
      resolveReleaseRuntimeConfig("v0.4.71-beta.6", {
        STAGING_API_URL: "https://multica-api.copilothub.ai",
      }),
    ).toThrow(/must not point a Lechun prerelease/);
  });

  it("injects prerelease Vite values without changing stable builds", () => {
    const prereleaseEnv = { RELEASE_TAG: "v0.4.71-beta.6" };
    applyReleaseRuntimeConfig(prereleaseEnv);
    expect(prereleaseEnv).toMatchObject({
      VITE_API_URL: "https://mission-staging.lechun.cc",
      VITE_WS_URL: "wss://mission-staging.lechun.cc/ws",
      VITE_APP_URL: "https://mission-staging.lechun.cc",
    });

    const stableEnv = { RELEASE_TAG: "v0.4.71" };
    expect(applyReleaseRuntimeConfig(stableEnv)).toBeNull();
    expect(stableEnv).toEqual({ RELEASE_TAG: "v0.4.71" });
  });
});

describe("stripForwardedSeparator (Lechun wrapper)", () => {
  it("removes pnpm's leading separator before config injection", () => {
    expect(stripForwardedSeparator(["--", "--linux", "--x64", "--publish", "never"])).toEqual([
      "--linux", "--x64", "--publish", "never",
    ]);
  });

  it("does not remove a separator that is not leading", () => {
    expect(stripForwardedSeparator(["--config", "electron-builder.lechun.yml", "--"])).toEqual([
      "--config", "electron-builder.lechun.yml", "--",
    ]);
  });
});

describe("normalizeGitVersion", () => {
  it("returns null for empty / nullish input", () => {
    expect(normalizeGitVersion("")).toBe(null);
    expect(normalizeGitVersion(null)).toBe(null);
    expect(normalizeGitVersion(undefined)).toBe(null);
  });

  it("strips the leading v on a clean tag", () => {
    expect(normalizeGitVersion("v0.1.36")).toBe("0.1.36");
    expect(normalizeGitVersion("v1.0.0")).toBe("1.0.0");
  });

  it("preserves the prerelease suffix between tags", () => {
    expect(normalizeGitVersion("v0.1.35-14-gf1415e96")).toBe(
      "0.1.35-14-gf1415e96",
    );
  });

  it("preserves the dirty suffix on a modified worktree", () => {
    expect(normalizeGitVersion("v0.1.35-14-gf1415e96-dirty")).toBe(
      "0.1.35-14-gf1415e96-dirty",
    );
  });

  it("handles v-prefixed prerelease tags", () => {
    expect(normalizeGitVersion("v1.0.0-alpha")).toBe("1.0.0-alpha");
    expect(normalizeGitVersion("v1.0.0-rc.2")).toBe("1.0.0-rc.2");
  });

  it("falls back to 0.0.0-g<hash> when no tags are reachable", () => {
    // `git describe --tags --always` returns just the short commit hash
    // when there are no tags in the history at all. A hash that begins with
    // a digit (e.g. "2f24057b") is still not valid semver and must fall
    // through — otherwise electron-updater rejects it on launch. The `g`
    // prefix mirrors git describe's own `g<hash>` shorthand and keeps the
    // pre-release identifier a single alphanumeric token.
    expect(normalizeGitVersion("f1415e96")).toBe("0.0.0-gf1415e96");
    expect(normalizeGitVersion("abc1234")).toBe("0.0.0-gabc1234");
    expect(normalizeGitVersion("2f24057b")).toBe("0.0.0-g2f24057b");
  });

  it("degrades a non-semver tag prefix that slips past the --match filter", () => {
    // `git describe` is invoked with `--match 'v[0-9]*'` so a release-train
    // tag like `release_iteration/…` is never the nearest match; the version
    // resolves to the `vX.Y.Z-N-g<hash>` shape instead. If that filter ever
    // regresses, the describe output carries the non-semver tag verbatim and
    // must NOT be passed through as a version — it has no `major.minor.patch`
    // prefix, so it degrades to the `0.0.0-g<hash>` fallback rather than
    // producing something electron-updater would choke on.
    expect(
      normalizeGitVersion("release_iteration/Sprint_0705-3-g9adfcd4d8"),
    ).toBe("0.0.0-grelease_iteration/Sprint_0705-3-g9adfcd4d8");
    // With the filter in place the real input is well-formed and passes through.
    expect(normalizeGitVersion("v0.3.35-38-g9adfcd4d8")).toBe(
      "0.3.35-38-g9adfcd4d8",
    );
  });

  it("prefixes an all-digit hash so the pre-release is valid semver", () => {
    // A short hash that is all decimal digits with a leading zero would
    // produce `0.0.0-0123456` — a numeric pre-release identifier must not
    // have a leading zero, so that value is invalid semver and
    // electron-updater would throw on the no-tag builds this fallback
    // exists to protect. The `g` prefix makes it a single alphanumeric
    // identifier, which is always valid.
    expect(normalizeGitVersion("0123456")).toBe("0.0.0-g0123456");
    expect(normalizeGitVersion("04567")).toBe("0.0.0-g04567");
  });
});

describe("DESCRIBE_ARGS", () => {
  it("passes the match pattern as one bare argv token, never a shell-quoted string", () => {
    // The Windows regression this locks down: the pattern used to be embedded
    // in a shell command string as `--match 'v[0-9]*'`. cmd.exe does not strip
    // POSIX single quotes, so git received them literally and matched no tag,
    // collapsing the Desktop version to the 0.0.0-g<hash> fallback. As a
    // standalone argv element with no surrounding quotes the pattern is
    // shell-independent.
    expect(DESCRIBE_ARGS).toContain("v[0-9]*");
    for (const arg of DESCRIBE_ARGS) {
      expect(arg).not.toContain("'");
      expect(arg).not.toContain('"');
    }
  });
});

describe("deriveVersion (real git describe)", () => {
  // These exercise the actual `git describe` invocation — not just the
  // normalizeGitVersion string transform — because the bug that shipped a
  // `0.0.0-…` Windows Desktop build lived in HOW git was called, not in the
  // string handling. package.mjs now runs git with an argv array (no shell),
  // so the `v[0-9]*` match pattern reaches git as a literal argument
  // identically on every platform.
  const repos = [];

  function initRepo() {
    const dir = mkdtempSync(join(tmpdir(), "multica-desktop-ver-"));
    repos.push(dir);
    const run = (...args) =>
      execFileSync("git", args, { cwd: dir, encoding: "utf-8" });
    run("init", "-q");
    run("config", "user.email", "test@multica.ai");
    run("config", "user.name", "test");
    run("config", "commit.gpgsign", "false");
    run("commit", "-q", "--allow-empty", "-m", "root");
    return { dir, run };
  }

  afterEach(() => {
    while (repos.length) rmSync(repos.pop(), { recursive: true, force: true });
  });

  it("resolves a clean semver tag to its bare version", () => {
    const { dir, run } = initRepo();
    run("tag", "v1.4.2");
    expect(deriveVersion(dir)).toBe("1.4.2");
  });

  it("prefers the explicit release tag when multiple tags point at one commit", () => {
    const { dir, run } = initRepo();
    run("tag", "v0.4.51");
    run("tag", "v0.4.52");
    run("tag", "v0.4.53");
    expect(deriveVersion(dir, "v0.4.53")).toBe("0.4.53");
  });

  it("ignores an invalid release tag and falls back to git describe", () => {
    const { dir, run } = initRepo();
    run("tag", "v1.4.2");
    expect(deriveVersion(dir, "release_iteration/Sprint_0705")).toBe("1.4.2");
  });

  it("selects the semver tag even when a nearer non-semver tag exists", () => {
    // A release-train tag like `release_iteration/…` sitting closer to HEAD
    // must not become the version. With the match pattern correctly reaching
    // git, describe skips it and reports the real vX.Y.Z tag. If the pattern
    // were mangled (e.g. quotes leaking through a shell) git would match
    // nothing and the version would collapse to `0.0.0-…`.
    const { dir, run } = initRepo();
    run("tag", "v1.4.2");
    run("commit", "-q", "--allow-empty", "-m", "sprint");
    run("tag", "release_iteration/Sprint_0705");
    const version = deriveVersion(dir);
    expect(version).toMatch(/^1\.4\.2-1-g[0-9a-f]+$/);
    expect(version).not.toMatch(/^0\.0\.0/);
  });

  it("falls back to 0.0.0-g<hash> when no semver tag is reachable", () => {
    const { dir } = initRepo();
    expect(deriveVersion(dir)).toMatch(/^0\.0\.0-g[0-9a-f]+$/);
  });
});

describe("stripLeadingSeparator", () => {
  it("removes the leading -- inserted by npm/pnpm", () => {
    expect(stripLeadingSeparator(["--", "--mac", "--arm64", "--publish", "always"])).toEqual([
      "--mac", "--arm64", "--publish", "always",
    ]);
  });

  it("leaves args untouched when there is no leading --", () => {
    expect(stripLeadingSeparator(["--mac", "--arm64"])).toEqual(["--mac", "--arm64"]);
  });

  it("does not strip a -- that appears mid-argv", () => {
    expect(stripLeadingSeparator(["--mac", "--", "--arm64"])).toEqual([
      "--mac", "--", "--arm64",
    ]);
  });

  it("handles an empty array", () => {
    expect(stripLeadingSeparator([])).toEqual([]);
  });
});

describe("parsePackageArgs", () => {
  it("collects per-platform targets and shared args", () => {
    expect(
      parsePackageArgs([
        "--win", "nsis",
        "--mac", "dmg", "zip",
        "--arm64",
        "--publish", "never",
      ]),
    ).toEqual({
      allPlatforms: false,
      sharedArgs: ["--publish", "never"],
      platformTargets: {
        mac: ["dmg", "zip"],
        win: ["nsis"],
        linux: [],
      },
      requestedPlatforms: ["win", "mac"],
      requestedArchs: ["arm64"],
    });
  });

  it("expands combined short flags", () => {
    expect(parsePackageArgs(["-mw", "--x64"]).requestedPlatforms).toEqual([
      "mac",
      "win",
    ]);
  });

  it("tracks the all-platforms shortcut", () => {
    expect(parsePackageArgs(["--all-platforms", "--publish", "never"]).allPlatforms).toBe(true);
  });
});

describe("resolveBuildMatrix", () => {
  it("defaults to the current host platform and arch", () => {
    expect(
      resolveBuildMatrix(
        {
          allPlatforms: false,
          sharedArgs: [],
          platformTargets: { mac: [], win: [], linux: [] },
          requestedPlatforms: [],
          requestedArchs: [],
        },
        "darwin",
        "arm64",
      ),
    ).toEqual([{ platform: "mac", arch: "arm64" }]);
  });

  it("expands all-platforms on macOS", () => {
    expect(
      resolveBuildMatrix(
        {
          allPlatforms: true,
          sharedArgs: [],
          platformTargets: { mac: [], win: [], linux: [] },
          requestedPlatforms: [],
          requestedArchs: [],
        },
        "darwin",
        "arm64",
      ),
    ).toEqual([
      { platform: "mac", arch: "arm64" },
      { platform: "mac", arch: "x64" },
      { platform: "win", arch: "x64" },
      { platform: "win", arch: "arm64" },
      { platform: "linux", arch: "x64" },
      { platform: "linux", arch: "arm64" },
    ]);
  });

  it("rejects unsupported architectures", () => {
    expect(() =>
      resolveBuildMatrix(
        {
          allPlatforms: false,
          sharedArgs: [],
          platformTargets: { mac: [], win: [], linux: [] },
          requestedPlatforms: ["win"],
          requestedArchs: ["universal"],
        },
        "darwin",
        "arm64",
      ),
    ).toThrow(/unsupported Desktop CLI architecture/);
  });
});

describe("builderArgsForTarget", () => {
  it("maps each Lechun architecture to a non-official feed", () => {
    expect(updateChannelForTarget({ platform: "mac", arch: "arm64" }, "lechun")).toBe(
      "latest-lechun",
    );
    expect(updateChannelForTarget({ platform: "mac", arch: "x64" }, "lechun")).toBe(
      "latest-lechun-x64",
    );
    expect(updateChannelForTarget({ platform: "win", arch: "x64" }, "lechun")).toBe(
      "latest-lechun",
    );
    expect(updateChannelForTarget({ platform: "win", arch: "arm64" }, "lechun")).toBe(
      "latest-lechun-arm64",
    );
    expect(updateChannelForTarget({ platform: "linux", arch: "arm64" }, "lechun")).toBe(
      "latest-lechun",
    );
  });

  it("maps Preview packages to their own update feed", () => {
    expect(
      updateChannelForTarget(
        { platform: "mac", arch: "arm64" },
        "lechun-preview",
      ),
    ).toBe("latest-lechun-preview");
    expect(
      updateChannelForTarget(
        { platform: "mac", arch: "x64" },
        "lechun-preview",
      ),
    ).toBe("latest-lechun-preview-x64");
    expect(
      updateChannelForTarget(
        { platform: "win", arch: "arm64" },
        "lechun-preview",
      ),
    ).toBe("latest-lechun-preview-arm64");
  });

  it("uses a separate Lechun update namespace", () => {
    expect(
      builderArgsForTarget(
        { platform: "win", arch: "x64" },
        {
          allPlatforms: false,
          sharedArgs: ["--publish", "always"],
          platformTargets: { mac: [], win: ["nsis"], linux: [] },
          requestedPlatforms: ["win"],
          requestedArchs: ["x64"],
        },
        "1.2.3",
        { hostPlatform: "win32", useScopedOutputDir: true, variant: "lechun" },
      ),
    ).toEqual([
      "-c.extraMetadata.version=1.2.3",
      "--win",
      "nsis",
      "--x64",
      "--publish",
      "always",
      "-c.directories.output=dist/win-x64",
      "-c.publish.channel=latest-lechun",
    ]);
  });

  it("adds scoped output directories for multi-target builds", () => {
    expect(
      builderArgsForTarget(
        { platform: "win", arch: "arm64" },
        {
          allPlatforms: false,
          sharedArgs: ["--publish", "never"],
          platformTargets: { mac: [], win: ["nsis"], linux: [] },
          requestedPlatforms: ["win"],
          requestedArchs: ["arm64"],
        },
        "1.2.3",
        {
          disableMacNotarize: true,
          hostPlatform: "darwin",
          useScopedOutputDir: true,
        },
      ),
    ).toEqual([
      "-c.extraMetadata.version=1.2.3",
      "-c.mac.notarize=false",
      "--win",
      "nsis",
      "--arm64",
      "--publish",
      "never",
      "-c.directories.output=dist/win-arm64",
      "-c.publish.channel=latest-arm64",
    ]);
  });

  it("does not override the publish channel for Windows x64 (default latest.yml)", () => {
    expect(
      builderArgsForTarget(
        { platform: "win", arch: "x64" },
        {
          allPlatforms: false,
          sharedArgs: ["--publish", "always"],
          platformTargets: { mac: [], win: ["nsis"], linux: [] },
          requestedPlatforms: ["win"],
          requestedArchs: ["x64"],
        },
        "1.2.3",
        { hostPlatform: "win32", useScopedOutputDir: true },
      ),
    ).toEqual([
      "-c.extraMetadata.version=1.2.3",
      "--win",
      "nsis",
      "--x64",
      "--publish",
      "always",
      "-c.directories.output=dist/win-x64",
    ]);
  });

  it("isolates the macOS x64 feed and platform floor", () => {
    expect(
      builderArgsForTarget(
        { platform: "mac", arch: "x64" },
        {
          allPlatforms: false,
          sharedArgs: ["--publish", "always"],
          platformTargets: { mac: ["dmg", "zip"], win: [], linux: [] },
          requestedPlatforms: ["mac"],
          requestedArchs: ["x64"],
        },
        "1.2.3",
        { hostPlatform: "darwin", useScopedOutputDir: true },
      ),
    ).toEqual([
      "-c.extraMetadata.version=1.2.3",
      "--mac",
      "dmg",
      "zip",
      "--x64",
      "--publish",
      "always",
      "-c.directories.output=dist/mac-x64",
      "-c.mac.minimumSystemVersion=12.0.0",
      "-c.publish.channel=latest-x64",
    ]);
  });

  it("keeps macOS arm64 on the existing latest-mac update channel", () => {
    expect(
      builderArgsForTarget(
        { platform: "mac", arch: "arm64" },
        {
          allPlatforms: false,
          sharedArgs: ["--publish", "always"],
          platformTargets: { mac: [], win: [], linux: [] },
          requestedPlatforms: ["mac"],
          requestedArchs: ["arm64"],
        },
        "1.2.3",
        { hostPlatform: "darwin", useScopedOutputDir: true },
      ),
    ).toEqual([
      "-c.extraMetadata.version=1.2.3",
      "--mac",
      "--arm64",
      "--publish",
      "always",
      "-c.directories.output=dist/mac-arm64",
    ]);
  });

  it("defaults linux cross-builds to AppImage on non-Linux hosts", () => {
    expect(
      builderArgsForTarget(
        { platform: "linux", arch: "x64" },
        {
          allPlatforms: false,
          sharedArgs: ["--publish", "never"],
          platformTargets: { mac: [], win: [], linux: [] },
          requestedPlatforms: ["linux"],
          requestedArchs: ["x64"],
        },
        "1.2.3",
        { hostPlatform: "darwin" },
      ),
    ).toEqual([
      "-c.extraMetadata.version=1.2.3",
      "--linux",
      "AppImage",
      "--x64",
      "--publish",
      "never",
    ]);
  });
});

describe("envWithLocalBins", () => {
  it("prepends desktop-local binary directories to PATH", () => {
    const desktopRoot = "/repo/apps/desktop";
    const result = envWithLocalBins(
      { PATH: ["/usr/local/bin", "/usr/bin"].join(delimiter) },
      desktopRoot,
    );
    expect(result.PATH.split(delimiter)).toEqual([
      resolve(desktopRoot, "node_modules", ".bin"),
      resolve(desktopRoot, "..", "..", "node_modules", ".bin"),
      "/usr/local/bin",
      "/usr/bin",
    ]);
  });

  it("preserves an existing Path key and avoids duplicate entries", () => {
    const desktopRoot = "/repo/apps/desktop";
    const desktopBin = resolve(desktopRoot, "node_modules", ".bin");
    const workspaceBin = resolve(desktopRoot, "..", "..", "node_modules", ".bin");
    const result = envWithLocalBins(
      { Path: [desktopBin, "runner-bin", workspaceBin].join(delimiter) },
      desktopRoot,
    );
    expect(result).not.toHaveProperty("PATH");
    expect(result.Path.split(delimiter)).toEqual([
      desktopBin,
      workspaceBin,
      "runner-bin",
    ]);
  });
});

describe("electron-builder.yml packaging config", () => {
  // Regression guard for github.com/multica-ai/multica/issues/5595. The
  // multi-arch release build writes each target's output to
  // dist/<platform>-<arch> in the same apps/desktop dir; electron-builder
  // only auto-excludes the *current* target's output dir, so without an
  // explicit `!dist/**` the earlier arch's dist/ was repacked into the next
  // arch's app.asar. That inflated the Intel (x64) DMG until its Electron
  // Framework binary was dropped and Intel Macs crashed on launch. Keep the
  // exclusion pinned so a future edit to the files list cannot drop it
  // unnoticed.
  // Resolve electron-builder.yml relative to cwd, tolerating vitest running
  // from either the desktop package dir or the repo root — import.meta.url is
  // not a file:// URL under the test transform, so avoid fileURLToPath here.
  const configPath = [
    resolve(process.cwd(), "electron-builder.yml"),
    resolve(process.cwd(), "apps/desktop/electron-builder.yml"),
  ].find((candidate) => existsSync(candidate));

  // Extract the entries of the top-level `files:` block sequence without a
  // YAML dependency: collect the `  - "…"` items that follow `files:` up to
  // the next top-level key. Commented (`#`) lines are ignored, so a
  // commented-out exclusion would (correctly) not count.
  function readFilesBlock(raw) {
    const lines = raw.split("\n");
    const start = lines.findIndex((l) => /^files:\s*$/.test(l));
    if (start === -1) return [];
    const entries = [];
    for (let i = start + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\S/.test(line)) break; // next top-level key ends the block
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      const m = trimmed.match(/^-\s*"?(.*?)"?\s*$/);
      if (m) entries.push(m[1]);
    }
    return entries;
  }

  it("excludes the dist output directory from the packaged files", () => {
    expect(configPath, "electron-builder.yml not found").toBeTruthy();
    const entries = readFilesBlock(readFileSync(configPath, "utf-8"));
    expect(entries.length).toBeGreaterThan(0);
    expect(entries).toContain("!dist/**");
  });

  it("keeps the Lechun packaging overrides in a separate config", () => {
    const lechunConfigPath = [
      resolve(process.cwd(), "electron-builder.lechun.yml"),
      resolve(process.cwd(), "apps/desktop/electron-builder.lechun.yml"),
    ].find((candidate) => existsSync(candidate));
    expect(lechunConfigPath, "Lechun electron-builder config not found").toBeTruthy();
    if (!lechunConfigPath) return;
    const config = readFileSync(lechunConfigPath, "utf-8");
    expect(config).toContain("extends: electron-builder.yml");
    expect(config).toContain("appId: ai.multica.desktop.lechun");
    expect(config).toContain("productName: MissionOS");
    expect(config).toContain("deb:\n  packageName: missionos");
    expect(config).toContain("rpm:\n  packageName: missionos");
    expect(config).toContain("channel: latest-lechun");
    expect(config).toContain("executableName: missionos-desktop");
    expect(config.match(/artifactName: MissionOS-\$/g)).toHaveLength(4);
    expect(config).toContain("      - multica-lechun");
  });

  it("keeps Preview branding and identity separate from stable MissionOS", () => {
    const previewConfigPath = [
      resolve(process.cwd(), "electron-builder.lechun-preview.yml"),
      resolve(
        process.cwd(),
        "apps/desktop/electron-builder.lechun-preview.yml",
      ),
    ].find((candidate) => existsSync(candidate));
    expect(
      previewConfigPath,
      "Lechun Preview electron-builder config not found",
    ).toBeTruthy();
    if (!previewConfigPath) return;
    const config = readFileSync(previewConfigPath, "utf-8");
    expect(config).toContain("productName: MissionOS Preview");
    expect(config).toContain("appId: ai.multica.desktop.lechun.preview");
    expect(config).toContain("icon: build-beta/icon.icns");
    expect(config).toContain("channel: latest-lechun-preview");
    expect(config).toContain("executableName: missionos-desktop-preview");
    expect(config.match(/artifactName: MissionOS-Preview-\$/g)).toHaveLength(4);
    expect(config).toContain("      - multica-lechun-preview");
  });
});
