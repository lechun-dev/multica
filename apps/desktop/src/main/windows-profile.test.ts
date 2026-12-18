// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveDesktopIdentity } from "../shared/desktop-identity";
import { packagedProfilePath } from "./windows-profile";

const stable = resolveDesktopIdentity({ isDev: false, variant: "lechun" });
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mission-profile-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("uses the original profile across restarts only after migration", () => {
  const legacy = join(root, "Multica");
  const current = join(root, "Multica Lechun");
  mkdirSync(legacy);
  expect(packagedProfilePath(root, stable, "win32")).toBe(current);
  mkdirSync(join(current, ".use-multica-profile"), { recursive: true });
  expect(packagedProfilePath(root, stable, "win32")).toBe(legacy);
  expect(packagedProfilePath(root, stable, "win32")).toBe(legacy);
  rmSync(legacy, { recursive: true });
  expect(packagedProfilePath(root, stable, "win32")).toBe(current);
});

it("never accepts a path supplied in a marker file", () => {
  mkdirSync(join(root, "Multica"));
  const current = join(root, "Multica Lechun");
  mkdirSync(current);
  writeFileSync(join(current, ".use-multica-profile"), "Multica");
  expect(packagedProfilePath(root, stable, "win32")).toBe(current);
});

it.each(["darwin", "linux", "win32"] as const)("preserves unrelated profiles on %s", (platform) => {
  const identity = platform === "win32"
    ? resolveDesktopIdentity({ isDev: false, variant: "lechun-preview" })
    : stable;
  const current = join(root, identity.userDataDirectoryName);
  mkdirSync(join(root, "Multica"));
  mkdirSync(join(current, ".use-multica-profile"), { recursive: true });
  expect(packagedProfilePath(root, identity, platform)).toBe(current);
});
