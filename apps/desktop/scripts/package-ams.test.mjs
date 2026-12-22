// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  buildPlan,
  checkForeignBinary,
  collect,
  verifyApp,
  verifyRuntime,
} from "./package-ams.mjs";
import {
  builderArgsForTarget,
  parsePackageArgs,
  deriveVersion,
} from "./package.mjs";
import { resolveReleaseRuntimeConfig } from "./release-runtime-config.mjs";

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

const require = createRequire(import.meta.url);
const builder = createRequire(require.resolve("electron-builder"));
const root = resolve(import.meta.dirname, "..");
const temp = [];
function directory() {
  const dir = mkdtempSync(join(tmpdir(), "ams-test-"));
  temp.push(dir);
  return dir;
}
afterEach(() => {
  vi.resetAllMocks();
  for (const dir of temp.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const env = {
  APP_BUILD_CHANNEL: "stable",
  APP_BUILD_VERSION: "1.2.3",
  APP_BUILD_TAG: "v1.2.3",
  APP_BUILD_COMMIT: "a".repeat(40),
  APP_BUILD_KEYCHAIN: resolve(tmpdir(), "fixture.keychain-db"),
  APP_BUILD_SIGNING_IDENTITY: "Developer ID Application: Fixture (0123456789)",
};
const args = ["stable", "--version", "1.2.3"];
const plan = buildPlan(args, env, "darwin", "arm64");
function packagedMain(p, legacy = false) {
  const object = JSON.stringify(p.vite, null, legacy ? 0 : 2);
  const shared = legacy
    ? `const __vite_import_meta_env__ = ${object};
       const viteBuildEnv = __vite_import_meta_env__;`
    : "";
  // Vite can inline the identity object and emit a separate one at startup.
  return `
    const DEFAULT_UPDATER_PREFERENCES = { automaticUpdates: true };
    var DESKTOP_VARIANT = resolveDesktopIdentity({
      isDev: false, variant: "${p.vite.VITE_MULTICA_DESKTOP_VARIANT}"
    }).variant;
    ${shared}
    var DESKTOP_IDENTITY = resolveDesktopIdentity({
      isDev: utils.is.dev,
      variant: ${legacy ? "viteBuildEnv" : object}.VITE_MULTICA_DESKTOP_VARIANT
    });
    electron.app.whenReady().then(async () => {
      const viteEnv = ${legacy ? "__vite_import_meta_env__" : object};
      const packagedRuntimeConfig = runtimeConfigFromBuildEnv({
        apiUrl: viteEnv.VITE_API_URL,
        wsUrl: viteEnv.VITE_WS_URL,
        appUrl: viteEnv.VITE_APP_URL
      });
    });
  `;
}
const main = packagedMain(plan, true);
const feed = {
  provider: "github",
  owner: "lechun-dev",
  repo: "multica",
  channel: plan.feed,
};

it.each([
  ["stable", "", "lechun"],
  ["prerelease", "-rc.1", "lechun-preview"],
  ["prerelease", "-beta.2", "lechun-preview"],
])(
  "uses the real builder config for %s %s without publishing",
  async (channel, suffix, variant) => {
    const tag = env.APP_BUILD_TAG + suffix;
    const p = buildPlan(
      [channel, "--", ...args.slice(1)],
      {
        ...env,
        APP_BUILD_CHANNEL: channel,
        APP_BUILD_TAG: tag,
        APPLE_TEAM_ID: "fixture",
        CSC_LINK: "fixture",
        GH_TOKEN: "fixture",
        GITHUB_TOKEN: "fixture",
      },
      "darwin",
      "arm64",
    );
    expect(p.child).toMatchObject({
      APP_BUILD_TAG: tag,
      RELEASE_TAG: "v1.2.3",
      CSC_NAME: "Fixture (0123456789)",
      CSC_KEYCHAIN: env.APP_BUILD_KEYCHAIN,
      VITE_API_URL: "https://mission.lechun.cc",
      VITE_WS_URL: "wss://mission.lechun.cc/ws",
      VITE_MULTICA_DESKTOP_VARIANT: variant,
    });
    for (const key of ["APPLE_TEAM_ID", "GH_TOKEN", "GITHUB_TOKEN", "CSC_LINK"])
      expect(p.child).not.toHaveProperty(key);
    expect(resolveReleaseRuntimeConfig(p.child.RELEASE_TAG)).toBeNull();
    expect(p.args[0]).toBe(
      join(root, "scripts", "package-" + variant + ".mjs"),
    );
    const parsed = parsePackageArgs([
      "--config",
      "electron-builder." + variant + ".yml",
      ...p.args.slice(1),
    ]);
    const argv = builderArgsForTarget(
      { platform: "mac", arch: "arm64" },
      parsed,
      deriveVersion(root, p.child.RELEASE_TAG),
      { disableMacNotarize: !p.child.APPLE_TEAM_ID, variant },
    );
    const {
      createYargs,
      configureBuildCommand,
      normalizeOptions,
    } = require("electron-builder/out/builder");
    const options = normalizeOptions(
      configureBuildCommand(createYargs()).parse(argv),
    );
    expect(options.publish).toBe("never");
    expect(parsed.platformTargets.mac).toEqual(["dmg"]);
    const { getConfig, validateConfiguration } = builder(
      "app-builder-lib/out/util/config/config",
    );
    const { extends: configPath, ...overrides } = options.config;
    const config = await getConfig(root, configPath, overrides);
    await validateConfiguration(config, { isEnabled: false });
    expect(config).toMatchObject({
      appId: p.app.appId,
      productName: p.app.productName,
      forceCodeSigning: true,
      mac: { notarize: false, hardenedRuntime: true },
      extraMetadata: { version: "1.2.3" },
      publish: { ...feed, channel: p.feed },
    });
    expect(
      config.dmg.artifactName
        .replace("${version}", p.version)
        .replace("${arch}", "arm64")
        .replace("${ext}", "dmg"),
    ).toBe(p.source);
    expect(p.name).toBe(
      (suffix ? "MissionOS-Preview" : "MissionOS") +
        "-1.2.3" +
        suffix +
        "-macos-arm64.dmg",
    );
  },
);

it.each([
  { APP_BUILD_TAG: "v1.2.3-beta.0" },
  { APP_BUILD_TAG: "v1.2.3-rc.1" },
  { APP_BUILD_CHANNEL: "prerelease" },
  { APP_BUILD_VERSION: "1.2.4" },
  { APP_BUILD_COMMIT: "HEAD" },
  { APP_BUILD_SIGNING_IDENTITY: "-" },
  { APP_BUILD_KEYCHAIN: "relative" },
  { VITE_API_URL: "https://staging.invalid" },
])("refuses conflicting metadata %j", (patch) => {
  expect(() =>
    buildPlan(args, { ...env, ...patch }, "darwin", "arm64"),
  ).toThrow();
});
it("rejects extra options and unsupported hosts", () => {
  expect(() =>
    buildPlan([...args, "--publish", "always"], env, "darwin", "arm64"),
  ).toThrow();
  expect(() => buildPlan(args, env, "darwin", "x64")).toThrow();
  expect(() => buildPlan(args, env, "linux", "arm64")).toThrow();
});
it.each(["", "-rc.1", "-beta.2"])(
  "checks shared and split Vite objects for v1.2.3%s",
  (suffix) => {
    const channel = suffix ? "prerelease" : "stable";
    const p = buildPlan(
      [channel, ...args.slice(1)],
      {
        ...env,
        APP_BUILD_TAG: env.APP_BUILD_TAG + suffix,
        APP_BUILD_CHANNEL: channel,
      },
      "darwin",
      "arm64",
    );
    for (const legacy of [false, true])
      verifyRuntime(p, packagedMain(p, legacy), { ...feed, channel: p.feed });
  },
);

const split = packagedMain(plan);
const literal = JSON.stringify(plan.vite, null, 2);
it.each([
  [
    "incorrect identity",
    split.replace(
      '"VITE_MULTICA_DESKTOP_VARIANT": "lechun"',
      '"VITE_MULTICA_DESKTOP_VARIANT": "lechun-preview"',
    ),
  ],
  [
    "incorrect updater variant",
    split.replace('variant: "lechun"', 'variant: "lechun-preview"'),
  ],
  ["missing identity field", split.replace('"VITE_API_URL"', '"unused"')],
  [
    "wrong startup channel",
    split.replace(
      "const viteEnv = " + literal,
      "const viteEnv = " + literal.replace('"lechun"', '"other"'),
    ),
  ],
  [
    "staging runtime",
    split.replace(
      "const viteEnv = " + literal,
      "const viteEnv = " +
        literal.replace(plan.vite.VITE_WS_URL, "wss://staging.invalid/ws"),
    ),
  ],
  [
    "crossed keys",
    split.replace(
      "apiUrl: viteEnv.VITE_API_URL",
      "apiUrl: viteEnv.VITE_APP_URL",
    ),
  ],
  [
    "duplicate property",
    split.replace(
      "const viteEnv = {",
      'const viteEnv = { VITE_API_URL: "other",',
    ),
  ],
  [
    "dynamic override",
    split.replace("const viteEnv = {", "const viteEnv = { ...other,"),
  ],
  [
    "unresolved alias",
    main.replace(
      "const viteEnv = __vite_import_meta_env__",
      "const viteEnv = unknown",
    ),
  ],
  [
    "alias cycle",
    main.replace(
      "const viteEnv = __vite_import_meta_env__",
      "const viteEnv = viteEnv",
    ),
  ],
  [
    "mutated source",
    split.replace(
      "const packagedRuntimeConfig",
      'viteEnv.VITE_WS_URL = "ws://localhost"; const packagedRuntimeConfig',
    ),
  ],
  [
    "mutated shared alias",
    main.replace(
      "var DESKTOP_IDENTITY",
      "Object.assign(viteBuildEnv, other); var DESKTOP_IDENTITY",
    ),
  ],
  ["duplicate runtime", split + "\nruntimeConfigFromBuildEnv({});"],
  [
    "computed channel",
    split.replace(
      '"VITE_MULTICA_DESKTOP_VARIANT": "lechun"',
      '"VITE_MULTICA_DESKTOP_VARIANT": decide()',
    ),
  ],
  [
    "commented identity",
    main
      .replace("var DESKTOP_IDENTITY", "/* var DESKTOP_IDENTITY")
      .replace("electron.app", "*/ electron.app"),
  ],
  [
    "shadowed binding",
    main.replace(
      "const viteEnv =",
      "const __vite_import_meta_env__ = {}; const viteEnv =",
    ),
  ],
  [
    "unreferenced configuration",
    main.replace("runtimeConfigFromBuildEnv(", "other("),
  ],
  [
    "missing identity",
    main.replace(
      "var DESKTOP_IDENTITY = resolveDesktopIdentity(",
      "var DESKTOP_IDENTITY = other(",
    ),
  ],
  ["invalid syntax", main + "const broken = {"],
])("rejects %s even with a valid unrelated environment", (_, code) => {
  const decoy = "const unrelated = " + JSON.stringify(plan.vite) + ";";
  expect(() => verifyRuntime(plan, decoy + code, feed)).toThrow(
    /packaged runtime/,
  );
});

it("rejects changed runtime and updater settings", () => {
  expect(() =>
    verifyRuntime(
      plan,
      main.replace(plan.vite.VITE_API_URL, "https://staging.invalid"),
      feed,
    ),
  ).toThrow();
  expect(() =>
    verifyRuntime(plan, main.replace("true", "false"), feed),
  ).toThrow();
  expect(() =>
    verifyRuntime(plan, main, { ...feed, channel: "latest" }),
  ).toThrow();
  expect(() =>
    verifyRuntime(plan, main, { ...feed, owner: "elsewhere" }),
  ).toThrow();
});

it.each(["mac-arm64", "mac-x64"])("checks the archive, signature and both CLIs on %s", async (target) => {
  const plan = buildPlan(platformArgs("stable", target), {
    ...env, APP_BUILD_TARGET: target,
  }, "darwin", "arm64");
  const intel = target === "mac-x64";
  const dir = directory();
  const resources = join(
    dir,
    intel ? "mac" : "mac-arm64",
    plan.app.productName + ".app",
    "Contents",
    "Resources",
  );
  const bin = join(resources, "app.asar.unpacked", "resources", "bin");
  const source = join(dir, "source");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(source, "out/main"), { recursive: true });
  writeFileSync(join(source, "out/main/index.js"), main);
  const readers = createRequire(builder.resolve("app-builder-lib"));
  await readers("@electron/asar").createPackage(
    source,
    join(resources, "app.asar"),
  );
  writeFileSync(join(resources, "app-update.yml"), JSON.stringify({ ...feed, channel: plan.feed }));
  const signature = {
    status: 0,
    stderr: [
      "Authority=" + plan.identity,
      "TeamIdentifier=" + plan.team,
      "Timestamp=today",
      "CodeDirectory v=20500 flags=0x10000(runtime)",
    ].join("\n"),
  };
  spawnSync.mockReturnValue(signature);
  execFileSync.mockImplementation((path) => {
    if (path === "/usr/bin/plutil")
      return JSON.stringify({
        CFBundleIdentifier: plan.app.appId,
        CFBundleShortVersionString: plan.version,
        CFBundleExecutable: plan.app.productName,
        CFBundleURLTypes: [{ CFBundleURLSchemes: [plan.app.protocol] }],
      });
    if (path.startsWith(bin))
      return (
        "missionos v1.2.3 (commit: " +
        plan.commit +
        ", built: today)\ngo: fixture, os/arch: darwin/" + (intel ? "amd64" : "arm64")
      );
  });
  writeFileSync(join(bin, "missionos"), "fixture");
  expect(() => verifyApp(dir, plan)).toThrow(/multica/);
  writeFileSync(join(bin, "multica"), "fixture");
  verifyApp(dir, plan);
  expect(execFileSync).toHaveBeenCalledWith("/usr/bin/lipo", [
    join(bin, "missionos"), "-verify_arch", intel ? "x86_64" : "arm64",
  ]);
  for (const field of ["Authority", "TeamIdentifier", "Timestamp", "runtime"]) {
    spawnSync.mockReturnValueOnce({
      ...signature,
      stderr: signature.stderr.replace(field, "omitted"),
    });
    expect(() => verifyApp(dir, plan)).toThrow(/Developer ID/);
  }
  expect(() => verifyApp(dir, { ...plan, commit: "b".repeat(40) })).toThrow(
    /CLI/,
  );
});

it("hands off only the original image and its manifest", async () => {
  const dist = directory();
  writeFileSync(join(dist, plan.source), "fixture");
  await collect(dist, plan);
  const output = join(dist, "ams");
  expect(readdirSync(output).sort()).toEqual([
    plan.name,
    "build-manifest.json",
  ]);
  const bytes = readFileSync(join(output, plan.name));
  expect(bytes.toString()).toBe("fixture");
  expect(
    JSON.parse(readFileSync(join(output, "build-manifest.json"), "utf8")),
  ).toMatchObject({
    tag: plan.tag,
    version: plan.version,
    environment: "prod",
    channel: "stable",
    bundleId: plan.app.appId,
    dmgSha256: createHash("sha256").update(bytes).digest("hex"),
    commit: plan.commit,
  });
});
it("rejects missing, empty and duplicate images", async () => {
  const dist = directory();
  await expect(collect(dist, plan)).rejects.toThrow(/DMG/);
  writeFileSync(join(dist, plan.source), "");
  await expect(collect(dist, plan)).rejects.toThrow(/DMG/);
  writeFileSync(join(dist, plan.source), "fixture");
  mkdirSync(join(dist, "old"));
  writeFileSync(join(dist, "old", "other.dmg"), "stale");
  await expect(collect(dist, plan)).rejects.toThrow(/DMG/);
});

it.skipIf(process.platform === "win32")(
  "requires Go only for AMS and supplies archive provenance without git",
  () => {
    const dir = directory();
    const app = join(dir, "apps/desktop");
    const script = join(app, "scripts/bundle-cli.mjs");
    mkdirSync(join(app, "scripts"), { recursive: true });
    copyFileSync(join(root, "scripts/bundle-cli.mjs"), script);
    // The isolated PATH excludes real Go, git and codesign.
    const run = (child) =>
      require("node:child_process").spawnSync(
        process.execPath,
        [script, "--target-platform", "darwin", "--target-arch", "arm64"],
        { cwd: dir, env: { ...child, PATH: dir }, encoding: "utf8" },
      );
    expect(run({}).status).toBe(0);
    expect(run(plan.child).stderr).toMatch(/requires Go/);
    const go = join(dir, "go");
    writeFileSync(go, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(run(plan.child).stderr).toMatch(/missing AMS binary/);
    writeFileSync(
      go,
      '#!/bin/sh\nif [ "$1" = build ]; then echo "$3" > "$5"; fi\n',
    );
    expect(run(plan.child).status).toBe(0);
    for (const name of ["missionos", "multica"]) {
      expect(readFileSync(join(app, "resources/bin", name), "utf8")).toContain(
        "-X main.version=v1.2.3 -X main.commit=" + plan.commit,
      );
    }
  },
);

const foreignEnv = {
  ...env,
  APP_BUILD_KEYCHAIN: undefined,
  APP_BUILD_SIGNING_IDENTITY: undefined,
};
function platformArgs(channel, target) {
  const [os, arch] = target.split("-");
  const format = os === "mac" ? ["--mac", "dmg"] :
    os === "windows" ? ["--win", "nsis"] : ["--linux", "AppImage"];
  return [channel, "--platform-args", "--", ...args.slice(1), ...format, "--" + arch, "--publish", "never"];
}

for (const target of ["windows-x64", "windows-arm64", "linux-x64", "linux-arm64"]) {
  it.each(["stable", "prerelease"])("validates " + target + " %s with the installed builder", async (channel) => {
    const preview = channel === "prerelease";
    const tag = env.APP_BUILD_TAG + (preview ? "-rc.1" : "");
    const p = buildPlan(platformArgs(channel, target), {
      ...foreignEnv, APP_BUILD_TAG: tag, APP_BUILD_TARGET: target, APP_BUILD_CHANNEL: channel,
    }, "darwin", "arm64");
    const variant = preview ? "lechun-preview" : "lechun";
    const platform = target.startsWith("windows-") ? "win" : "linux";
    const arch = target.split("-")[1];
    const parsed = parsePackageArgs(["--config", "electron-builder." + variant + ".yml", ...p.args.slice(1)]);
    expect(parsed.platformTargets[platform]).toEqual([platform === "win" ? "nsis" : "AppImage"]);
    const argv = builderArgsForTarget({ platform, arch }, parsed, p.version, { variant, hostPlatform: "darwin" });
    const { createYargs, configureBuildCommand, normalizeOptions } = require("electron-builder/out/builder");
    const options = normalizeOptions(configureBuildCommand(createYargs()).parse(argv));
    expect(options.publish).toBe("never");
    const { getConfig, validateConfiguration } = builder("app-builder-lib/out/util/config/config");
    const { extends: configPath, ...overrides } = options.config;
    const config = await getConfig(root, configPath, overrides);
    await validateConfiguration(config, { isEnabled: false });
    expect(config.publish.channel).toBe(p.feed);
    expect(config.appId).toBe(p.app.appId);
    expect(p.child.CSC_NAME).toBeUndefined();
    expect(p.child.CSC_KEYCHAIN).toBeUndefined();
    if (platform === "linux") {
      const AppImage = builder("app-builder-lib/out/targets/appimage/AppImageTarget").default;
      const image = new AppImage(null, { config, platformSpecificBuildOptions: config.linux,
        appInfo: { buildVersion: p.version } }, { computeDesktopEntry: (_, exec) => exec }, "");
      expect(await image.desktopEntry.value).toMatch(/^AppRun --enable-sandbox +%U$/);
    }
    verifyRuntime(p, packagedMain(p), { ...feed, channel: p.feed });
    const dir = directory();
    writeFileSync(join(dir, p.source), "fixture");
    await collect(dir, p);
    const manifest = JSON.parse(readFileSync(join(dir, "ams", "build-manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ channel, target, tag, signing: "unsigned", commit: env.APP_BUILD_COMMIT,
      fileName: p.name, artifactSha256: createHash("sha256").update("fixture").digest("hex") });
    expect(manifest).not.toHaveProperty("dmgSha256");
    expect(p.name).toContain(tag.slice(1) + "-" + target);
  });
}
it("rejects foreign signing, unknown targets and mismatched CLI provenance", () => {
  expect(() => buildPlan(platformArgs("stable", "windows-x64"), { ...env, APP_BUILD_TARGET: "windows-x64" }, "darwin", "arm64")).toThrow(/Apple/);
  expect(() => buildPlan(args, { ...foreignEnv, APP_BUILD_TARGET: "linux-ia32" }, "darwin", "arm64")).toThrow();
  const p = buildPlan(platformArgs("stable", "linux-arm64"), { ...foreignEnv, APP_BUILD_TARGET: "linux-arm64" }, "darwin", "arm64");
  const header = Buffer.alloc(64);
  Buffer.from("7f454c460201", "hex").copy(header);
  header.writeUInt16LE(183, 18);
  expect(() => checkForeignBinary(header, p, true)).toThrow(/provenance/);
  expect(() => checkForeignBinary(header, { ...p, target: "linux-x64" })).toThrow(/architecture/);
});

it.each(["mac-x64", "mac-arm64"])("accepts explicit %s for both channels", async target => {
  for (const channel of ["stable", "prerelease"]) {
    const preview = channel === "prerelease";
    const tag = env.APP_BUILD_TAG + (preview ? "-beta.2" : "");
    const p = buildPlan(platformArgs(channel, target), {
      ...env, APP_BUILD_TAG: tag, APP_BUILD_TARGET: target, APP_BUILD_CHANNEL: channel,
    }, "darwin", "arm64");
    const variant = preview ? "lechun-preview" : "lechun";
    const arch = target.split("-")[1];
    const parsed = parsePackageArgs(["--config", "electron-builder." + variant + ".yml", ...p.args.slice(1)]);
    expect(parsed.platformTargets.mac).toEqual(["dmg"]);
    const argv = builderArgsForTarget({ platform: "mac", arch }, parsed, p.version,
      { variant, hostPlatform: "darwin", disableMacNotarize: true });
    const { createYargs, configureBuildCommand, normalizeOptions } = require("electron-builder/out/builder");
    const options = normalizeOptions(configureBuildCommand(createYargs()).parse(argv));
    expect(options.publish).toBe("never");
    const { getConfig, validateConfiguration } = builder("app-builder-lib/out/util/config/config");
    const { extends: configPath, ...overrides } = options.config;
    const config = await getConfig(root, configPath, overrides);
    await validateConfiguration(config, { isEnabled: false });
    expect(config).toMatchObject({ forceCodeSigning: true, appId: p.app.appId,
      mac: { notarize: false, hardenedRuntime: true }, publish: { channel: p.feed } });
    expect(p.source).toContain("-" + target + ".dmg");
    expect(p.name).toContain(tag.slice(1) + "-macos-" + arch + ".dmg");
    verifyRuntime(p, packagedMain(p), { ...feed, channel: p.feed });
  }
});

it("rejects missing, mismatched and additional platform arguments", () => {
  const config = { ...foreignEnv, APP_BUILD_TARGET: "windows-arm64" };
  const valid = platformArgs("stable", config.APP_BUILD_TARGET);
  for (const invalid of [args, valid.slice(0, 5), platformArgs("stable", "linux-arm64"),
      platformArgs("stable", "windows-x64"), [...valid, "--publish", "always"]]) {
    expect(() => buildPlan(invalid, config, "darwin", "arm64")).toThrow();
  }
  expect(() => buildPlan(platformArgs("stable", "mac-arm64"), env, "darwin", "arm64")).toThrow();
});

it.each([["windows-arm64", 0xaa64], ["windows-x64", 0x8664]])("checks PE machine for %s", (target, machine) => {
  const bytes = Buffer.alloc(128);
  bytes.write("MZ");
  bytes.writeUInt32LE(64, 60);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(machine, 68);
  bytes.writeUInt16LE(0x20b, 88);
  checkForeignBinary(bytes, { target });
  bytes.writeUInt16LE(0, 68);
  expect(() => checkForeignBinary(bytes, { target })).toThrow(/architecture/);
});

it.each([
  ["windows-x64", "win-unpacked", 0x8664],
  ["windows-arm64", "win-arm64-unpacked", 0xaa64],
  ["linux-x64", "linux-unpacked", 62],
  ["linux-arm64", "linux-arm64-unpacked", 183],
])("checks the unpacked app, ASAR and both CLIs on %s", async (target, folder, machine) => {
  const p = buildPlan(platformArgs("prerelease", target), {
    ...foreignEnv,
    APP_BUILD_CHANNEL: "prerelease",
    APP_BUILD_TAG: env.APP_BUILD_TAG + "-rc.1",
    APP_BUILD_TARGET: target,
  }, "darwin", "arm64");
  const dir = directory();
  const resources = join(dir, folder, "resources");
  const bin = join(resources, "app.asar.unpacked", "resources", "bin");
  const source = join(dir, "source");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(source, "out/main"), { recursive: true });
  writeFileSync(join(source, "out/main/index.js"), packagedMain(p));
  writeFileSync(join(source, "package.json"), JSON.stringify({
    version: p.version, productName: p.app.productName, multicaDesktopVariant: "lechun-preview",
  }));
  const readers = createRequire(builder.resolve("app-builder-lib"));
  await readers("@electron/asar").createPackage(source, join(resources, "app.asar"));
  writeFileSync(join(resources, "app-update.yml"), JSON.stringify({ ...feed, channel: p.feed }));
  const windows = target.startsWith("windows-");
  const header = Buffer.alloc(128);
  if (windows) {
    header.write("MZ");
    header.writeUInt32LE(64, 60);
    header.writeUInt32LE(0x4550, 64);
    header.writeUInt16LE(machine, 68);
    header.writeUInt16LE(0x20b, 88);
  } else {
    Buffer.from("7f454c460201", "hex").copy(header);
    header.writeUInt16LE(machine, 18);
  }
  writeFileSync(join(dir, folder, windows ? "MissionOS Preview.exe" : "missionos-desktop-preview"), header);
  const cli = Buffer.concat([header, Buffer.from(
    "-X main.version=v" + p.version + " -X main.commit=" + p.commit + " -X main.date=today",
  )]);
  for (const name of ["missionos", "multica"]) {
    writeFileSync(join(bin, name + (windows ? ".exe" : "")), cli);
  }
  verifyApp(dir, p);
  writeFileSync(join(bin, windows ? "multica.exe" : "multica"), header);
  expect(() => verifyApp(dir, p)).toThrow(/CLI provenance/);
});
