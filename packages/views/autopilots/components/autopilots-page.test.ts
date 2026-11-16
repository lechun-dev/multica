// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Built-in templates moved out of the page into their own module; the prompt
// contract below belongs to the template definition, not the page shell.
const templateSource = readFileSync(
  "autopilots/components/autopilot-templates.ts",
  "utf8",
);

describe("built-in Autopilot templates", () => {
  it("queries only backlog issues in the bug triage template", () => {
    const prompt = templateSource.match(/id: "bug_triage",\s*prompt: `([^`]*)`/s)?.[1];

    expect(prompt).toBeDefined();
    expect(prompt?.split("\n", 1)[0]?.trimEnd()).toBe(
      "1. List all backlog issues that have not been prioritized",
    );
    expect(prompt).not.toContain('status "triage"');
  });
});
