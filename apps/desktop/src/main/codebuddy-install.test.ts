// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasNpmOnPath, installCodeBuddyWithNpm } from "./codebuddy-install";

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: exec }));

const tempDirs: string[] = [];
function npmDir(fileName = "npm.cmd") {
  const dir = mkdtempSync(join(tmpdir(), "codebuddy-install-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, fileName), "");
  return dir;
}

beforeEach(() => {
  exec.mockReset();
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("CodeBuddy CLI install", () => {
  it("finds npm on PATH for each supported platform", () => {
    expect(hasNpmOnPath({ PATH: npmDir("npm.cmd") }, "win32")).toBe(true);
    expect(hasNpmOnPath({ PATH: npmDir("npm") }, "linux")).toBe(true);
    expect(hasNpmOnPath({ PATH: "" }, "win32")).toBe(false);
  });

  it("runs the official global npm install and reports success", async () => {
    const env = { PATH: npmDir() };
    exec.mockImplementation((_cmd, _args, _options, done) => done(null, "", ""));
    await expect(installCodeBuddyWithNpm(env, "win32")).resolves.toEqual({ ok: true });
    expect(exec).toHaveBeenCalledWith(
      "npm",
      expect.arrayContaining(["install", "-g", "@tencent-ai/codebuddy-code"]),
      expect.objectContaining({ shell: true, windowsHide: true }),
      expect.any(Function),
    );
  });

  it("distinguishes a missing npm, timeout and install failure", async () => {
    await expect(installCodeBuddyWithNpm({ PATH: "" }, "win32")).resolves.toEqual({ ok: false, reason: "npm_missing" });
    const env = { PATH: npmDir() };
    exec.mockImplementationOnce((_cmd, _args, _options, done) => done(Object.assign(new Error("timeout"), { killed: true }), "", ""));
    await expect(installCodeBuddyWithNpm(env, "win32")).resolves.toEqual({ ok: false, reason: "timeout" });
    exec.mockImplementationOnce((_cmd, _args, _options, done) => done(new Error("failed"), "", ""));
    await expect(installCodeBuddyWithNpm(env, "win32")).resolves.toEqual({ ok: false, reason: "install_failed" });
  });
});
