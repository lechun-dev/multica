// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  localRuntimePlaceholdersForMachine,
  type LocalAccess,
} from "./local-runtime-access";

function access(overrides: Partial<LocalAccess> = {}): LocalAccess {
  return {
    daemonId: "daemon-1",
    provider: "codebuddy",
    issue: { label: "Not installed", control: "Install" },
    placeholder: true,
    ...overrides,
  };
}

describe("localRuntimePlaceholdersForMachine", () => {
  it("only keeps placeholders for the matching local daemon", () => {
    expect(localRuntimePlaceholdersForMachine([access()], "daemon-1", [])).toEqual([
      { provider: "codebuddy", issue: { label: "Not installed", control: "Install" } },
    ]);
    expect(localRuntimePlaceholdersForMachine([access()], "daemon-2", [])).toEqual([]);
    expect(localRuntimePlaceholdersForMachine([access()], null, [])).toEqual([]);
  });

  it("hides a placeholder once that provider has a registered runtime", () => {
    expect(localRuntimePlaceholdersForMachine([access()], "daemon-1", [{ provider: "codebuddy" }])).toEqual([]);
    expect(localRuntimePlaceholdersForMachine([access()], "daemon-1", [{ provider: "codex" }])).toHaveLength(1);
  });

  it("ignores access entries that did not opt into a placeholder", () => {
    expect(localRuntimePlaceholdersForMachine([access({ placeholder: false })], "daemon-1", [])).toEqual([]);
    expect(localRuntimePlaceholdersForMachine([access({ issue: null })], "daemon-1", [])).toEqual([]);
  });
});
