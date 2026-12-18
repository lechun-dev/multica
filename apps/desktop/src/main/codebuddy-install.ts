import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CodeBuddyInstallResult } from "../shared/codebuddy";

const CODEBUDDY_PACKAGE = "@tencent-ai/codebuddy-code";
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;

function pathValue(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? env.path ?? "";
}

export function hasNpmOnPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const separator = platform === "win32" ? ";" : ":";
  const names = platform === "win32"
    ? ["npm.cmd", "npm.exe", "npm.bat"]
    : ["npm"];
  return pathValue(env).split(separator).some((entry) => {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    return dir !== "" && names.some((name) => existsSync(join(dir, name)));
  });
}

function runNpm(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; timedOut: boolean }> {
  return new Promise((resolve) => {
    execFile(
      "npm",
      ["install", "-g", CODEBUDDY_PACKAGE, "--no-audit", "--no-fund", "--loglevel=error"],
      {
        env,
        windowsHide: true,
        timeout: timeoutMs,
        signal,
        maxBuffer: 4 * 1024 * 1024,
        shell: platform === "win32",
      },
      (error) => {
        if (!error) {
          resolve({ ok: true, timedOut: false });
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        resolve({ ok: false, timedOut: Boolean(error.killed) || code === "ETIMEDOUT" });
      },
    );
  });
}

export async function installCodeBuddyWithNpm(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  signal?: AbortSignal,
): Promise<CodeBuddyInstallResult> {
  if (!hasNpmOnPath(env, platform)) {
    return { ok: false, reason: "npm_missing" };
  }
  const result = await runNpm(env, platform, INSTALL_TIMEOUT_MS, signal);
  if (signal?.aborted) return { ok: false, reason: "cancelled" };
  if (result.ok) return { ok: true };
  return { ok: false, reason: result.timedOut ? "timeout" : "install_failed" };
}
