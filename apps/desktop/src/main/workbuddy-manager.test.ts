// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WorkBuddyManager } from "./workbuddy-manager";
import { parseWorkBuddyStatus } from "../shared/workbuddy";

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: exec }));

const target = { bin: "fake", profile: "desktop-a", args: ["--profile", "desktop-a"], env: {} };
const detected = { state: "cli_detected", enabled: false };

describe("WorkBuddy manager", () => {
  beforeEach(() => {
    exec.mockReset().mockImplementation((_bin, _args, _options, done) => {
      done(null, JSON.stringify({ ...detected, token: "secret" }));
    });
  });

  it("consumes the startup probe once and always rechecks on refresh", async () => {
    const manager = new WorkBuddyManager();
    manager.prepare(target);
    expect(await manager.run(target, "status")).toEqual(detected);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0][1]).toEqual(["daemon", "workbuddy-desktop", "status", ...target.args]);
    await manager.run(target, "status");
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("does not reuse a different profile's result", async () => {
    const manager = new WorkBuddyManager();
    manager.prepare(target);
    await manager.run({ ...target, profile: "desktop-b", args: ["--profile", "desktop-b"] }, "status");
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("aborts one pending login and blocks overlapping actions", async () => {
    exec.mockImplementationOnce((_bin, _args, options, done) => {
      options.signal.addEventListener("abort", () => done(new Error("private"), ""));
    });
    const manager = new WorkBuddyManager();
    const login = manager.run(target, "cli-login");
    expect((await manager.run(target, "cli-login")).state).toBe("error");
    expect((await manager.run(target, "connect")).state).toBe("error");
    expect(exec).toHaveBeenCalledTimes(1);
    manager.cancel();
    expect(await login).toEqual({ state: "cli_cancelled", enabled: false });
    expect(await manager.run(target, "status")).toEqual(detected);
  });

  it("only exposes a positive model count for authorized CLI sessions", () => {
    const parse = (modelCount: unknown, state = "cli_detected") =>
      parseWorkBuddyStatus(JSON.stringify({ state, enabled: false, modelCount, token: "private" }));
    expect(parse(31)).toEqual({ ...detected, modelCount: 31 });
    expect(parse("31")).toEqual(detected);
    expect(parse(-1)).toEqual(detected);
    for (const state of ["cli_login", "cli_browser_failed", "cli_models_missing"]) {
      expect(parse(4, state)).toEqual({ state, enabled: false });
    }
  });

  it("only shows absolute local CLI paths without control characters", () => {
    const parse = (cliPath: string) =>
      parseWorkBuddyStatus(JSON.stringify({ ...detected, cliPath, token: "private" }));
    for (const cliPath of ["/opt/My CLI/workbuddy", "D:\\Apps\\WorkBuddyAI-app.exe"]) {
      expect(parse(cliPath)).toEqual({ ...detected, cliPath });
    }
    for (const path of ["workbuddy", "https://example.com", "//host/share", "/tmp/a\nb", "/foo/\u202ebar"]) {
      expect(parse(path)).toEqual(detected);
    }
  });

  it("discards unknown, malformed and contradictory output", () => {
    for (const raw of ["private", '{"state":"private","enabled":true}', '{"state":"cli_detected","enabled":true}', '{"state":"ready","enabled":false}']) {
      expect(parseWorkBuddyStatus(raw)).toEqual({ state: "error", enabled: false });
    }
  });
});
