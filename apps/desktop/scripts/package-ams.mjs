#!/usr/bin/env node
// AMS receives the original DMG. The platform notarizes a separate copy.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import {
  resolveDesktopIdentity,
  resolveDesktopUpdateChannel,
} from "../src/shared/desktop-identity.ts";
import { DEFAULT_RUNTIME_CONFIG } from "../src/shared/runtime-config.ts";
import { stripLeadingSeparator } from "./package.mjs";

const desktop = resolve(import.meta.dirname, "..");
const { apiUrl, wsUrl, appUrl } = DEFAULT_RUNTIME_CONFIG;
const { repository, homepage } = JSON.parse(
  readFileSync(join(desktop, "package.json"), "utf8"),
);

export function buildPlan(
  argv,
  env,
  platform = process.platform,
  arch = process.arch,
) {
  if (platform !== "darwin" || arch !== "arm64")
    throw Error("AMS requires macOS ARM64");
  const [channel, ...args] = argv;
  const generic = args[0] === "--platform-args";
  const [option, version, ...extra] = stripLeadingSeparator(generic ? args.slice(1) : args);
  const {
    APP_BUILD_TAG: tag,
    APP_BUILD_COMMIT: commit,
    APP_BUILD_SIGNING_IDENTITY: identity,
    APP_BUILD_KEYCHAIN: keychain,
  } = env;
  const match = /^v(\d+\.\d+\.\d+)(-(?:beta|rc)\.[1-9]\d*)?$/.exec(tag);
  if (
    !match ||
    option !== "--version" ||
    version !== match[1] ||
    version !== env.APP_BUILD_VERSION ||
    version.split(".").some((n) => /^0\d/.test(n)) ||
    !/^[0-9a-f]{40}$/.test(commit) ||
    /^0+$/.test(commit)
  ) {
    throw Error("Invalid AMS tag, version or commit");
  }
  const preview = Boolean(match[2]);
  if (
    channel !== env.APP_BUILD_CHANNEL ||
    channel !== (preview ? "prerelease" : "stable")
  ) {
    throw Error("AMS channel does not match the approved tag");
  }
  const target = env.APP_BUILD_TARGET ?? (generic ? "" : "mac-arm64");
  const parts = /^(mac|windows|linux)-(x64|arm64)$/.exec(target);
  if (!parts || (!generic && target !== "mac-arm64"))
    throw Error("Unsupported AMS target");
  const [, os, cpu] = parts;
  const mac = os === "mac";
  const win = os === "windows";
  const format = mac ? ["--mac", "dmg"] : win ? ["--win", "nsis"] : ["--linux", "AppImage"];
  const flags = [...format, "--" + cpu, "--publish", "never"];
  // Never forward an unverified override or fall back to the host architecture.
  const expected = generic ? flags : [];
  if (extra.length !== expected.length || extra.some((arg, i) => arg !== expected[i]))
    throw Error("AMS platform arguments do not match the approved target");
  if (!mac && (identity || keychain || env.CSC_NAME || env.CSC_KEYCHAIN))
    throw Error("Apple signing is restricted to macOS");
  const signer = /^Developer ID Application: (.+ \(([A-Z0-9]{10})\))$/.exec(
    identity,
  );
  if (mac && (!signer || !keychain || !isAbsolute(keychain)))
    throw Error("Missing Developer ID or keychain");

  const variant = preview ? "lechun-preview" : "lechun";
  const app = resolveDesktopIdentity({ isDev: false, variant });
  if (
    apiUrl !== homepage ||
    appUrl !== homepage ||
    !homepage.startsWith("https://") ||
    wsUrl !== homepage.replace("https:", "wss:") + "/ws"
  ) {
    throw Error(
      "Production runtime defaults do not match the desktop homepage",
    );
  }
  const vite = {
    VITE_API_URL: apiUrl,
    VITE_WS_URL: wsUrl,
    VITE_APP_URL: appUrl,
    VITE_MULTICA_DESKTOP_VARIANT: variant,
  };
  for (const [key, value] of Object.entries(vite)) {
    if (env[key] !== undefined && env[key] !== value)
      throw Error("Conflicting " + key);
  }
  // The legacy entry uses RELEASE_TAG for both the app version and staging
  // selection. Keep the original approved tag in APP_BUILD_TAG only.
  const child = {
    ...env,
    ...vite,
    RELEASE_TAG: "v" + version,
    NODE_ENV: "production",
    MISSIONOS_AMS_ARCHIVE: "1",
    ...(mac ? { CSC_NAME: signer[1], CSC_KEYCHAIN: keychain } : {}),
    CSC_IDENTITY_AUTO_DISCOVERY: "false",
  };
  for (const key of Object.keys(child)) {
    if (
      (!mac && /(_MACOS_SIGNING_IDENTITY$|^PACK_|^APP_BUILD_(KEYCHAIN|SIGNING_))/.test(key)) ||
      /^(APPLE_|CSC_LINK|CSC_KEY_PASSWORD|CSC_INSTALLER_|GH_TOKEN$|GITHUB_TOKEN$|PUBLISH_FOR_PULL_REQUEST$)/.test(
        key,
      )
    ) {
      delete child[key];
    }
  }
  const prefix = app.productName.replaceAll(" ", "-");
  const suffix = mac ? "macos-" + cpu + ".dmg" : win ? target + ".exe" : target + ".AppImage";
  const sourceSuffix = mac ? target + ".dmg" : suffix.replace("linux-x64", "linux-x86_64");
  // Only AMS AppImages override the builder's default --no-sandbox.
  const options = mac ? ["-c.forceCodeSigning=true", "-c.mac.hardenedRuntime=true"]
    : win ? [] : ["-c.extends=electron-builder.ams-" + variant + ".yml"];
  return {
    target,
    channel,
    tag,
    commit,
    version,
    identity,
    team: signer?.[2],
    app,
    vite,
    child,
    feed: resolveDesktopUpdateChannel({
      variant, platform: mac ? "darwin" : win ? "win32" : "linux", arch: cpu,
    }),
    args: [
      join(desktop, "scripts", "package-" + variant + ".mjs"),
      ...(generic ? extra : flags),
      ...options,
    ],
    source: prefix + "-" + version + "-" + sourceSuffix,
    name: prefix + "-" + tag.slice(1) + "-" + suffix,
  };
}

function checkSignature(path, plan) {
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", path]);
  const result = spawnSync(
    "/usr/bin/codesign",
    ["--display", "--verbose=4", path],
    { encoding: "utf8" },
  );
  const lines = result.stderr?.split("\n") ?? [];
  if (
    result.status !== 0 ||
    !lines.includes("Authority=" + plan.identity) ||
    !lines.includes("TeamIdentifier=" + plan.team) ||
    !lines.some((line) => /^Timestamp=(?!none$).+/.test(line)) ||
    !lines.some((line) =>
      /^CodeDirectory .*flags=.*\([^)]*\bruntime\b/.test(line),
    )
  ) {
    throw Error(
      "Invalid Developer ID, timestamp or hardened runtime for " + path,
    );
  }
}

function invalidRuntime(reason) {
  throw Error("Unexpected packaged runtime URLs or desktop variant: " + reason);
}

function fields(node) {
  if (!node || !ts.isObjectLiteralExpression(node))
    invalidRuntime("expected object");
  const values = new Map();
  for (const prop of node.properties) {
    if (
      !ts.isPropertyAssignment(prop) ||
      !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ||
      values.has(prop.name.text)
    )
      invalidRuntime("dynamic or duplicate property");
    values.set(prop.name.text, prop.initializer);
  }
  return values;
}

// Bind just the archived JS in memory. Never run it or load its imports.
function checkEmbeddedRuntime(main, expected) {
  const file = ts.createSourceFile(
    "main.js",
    main,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const options = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const program = ts.createProgram([file.fileName], options, {
    ...ts.createCompilerHost(options),
    getSourceFile: (name) => (name === file.fileName ? file : undefined),
    fileExists: (name) => name === file.fileName,
    readFile: (name) => (name === file.fileName ? main : undefined),
  });
  if (program.getSyntacticDiagnostics(file).length)
    invalidRuntime("invalid JavaScript");
  const checker = program.getTypeChecker();
  const bindings = new Set();
  const names = new Set();

  // Vite emits either inline objects or scoped const aliases to a shared object.
  function checkRead(access, key) {
    if (
      !access ||
      !ts.isPropertyAccessExpression(access) ||
      access.name.text !== key
    )
      invalidRuntime("expected read of " + key);
    let object = access.expression;
    const seen = new Set();
    while (ts.isIdentifier(object)) {
      const declarations = checker.getSymbolAtLocation(object)?.declarations;
      const decl = declarations?.[0];
      if (
        declarations?.length !== 1 ||
        !ts.isVariableDeclaration(decl) ||
        !ts.isIdentifier(decl.name) ||
        !(decl.parent.flags & ts.NodeFlags.Const) ||
        !decl.initializer ||
        seen.has(decl)
      )
        invalidRuntime("ambiguous or non-constant " + key);
      seen.add(decl);
      bindings.add(decl);
      names.add(object.text);
      object = decl.initializer;
    }
    const env = fields(object);
    for (const [name, value] of Object.entries(expected)) {
      const entry = env.get(name);
      if (!entry || !ts.isStringLiteral(entry) || entry.text !== value)
        invalidRuntime(key + " source has missing or conflicting " + name);
    }
  }

  let identities = 0;
  let runtimes = 0;
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (name === "resolveDesktopIdentity") {
        const variant = fields(node.arguments[0]).get("variant");
        // The updater has a separate, constant-folded identity lookup.
        if (
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.name.text === "variant"
        ) {
          if (
            !variant ||
            !ts.isStringLiteral(variant) ||
            variant.text !== expected.VITE_MULTICA_DESKTOP_VARIANT
          )
            invalidRuntime("conflicting updater variant");
        } else {
          checkRead(variant, "VITE_MULTICA_DESKTOP_VARIANT");
          identities++;
        }
      } else if (name === "runtimeConfigFromBuildEnv") {
        const config = fields(node.arguments[0]);
        checkRead(config.get("apiUrl"), "VITE_API_URL");
        checkRead(config.get("wsUrl"), "VITE_WS_URL");
        checkRead(config.get("appUrl"), "VITE_APP_URL");
        runtimes++;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  if (identities !== 1 || runtimes !== 1)
    invalidRuntime("missing or ambiguous identity or startup configuration");

  // A const binding does not make its properties immutable. Allow only the
  // aliases we traced above and direct reads into object properties.
  function checkUses(node) {
    if (ts.isIdentifier(node) && names.has(node.text)) {
      const parent = node.parent;
      const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (
        bindings.has(decl) &&
        !bindings.has(parent) &&
        !(
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          ts.isPropertyAssignment(parent.parent) &&
          parent.parent.initializer === parent
        )
      )
        invalidRuntime("unexpected use of " + node.text);
    }
    ts.forEachChild(node, checkUses);
  }
  if (bindings.size) checkUses(file);
}

export function verifyRuntime(plan, main, update) {
  checkEmbeddedRuntime(main, plan.vite);
  if (
    update?.provider !== "github" ||
    update.channel !== plan.feed ||
    repository.url !==
      "https://github.com/" + update.owner + "/" + update.repo + ".git" ||
    !/DEFAULT_UPDATER_PREFERENCES\s*=\s*\{\s*automaticUpdates:\s*true\b/.test(
      main,
    )
  ) {
    throw Error("Unexpected update configuration");
  }
}

export function checkForeignBinary(bytes, plan, cli = false) {
  if (plan.target.startsWith("windows-")) {
    const pe = bytes.readUInt32LE(60);
    if (bytes.toString("latin1", 0, 2) !== "MZ" || pe < 64 ||
        bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== (plan.target.endsWith("-x64") ? 0x8664 : 0xaa64) ||
        bytes.readUInt16LE(pe + 24) !== 0x20b) throw Error("Unexpected PE architecture");
  } else if (bytes.toString("hex", 0, 6) !== "7f454c460201" ||
      bytes.readUInt16LE(18) !== (plan.target === "linux-x64" ? 62 : 183)) {
    throw Error("Unexpected ELF architecture");
  }
  if (cli && !bytes.includes("-X main.version=v" + plan.version +
      " -X main.commit=" + plan.commit + " -X main.date="))
    throw Error("Unexpected CLI provenance");
}

function verifyForeign(dist, plan) {
  const win = plan.target.startsWith("windows-");
  const folder = (win ? "win" : "linux") + (plan.target.endsWith("-arm64") ? "-arm64" : "") + "-unpacked";
  const dir = join(dist, folder);
  const resources = join(dir, "resources");
  const executable = win ? plan.app.productName + ".exe" :
    "missionos-desktop" + (plan.channel === "prerelease" ? "-preview" : "");
  const inspect = (path, cli) => {
    if (!lstatSync(path).isFile()) throw Error("Missing executable");
    checkForeignBinary(readFileSync(path), plan, cli);
  };
  inspect(join(dir, executable), false);
  for (const name of ["missionos", "multica"]) {
    inspect(join(resources, "app.asar.unpacked", "resources", "bin",
      name + (win ? ".exe" : "")), true);
  }
  verifyResources(resources, plan);
}

export function verifyApp(dist, plan) {
  if (!plan.target.startsWith("mac-")) return verifyForeign(dist, plan);
  const intel = plan.target === "mac-x64";
  const app = join(dist, intel ? "mac" : "mac-arm64", plan.app.productName + ".app");
  const contents = join(app, "Contents");
  const resources = join(contents, "Resources");
  checkSignature(app, plan);
  const plist = JSON.parse(
    execFileSync("/usr/bin/plutil", [
      "-convert",
      "json",
      "-o",
      "-",
      join(contents, "Info.plist"),
    ]),
  );
  if (
    plist.CFBundleIdentifier !== plan.app.appId ||
    plist.CFBundleShortVersionString !== plan.version ||
    !plist.CFBundleURLTypes?.some((item) =>
      item.CFBundleURLSchemes?.includes(plan.app.protocol),
    )
  ) {
    throw Error("Unexpected app identity, protocol or version");
  }
  execFileSync("/usr/bin/lipo", [
    join(contents, "MacOS", plist.CFBundleExecutable),
    "-verify_arch",
    intel ? "x86_64" : "arm64",
  ]);
  verifyResources(resources, plan);

  for (const name of ["missionos", "multica"]) {
    const path = join(resources, "app.asar.unpacked", "resources", "bin", name);
    if (!lstatSync(path).isFile()) throw Error("Missing bundled " + name);
    checkSignature(path, plan);
    execFileSync("/usr/bin/lipo", [path, "-verify_arch", intel ? "x86_64" : "arm64"]);
    const output = execFileSync(path, ["--version"], {
      encoding: "utf8",
      timeout: 15000,
    });
    if (
      !output.includes(
        "v" + plan.version + " (commit: " + plan.commit + ", built: ",
      ) ||
      !output.includes("os/arch: darwin/" + (intel ? "amd64" : "arm64"))
    )
      throw Error("Unexpected bundled CLI " + name);
  }
}

function verifyResources(resources, plan) {
  // Resolve the readers shipped with the installed builder, including under pnpm.
  const builder = createRequire(
    createRequire(import.meta.url).resolve("electron-builder"),
  );
  const readers = createRequire(builder.resolve("app-builder-lib"));
  if (!plan.target.startsWith("mac-")) {
    const packaged = JSON.parse(readers("@electron/asar").extractFile(
      join(resources, "app.asar"), "package.json").toString());
    if (packaged.version !== plan.version || packaged.productName !== plan.app.productName ||
        packaged.multicaDesktopVariant !== plan.vite.VITE_MULTICA_DESKTOP_VARIANT)
      throw Error("Unexpected packaged identity or version");
  }
  const main = readers("@electron/asar").extractFile(
    join(resources, "app.asar"),
    "out/main/index.js",
  );
  const update = readers("js-yaml").load(
    readFileSync(join(resources, "app-update.yml"), "utf8"),
  );
  verifyRuntime(plan, main.toString(), update);
}

export async function collect(dist, plan) {
  const mac = plan.target.startsWith("mac-");
  const images = readdirSync(dist, { recursive: mac }).filter((name) =>
    /\.(dmg|exe|AppImage)$/i.test(name) && (!name.includes("/") || /\.dmg$/i.test(name)),
  );
  const file = join(dist, plan.source);
  if (
    images.length !== 1 ||
    images[0] !== plan.source ||
    !lstatSync(file).isFile() ||
    !lstatSync(file).size
  ) {
    throw Error("Expected one matching DMG, EXE or AppImage");
  }
  const hash = createHash("sha256");
  for await (const data of createReadStream(file)) hash.update(data);
  const artifactSha256 = hash.digest("hex");
  const manifest = {
    environment: "prod",
    channel: plan.channel,
    tag: plan.tag,
    commit: plan.commit,
    version: plan.version,
    bundleId: plan.app.appId,
    target: plan.target,
    fileName: plan.name,
    signing: mac ? "configured" : "unsigned",
    debug: false,
    automaticUpdatesEnabled: true,
    restBaseUrl: apiUrl,
    websocketUrl: wsUrl,
    artifactSha256,
    ...(mac ? { dmgSha256: artifactSha256 } : {}),
  };
  const output = join(dist, "ams");
  mkdirSync(output);
  renameSync(file, join(output, plan.name));
  writeFileSync(
    join(output, "build-manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    { flag: "wx" },
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const plan = buildPlan(process.argv.slice(2), process.env);
  if (plan.target.startsWith("mac-") && !lstatSync(plan.child.CSC_KEYCHAIN).isFile())
    throw Error("Invalid signing keychain");
  execFileSync(process.execPath, plan.args, {
    cwd: desktop,
    env: plan.child,
    stdio: "inherit",
  });
  const dist = join(desktop, "dist");
  verifyApp(dist, plan);
  await collect(dist, plan);
}
