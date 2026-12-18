import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { CodeBuddyInstallResult, CodeBuddyProgress } from "../shared/codebuddy";

const repository = "https://acc-1258344699.cos.accelerate.myqcloud.com/@tencent-ai/codebuddy-code/releases";
type Reason = Extract<CodeBuddyInstallResult, { ok: false }>["reason"];
type Report = (progress: CodeBuddyProgress) => void;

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

// Mirror the official native installer without executing downloaded shell scripts.
// Keep the vendor directory beside the installer until it exits.
export async function installNativeCodeBuddy(
  env: NodeJS.ProcessEnv,
  cancel: AbortSignal,
  report: Report,
  translated = false,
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
    const version = (await (await fetchRelease("latest", signal)).text()).trim();
    if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) return { ok: false, reason: "checksum" };
    const prefix = `download/${version}/`;
    const checksums = await (await fetchRelease(prefix + "checksums.txt", signal)).text();
    const expected = checksums.split(/\r?\n/).map(line => line.trim().split(/\s+/))
      .find(parts => parts.length === 2 && parts[1] === archive)?.[0];
    if (!expected || !/^[a-f0-9]{64}$/i.test(expected)) return { ok: false, reason: "checksum" };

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
    report({ stage: "verifying" });
    if (hash.digest("hex") !== expected.toLowerCase()) return { ok: false, reason: "checksum" };

    reason = "install_failed";
    report({ stage: "installing" });
    const tar = windows ? join(env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar";
    await run(tar, ["-xf", file, "-C", dir], env, dir, signal);
    const name = windows ? "codebuddy.exe" : "codebuddy";
    const binary = join(dir, name);
    if (!(await lstat(binary)).isFile()) return { ok: false, reason };
    if (!windows) await chmod(binary, 0o755);
    await run(binary, ["install", version], env, dir, signal);
    reason = "not_found";
    const installed = join(homedir(), ".local", "bin", name);
    if (!await run(installed, ["--version"], env, dir, signal)) return { ok: false, reason };
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (cancel.aborted) reason = "cancelled";
    else if (signal.aborted) reason = "timeout";
    else if (code === "EACCES" || code === "EPERM") reason = "permission";
    else if (code === "ENOSPC") reason = "disk";
    return { ok: false, reason };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
