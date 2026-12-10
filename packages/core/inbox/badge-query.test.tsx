// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient, setApiInstance } from "../api";
import { useInboxUnreadCount } from "./queries";

afterEach(() => setApiInstance(new ApiClient("")));

it("reads only the shared unread summary for a sidebar badge", async () => {
  const listInbox = vi.fn(async () => []);
  const getInboxUnreadSummary = vi.fn(async () => [{ workspace_id: "ws-1", count: 7 }]);
  setApiInstance(Object.assign(new ApiClient(""), { listInbox, getInboxUnreadSummary }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result, unmount, rerender } = renderHook(
    ({ wsId }) => useInboxUnreadCount(wsId),
    { initialProps: { wsId: "ws-1" }, wrapper },
  );
  try {
    await waitFor(() => expect(result.current).toBe(7));
    rerender({ wsId: "ws-2" });
    expect(result.current).toBe(0);
    expect(getInboxUnreadSummary).toHaveBeenCalledTimes(1);
    expect(listInbox).not.toHaveBeenCalled();
  } finally {
    unmount();
    qc.clear();
  }
});
