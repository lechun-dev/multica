// @vitest-environment node
import { describe, expect, it } from "vitest";
import { getProjectProgress } from "./project-issue-metrics";

describe("getProjectProgress", () => {
  it("falls back to the project-level totals a server without a progress summary sends", () => {
    expect(getProjectProgress({ issue_count: 9, done_count: 5 })).toMatchObject({
      unit: "issues",
      scope: 9,
      completed: 5,
      percent: 55,
    });
  });

  it("prefers the server's progress summary when present", () => {
    expect(
      getProjectProgress({
        issue_count: 9,
        done_count: 5,
        progress: { unit: "issues", scope: 12, completed: 6, started: 2, unstarted: 4, cancelled: 1, percent: 50 },
      }),
    ).toMatchObject({ scope: 12, completed: 6, percent: 50 });
  });
});
