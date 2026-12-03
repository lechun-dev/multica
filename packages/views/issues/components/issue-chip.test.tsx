import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IssueChip } from "./issue-chip";
import { IssueSurfaceVisibilityProvider } from "../surface/visibility-context";

const api = vi.hoisted(() => ({ getIssue: vi.fn(), listIssues: vi.fn() }));
vi.mock("@multica/core/api", async (load) => ({
  ...(await load<typeof import("@multica/core/api")>()),
  api,
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace-1" }));

vi.mock("./status-icon", () => ({
  StatusIcon: ({ className }: { className?: string }) => (
    <svg data-testid="status-icon" className={className} />
  ),
}));

function renderChip(child: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{child}</QueryClientProvider>);
}

describe("IssueChip", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.listIssues.mockResolvedValue({ issues: [], total: 0 });
    api.getIssue.mockResolvedValue({
      id: "issue-1", identifier: "MUL-3405", status: "todo",
      title: "A very long issue title that should stay inside a narrow chat bubble",
    });
  });

  it("resolves one issue by ID and truncates its title within the chip", async () => {
    renderChip(<IssueChip issueId="issue-1" />);
    await screen.findByText("MUL-3405");
    expect(api.getIssue).toHaveBeenCalledTimes(1);
    expect(api.listIssues).not.toHaveBeenCalled();

    const chip = screen.getByText("MUL-3405").closest(".issue-mention");
    // 18rem bounds the chip against a long title so it cannot dominate a line
    // of prose (#6732); 100% keeps it inside a narrow parent such as a chat
    // bubble. ProjectChip carries the identical cap — see its own test.
    expect(chip).toHaveClass("min-w-0");
    expect(chip).toHaveClass("max-w-[min(18rem,100%)]");
    expect(screen.getByText("A very long issue title that should stay inside a narrow chat bubble"))
      .toHaveClass("min-w-0", "truncate");
  });

  it("truncates unresolved fallback labels inside the chip width", () => {
    api.getIssue.mockRejectedValue(new Error("not found"));
    renderChip(
      <IssueChip
        issueId="missing-issue"
        fallbackLabel="MUL-999999999999999999999999999999999"
      />,
    );

    expect(screen.getByText("MUL-999999999999999999999999999999999"))
      .toHaveClass("min-w-0", "truncate");
  });

  it("does not request data before visibility is ready or for a presentation-only override", () => {
    renderChip(<>
      <IssueSurfaceVisibilityProvider ready={false} includeWorkspaceOwned={false}>
        <IssueChip issueId="issue-1" fallbackLabel="Not ready" />
      </IssueSurfaceVisibilityProvider>
      <IssueChip issueId="issue-2">Current issue</IssueChip>
    </>);
    expect(screen.getByText("Not ready")).toBeInTheDocument();
    expect(screen.getByText("Current issue")).toBeInTheDocument();
    expect(api.getIssue).not.toHaveBeenCalled();
    expect(api.listIssues).not.toHaveBeenCalled();
  });
});
