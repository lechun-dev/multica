// @vitest-environment node
import { expect, it, vi } from "vitest";
import { displayVersion } from "./app-version";

vi.mock("electron", () => ({ app: {} }));

it("uses only the matching full preview version for the UI", () => {
  const preview = { tag: "v0.5.38-beta.1", channel: "prerelease" };
  expect(displayVersion("0.5.38", preview)).toBe("0.5.38-beta.1");
  expect(displayVersion("0.5.37", preview)).toBe("0.5.37");
  expect(displayVersion("0.5.38", { ...preview, channel: "stable" })).toBe("0.5.38");
  expect(displayVersion("0.5.38-beta.1", null)).toBe("0.5.38-beta.1");
});
