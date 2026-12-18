// @vitest-environment node
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installNativeCodeBuddy, nativeArchive, verifyNativeCodeBuddy, type InstallTrace } from "./codebuddy-native-install";

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: exec }));

const payload = "mock archive";
const hash = createHash("sha256").update(payload).digest("hex");
const name = process.platform === "win32" ? "codebuddy.exe" : "codebuddy";

function release(checksum = hash) {
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("/latest")) return new Response("4.5.6\n");
    if (url.endsWith("/checksums.txt")) {
      const lines = [true, false].map(musl => checksum + "  " + nativeArchive(process.platform, process.arch, musl));
      return new Response(lines.join("\r\n"));
    }
    return new Response(payload, { headers: { "Content-Length": String(payload.length) } });
  });
  vi.stubGlobal("fetch", fetch);
  exec.mockImplementation((_file, args, options, done) => {
    if (args[0] === "-xf") writeFileSync(join(options.cwd, name), "mock");
    done(null, "4.5.6");
  });
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
  exec.mockReset();
});

describe("native CodeBuddy setup", () => {
  const home = "C:\\Users\\华为 User";
  const env = { PATH: "", USERPROFILE: home, LOCALAPPDATA: "D:\\用户 Data" };
  const verify = (trace: InstallTrace, local = env.LOCALAPPDATA) =>
    verifyNativeCodeBuddy({ ...env, LOCALAPPDATA: local }, home, new AbortController().signal, trace, "win32");

  it("verifies the native Windows binary without PATH or Git Bash", async () => {
    exec.mockImplementation((_file, _args, _options, done) => done(null, "4.5.6", "Git Bash not found"));
    const trace: InstallTrace = {};
    expect(await verify(trace)).toEqual({ ok: true });
    expect(exec.mock.calls[0].slice(0, 2)).toEqual(["D:\\用户 Data\\codebuddy\\bin\\codebuddy.exe", ["--version"]]);
    expect(trace).toMatchObject({ source: "localappdata", verified: true });
    expect(JSON.stringify(trace)).not.toMatch(/用户|华为|Git Bash/);
  });

  it.each(["", "relative"])("falls back to the Windows profile then .local for LOCALAPPDATA=%s", async local => {
    exec.mockImplementationOnce((_file, _args, _options, done) => done({ code: "ENOENT" }))
      .mockImplementationOnce((_file, _args, _options, done) => done(null, "4.5.6"));
    const trace: InstallTrace = {};
    expect(await verify(trace, local)).toEqual({ ok: true });
    expect(exec.mock.calls.map(call => call[0])).toEqual([
      home + "\\AppData\\Local\\codebuddy\\bin\\codebuddy.exe", home + "\\.local\\bin\\codebuddy.exe",
    ]);
    expect(trace.source).toBe("dot-local");
  });

  it("only reports missing when both candidates are absent", async () => {
    exec.mockImplementation((_file, _args, _options, done) => done({ code: "ENOENT" }));
    expect(await verify({})).toEqual({ ok: false, reason: "not_found" });
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("does not mask an unusable binary with another installation", async () => {
    exec.mockImplementation((_file, _args, _options, done) => done(null, "  "));
    expect(await verify({})).toEqual({ ok: false, reason: "version_failed" });
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it("selects official archives without guessing Windows ARM support", () => {
    expect(nativeArchive("win32", "x64", false)).toBe("codebuddy-code_Windows_x86_64.zip");
    expect(nativeArchive("win32", "arm64", false)).toBeNull();
    expect(nativeArchive("darwin", "arm64", false)).toBe("codebuddy-code_Darwin_arm64.tar.gz");
    expect(nativeArchive("darwin", "x64", false)).toBe("codebuddy-code_Darwin_x86_64.tar.gz");
    expect(nativeArchive("linux", "arm64", true)).toBe("codebuddy-code_Linux_arm64_musl.tar.gz");
    expect(nativeArchive("linux", "x64", false)).toBe("codebuddy-code_Linux_x86_64.tar.gz");
  });

  it("downloads a verified release, installs without npm and removes temporary files", async () => {
    const fetch = release();
    const report = vi.fn();
    const result = await installNativeCodeBuddy({ PATH: "" }, new AbortController().signal, report);
    expect(result).toEqual({ ok: true });
    expect(fetch.mock.calls[2][0]).toContain("/download/4.5.6/codebuddy-code_");
    expect(report.mock.calls.map(([p]) => p.stage)).toEqual(["downloading", "verifying", "installing"]);
    expect(report.mock.calls[0][0].bytes).toBe(payload.length);
    const dir = exec.mock.calls[0][2].cwd;
    expect(exec).toHaveBeenCalledTimes(3);
    expect(exec.mock.calls[1].slice(0, 2)).toEqual([join(dir, name), ["install", "4.5.6"]]);
    const installed = process.platform === "win32"
      ? join(homedir(), "AppData", "Local", "codebuddy", "bin", name)
      : join(homedir(), ".local", "bin", name);
    expect(exec.mock.calls[2].slice(0, 2)).toEqual([installed, ["--version"]]);
    expect(existsSync(dir)).toBe(false);
  });

  it("never extracts or executes an invalid download", async () => {
    release("0".repeat(64));
    expect(await installNativeCodeBuddy({}, new AbortController().signal, vi.fn()))
      .toEqual({ ok: false, reason: "checksum" });
    expect(exec).not.toHaveBeenCalled();
  });

  it("stops when cancelled before download", async () => {
    const fetch = release();
    expect(await installNativeCodeBuddy({}, AbortSignal.abort(), vi.fn()))
      .toEqual({ ok: false, reason: "cancelled" });
    expect(fetch).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it("cleans up after an extraction failure", async () => {
    release();
    exec.mockImplementationOnce((_file, _args, _options, done) => done({ code: "ENOSPC" }));
    expect(await installNativeCodeBuddy({}, new AbortController().signal, vi.fn()))
      .toEqual({ ok: false, reason: "disk" });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(existsSync(exec.mock.calls[0][2].cwd)).toBe(false);
  });
});
