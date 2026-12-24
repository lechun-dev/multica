// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAmsCheck, sameMacIdentity } from "./ams-consent";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ams-consent-"));
  dirs.push(dir);
  const info = { version: "2.0.0-rc.10", sha512: "hash", path: "a.zip", releaseDate: "",
    files: [{ url: "a.zip", sha512: "hash", size: 50 }] };
  const offer = { isUpdateAvailable: true, updateInfo: info };
  const options = {
    reminderPath: join(dir, "later.json"),
    current: "2.0.0-rc.9", now: vi.fn(() => 10),
    check: vi.fn(async () => offer), ask: vi.fn(async () => false),
    download: vi.fn(async () => {}), onApprovalFailure: vi.fn(),
  };
  return { options, info, offer, runner: createAmsCheck(options) };
}

it("honors a persisted deferral, manual checks, higher releases and expiry", async () => {
  const { runner, options, info } = fixture();
  await runner.check(false);
  const reopened = createAmsCheck(options);
  await reopened.check(false);
  expect(options.ask).toHaveBeenCalledTimes(1);
  await reopened.check(true);
  expect(options.ask).toHaveBeenCalledTimes(2);
  info.version = "2.0.0-rc.11";
  await reopened.check(false);
  options.now.mockReturnValue(86400010);
  await reopened.check(false);
  expect(options.ask).toHaveBeenCalledTimes(4);
  expect(options.download).not.toHaveBeenCalled();
});

it("coalesces checks, downloads once with a fresh URL and rechecks before installing", async () => {
  const { runner, options, info, offer } = fixture();
  const fresh = { ...info };
  options.check.mockResolvedValueOnce(offer).mockResolvedValueOnce({ ...offer, updateInfo: fresh });
  options.ask.mockResolvedValue(true);
  await expect(runner.beforeInstall()).rejects.toThrow();
  await Promise.all([runner.check(false), runner.check(true)]);
  expect(options.check).toHaveBeenCalledTimes(2);
  expect(options.download).toHaveBeenCalledOnce();
  expect(vi.mocked(options.download).mock.calls[0] as unknown[]).toEqual([fresh]);
  await runner.check(false);
  expect(options.ask).toHaveBeenCalledOnce();
  await runner.beforeInstall();
  expect(options.check).toHaveBeenCalledTimes(4);
  await expect(runner.beforeInstall()).rejects.toThrow();
});

it.each(["version", "withdrawn", "path", "sha512", "size"])("blocks %s changes after consent", async field => {
  const { runner, options, offer, info } = fixture();
  options.ask.mockResolvedValue(true);
  const changed = { ...info, [field]: "different", files: [{ ...info.files[0], size: field === "size" ? 42 : 50 }] };
  options.check.mockResolvedValueOnce(offer).mockResolvedValueOnce({
    isUpdateAvailable: field !== "withdrawn", updateInfo: changed,
  });
  await expect(runner.check(false)).rejects.toThrow();
  expect(options.download).not.toHaveBeenCalled();
  expect(options.onApprovalFailure).toHaveBeenCalledOnce();
});

it("rejects withdrawal at restart and never authorizes a failed download", async () => {
  const { runner, options, offer } = fixture();
  options.ask.mockResolvedValue(true);
  options.download.mockRejectedValueOnce(Error("failed"));
  await expect(runner.check(true)).rejects.toThrow();
  await expect(runner.beforeInstall()).rejects.toThrow();
  await runner.check(true);
  options.check.mockResolvedValueOnce({ ...offer, isUpdateAvailable: false });
  await expect(runner.beforeInstall()).rejects.toThrow();
});

it("does not ask for a current version or surface background network errors as download failures", async () => {
  const { runner, options, offer } = fixture();
  options.check.mockResolvedValueOnce({ ...offer, isUpdateAvailable: false }).mockRejectedValueOnce(Error("offline"));
  expect(await runner.check(true)).toMatchObject({ available: false });
  await expect(runner.check(false)).rejects.toThrow();
  expect(options.ask).not.toHaveBeenCalled();
  expect(options.onApprovalFailure).not.toHaveBeenCalled();
});

it("requires the same signed macOS identifier and development team", () => {
  const identity = "Identifier=example.desktop\nTeamIdentifier=ABCDE12345\n";
  expect(sameMacIdentity(identity, identity)).toBe(true);
  expect(sameMacIdentity(identity, identity.replace("desktop", "preview"))).toBe(false);
  expect(sameMacIdentity(identity, identity.replace("ABCDE", "ABCDZ"))).toBe(false);
  expect(sameMacIdentity("", "")).toBe(false);
  expect(sameMacIdentity(identity, "Identifier=example.desktop\nTeamIdentifier=not set")).toBe(false);
});
