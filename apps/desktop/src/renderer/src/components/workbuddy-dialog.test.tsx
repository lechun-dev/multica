import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import { RESOURCES } from "@multica/views/locales";
import { WorkBuddyAction } from "./workbuddy-dialog";
import type { WorkBuddyAction as Action, WorkBuddyStatus } from "../../../shared/workbuddy";

const manage = vi.fn<(action: Action) => Promise<WorkBuddyStatus>>();
function show(os = "macos") {
  vi.stubGlobal("desktopAPI", { appInfo: { os } });
  vi.stubGlobal("daemonAPI", { workBuddyDesktop: manage });
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <I18nProvider locale="zh-Hans" resources={RESOURCES}>
        <WorkBuddyAction />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return client;
}

afterEach(() => {
  vi.unstubAllGlobals();
  manage.mockReset();
});

describe("WorkBuddy desktop connection", () => {
  it("requires explicit consent and refreshes only WorkBuddy catalogs", async () => {
    manage.mockResolvedValueOnce({ state: "cli", enabled: false })
      .mockResolvedValueOnce({ state: "ready", enabled: true });
    const client = show();
    for (const provider of ["codex", "dsh", "workbuddy"]) {
      await client.fetchQuery({
        queryKey: ["runtimes", "models", provider, "discovery"],
        meta: { runtimeProvider: provider },
        queryFn: async () => provider,
      });
    }
    expect(manage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "WorkBuddy" }));
    const connect = await screen.findByRole("button", { name: "允许连接" });
    expect(manage.mock.calls).toEqual([["status"]]);
    fireEvent.click(connect);
    expect(await screen.findByText(/已连接本机 WorkBuddy/)).toBeInTheDocument();
    expect(manage.mock.calls).toEqual([["status"], ["connect"]]);
    await waitFor(() => expect(client.getQueryData(["runtimes", "models", "workbuddy", "discovery"])).toBeUndefined());
    for (const provider of ["codex", "dsh"]) {
      expect(client.getQueryData(["runtimes", "models", provider, "discovery"])).toBe(provider);
    }
  });

  it("requires disconnecting before binding a different account", async () => {
    manage.mockResolvedValueOnce({ state: "account", enabled: true })
      .mockResolvedValueOnce({ state: "cli", enabled: false });
    show();
    fireEvent.click(screen.getByRole("button", { name: "WorkBuddy" }));
    const disconnect = await screen.findByRole("button", { name: "切回独立 CLI" });
    expect(screen.queryByRole("button", { name: "允许连接" })).toBeNull();
    fireEvent.click(disconnect);
    expect(await screen.findByText(/当前使用独立 CLI/)).toBeInTheDocument();
    expect(manage.mock.calls).toEqual([["status"], ["disconnect"]]);
  });

  it("hides the action on unsupported systems", () => {
    show("windows");
    expect(screen.queryByRole("button", { name: "WorkBuddy" })).toBeNull();
    expect(manage).not.toHaveBeenCalled();
  });
});
