import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { pipeline } from "node:stream/promises";
import type { CodeBuddyInstallResult, CodeBuddyProgress } from "../shared/codebuddy";

const repository = "https://acc-1258344699.cos.accelerate.myqcloud.com/@tencent-ai/codebuddy-code/releases";
type Reason = Extract<CodeBuddyInstallResult, { ok: false }>["reason"];
type Report = (progress: CodeBuddyProgress) => void;

// Only collect structured metadata. Process output and error messages can contain secrets.
export type InstallTrace = {
  stage?: "release" | "checksums" | "download" | "checksum" | "extract" | "install" | "version";
  version?: string;
  source?: "localappdata" | "profile" | "dot-local";
  verified?: boolean;
  code?: number | string;
};

export function nativeArchive(platform: string, arch: string, musl: boolean) {
  if (arch !== "x64" && arch !== "arm64") return null;
  const cpu = arch === "x64" ? "x86_64" : "arm64";
  switch (platform) {
    case "win32": return arch === "x64" ? "codebuddy-code_Windows_x86_64.zip" : null;
    case "darwin": return `codebuddy-code_Darwin_${cpu}.tar.gz`;
    case "linux": return `codebuddy-code_Linux_${cpu}${musl ? "_musl" : ""}.tar.gz`;
    default: return null;
  }
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    execFile(file, args, { env, cwd, signal, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
  });
}

async function fetchRelease(path: string, signal: AbortSignal) {
  const response = await fetch(`${repository}/${path}`, { signal, redirect: "error" });
  if (!response.ok || !response.body) throw new Error("Download failed");
  return response;
}

// A successful install updates the user's PATH, not the running desktop process.
// Probe only native locations here, so a stale npm shim cannot hide a failed install.
export async function verifyNativeCodeBuddy(
  env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal, trace: InstallTrace,
  platform: NodeJS.Platform = process.platform,
): Promise<CodeBuddyInstallResult> {
  const home = platform === "win32" ? env.USERPROFILE || homedir() : homedir();
  const candidates: { source: InstallTrace["source"]; file: string }[] = [];
  if (platform === "win32") {
    const local = env.LOCALAPPDATA;
    const redirected = local && win32.isAbsolute(local);
    const base = redirected ? local : win32.join(home, "AppData", "Local");
    candidates.push({
      source: redirected ? "localappdata" : "profile",
      file: win32.join(base, "codebuddy", "bin", "codebuddy.exe"),
    }, { source: "dot-local", file: win32.join(home, ".local", "bin", "codebuddy.exe") });
  } else {
    candidates.push({ source: "dot-local", file: join(home, ".local", "bin", "codebuddy") });
  }
  trace.stage = "version";
  trace.verified = false;
  for (const { source, file } of candidates) {
    trace.source = source;
    try {
      const output = await run(file, ["--version"], env, cwd, signal);
      if (!output) return { ok: false, reason: "version_failed" };
      trace.verified = true;
      return { ok: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  trace.code = "ENOENT";
  return { ok: false, reason: "not_found" };
}

// Mirror the official native installer without executing downloaded shell scripts.
// Keep the vendor directory beside the installer until it exits.
export async function installNativeCodeBuddy(
  env: NodeJS.ProcessEnv,
  cancel: AbortSignal,
  report: Report,
  translated = false,
  trace: InstallTrace = {},
): Promise<CodeBuddyInstallResult> {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(300_000)]);
  const windows = process.platform === "win32";
  const arch = translated ||
    (windows && env.PROCESSOR_ARCHITEW6432?.toLowerCase() === "arm64") ? "arm64" : process.arch;
  const musl = process.platform === "linux" &&
    (existsSync("/lib/libc.musl-x86_64.so.1") || existsSync("/lib/libc.musl-aarch64.so.1"));
  const archive = nativeArchive(process.platform, arch, musl);
  if (!archive) return { ok: false, reason: "platform" };
  let dir: string | undefined;
  let reason: Reason = "network";
  try {
    signal.throwIfAborted();
    trace.stage = "release";
    const version = (await (await fetchRelease("latest", signal)).text()).trim();
    if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) return { ok: false, reason: "checksum" };
    trace.version = version.slice(0, 64);
    trace.stage = "checksums";
    const prefix = `download/${version}/`;
    const checksums = await (await fetchRelease(prefix + "checksums.txt", signal)).text();
    const expected = checksums.split(/\r?\n/).map(line => line.trim().split(/\s+/))
      .find(parts => parts.length === 2 && parts[1] === archive)?.[0];
    if (!expected || !/^[a-f0-9]{64}$/i.test(expected)) return { ok: false, reason: "checksum" };

    trace.stage = "download";
    dir = await mkdtemp(join(tmpdir(), "mission-codebuddy-"));
    const file = join(dir, archive);
    const response = await fetchRelease(prefix + archive, signal);
    const total = Number(response.headers.get("content-length")) || undefined;
    const hash = createHash("sha256");
    let bytes = 0;
    let lastUpdate = 0;
    const reader = response.body!.getReader();
    await pipeline(async function* () {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hash.update(value);
        bytes += value.length;
        if (Date.now() - lastUpdate > 150 || bytes === total) {
          report({ stage: "downloading", bytes, total });
          lastUpdate = Date.now();
        }
        yield value;
      }
    }, createWriteStream(file, { flags: "wx" }), { signal });
    trace.stage = "checksum";
    report({ stage: "verifying" });
    if (hash.digest("hex") !== expected.toLowerCase()) return { ok: false, reason: "checksum" };

    reason = "install_failed";
    trace.stage = "extract";
    report({ stage: "installing" });
    const tar = windows ? join(env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar";
    await run(tar, ["-xf", file, "-C", dir], env, dir, signal);
    const name = windows ? "codebuddy.exe" : "codebuddy";
    const binary = join(dir, name);
    if (!(await lstat(binary)).isFile()) return { ok: false, reason };
    if (!windows) await chmod(binary, 0o755);
    trace.stage = "install";
    await run(binary, ["install", version], env, dir, signal);
    reason = "version_failed";
    return await verifyNativeCodeBuddy(env, dir, signal, trace);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === "number" || (code && /^[A-Z_]{2,32}$/.test(code))) trace.code = code;
    if (cancel.aborted) reason = "cancelled";
    else if (signal.aborted) reason = "timeout";
    else if (code === "EACCES" || code === "EPERM") reason = "permission";
    else if (code === "ENOSPC") reason = "disk";
    return { ok: false, reason };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
