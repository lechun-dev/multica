// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CodeBuddyManager } from "./codebuddy-manager";
import { parseCodeBuddyStatus } from "../shared/codebuddy";

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: exec }));

const target = { bin: "fake", profile: "desktop-a", args: ["--profile", "desktop-a"], env: {} };
const detected = { state: "cli_detected" };

describe("CodeBuddy manager", () => {
  beforeEach(() => {
    exec.mockReset().mockImplementation((_bin, _args, _options, done) => {
      done(null, JSON.stringify({ ...detected, token: "secret" }));
    });
  });

  it("runs the CodeBuddy CLI check against the active profile", async () => {
    const manager = new CodeBuddyManager();
    expect(await manager.run(target, "status")).toEqual(detected);
    expect(exec.mock.calls[0][1]).toEqual(["daemon", "codebuddy-cli", "status", ...target.args]);
  });

  it("aborts one pending login and blocks overlapping actions", async () => {
    exec.mockImplementationOnce((_bin, _args, options, done) => {
      options.signal.addEventListener("abort", () => done(new Error("private"), ""));
    });
    const manager = new CodeBuddyManager();
    const login = manager.run(target, "cli-login");
    expect((await manager.run(target, "status")).state).toBe("error");
    expect(exec).toHaveBeenCalledTimes(1);
    manager.cancel();
    expect(await login).toEqual({ state: "cli_cancelled" });
    expect(await manager.run(target, "status")).toEqual(detected);
  });

  it("only exposes a positive model count for authorized CLI sessions", () => {
    const parse = (modelCount: unknown, state = "cli_detected") =>
      parseCodeBuddyStatus(JSON.stringify({ state, modelCount, token: "private" }));
    expect(parse(31)).toEqual({ ...detected, modelCount: 31 });
    expect(parse("31")).toEqual(detected);
    expect(parse(-1)).toEqual(detected);
    expect(parse(4, "cli_login")).toEqual({ state: "cli_login" });
  });

  it("discards unknown and malformed output", () => {
    for (const raw of ["private", '{"state":"private"}', '{"state":"ready"}', '{"state":"cli_detected","enabled":true}']) {
      const expected = raw.includes("cli_detected") ? detected : { state: "error" };
      expect(parseCodeBuddyStatus(raw)).toEqual(expected);
    }
  });
});
