// @vitest-environment jsdom
import { focusManager, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { createQueryClient } from "../query-client";
import type { Agent } from "../types";
import { agentListOptions, workspaceKeys } from "./queries";

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  api: { listAgents: vi.fn() },
}));

function agent(
  availability?: Agent["runtime_availability"],
  archived = false,
): Agent {
  return {
    id: "a1",
    workspace_id: "ws-1",
    runtime_id: "r1",
    name: "Reviewer",
    description: "",
    instructions: "",
    avatar_url: null,
    runtime_mode: "local",
    runtime_config: {},
    custom_args: [],
    visibility: "private",
    permission_mode: "private",
    invocation_targets: [],
    status: "idle",
    max_concurrent_tasks: 1,
    model: "",
    owner_id: "u1",
    skills: [],
    created_at: "",
    updated_at: "",
    archived_at: archived ? "2026-01-01T00:00:00Z" : null,
    archived_by: null,
    runtime_availability: availability,
  };
}

describe("agent directory refresh", () => {
  let client: ReturnType<typeof createQueryClient>;
  const read = vi.mocked(api.listAgents);
  const unsubscribe: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    focusManager.setFocused(true);
    client = createQueryClient();
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, retry: false },
    });
    client.mount();
    read.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    unsubscribe.splice(0).forEach((stop) => stop());
    client.unmount();
    client.clear();
    focusManager.setFocused(undefined);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function observe(data?: Agent[], wsId = "ws-1") {
    if (data) client.setQueryData(workspaceKeys.agents(wsId), data);
    const observer = new QueryObserver(client, agentListOptions(wsId));
    unsubscribe.push(observer.subscribe(() => {}));
    return observer;
  }

  it.each([
    ["online", [agent("online")]],
    ["offline", [agent("offline")]],
    ["legacy response", [agent()]],
    ["archived", [agent("unstable", true)]],
    ["empty", []],
  ] satisfies Array<[string, Agent[]]>)(
    "does not poll an idle %s directory",
    async (_label, data) => {
      observe(data);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(read).not.toHaveBeenCalled();
    },
  );

  it("rechecks an unstable projection once after five minutes, then stops when offline", async () => {
    read.mockResolvedValue([agent("offline")]);
    const observer = observe([agent("unstable")]);
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(observer.getCurrentResult().data?.[0]?.runtime_availability).toBe("offline");
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("loads a cold directory once and shares it between observers", async () => {
    read.mockResolvedValue([agent("online")]);
    observe();
    observe();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith({ workspace_id: "ws-1", include_archived: true });
  });

  it("does not postpone the unstable recheck when another consumer mounts", async () => {
    read.mockResolvedValue([agent("offline")]);
    observe([agent("unstable")]);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    observe();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("stops the pending recheck when an event refresh confirms recovery", async () => {
    read.mockResolvedValue([agent("online")]);
    observe([agent("unstable")]);
    await vi.advanceTimersByTimeAsync(60_000);
    await client.invalidateQueries({ queryKey: workspaceKeys.agents("ws-1") });
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not repeatedly request the directory while the recheck is slow", async () => {
    let resolve!: (data: Agent[]) => void;
    read.mockReturnValue(new Promise<Agent[]>((done) => {
      resolve = done;
    }));
    observe([agent("unstable")]);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
    resolve([agent("offline")]);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not spin after a failed recheck and can recover on a later event", async () => {
    read.mockRejectedValueOnce(new Error("unavailable"));
    const observer = observe([agent("unstable")]);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(observer.getCurrentResult().isError).toBe(true);
    read.mockResolvedValue([agent("offline")]);
    await client.invalidateQueries({ queryKey: workspaceKeys.agents("ws-1") });
    expect(observer.getCurrentResult().data?.[0]?.runtime_availability).toBe("offline");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("refreshes a stale directory when the page regains focus, not while idle", async () => {
    read.mockResolvedValue([agent("offline")]);
    observe([agent("online")]);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(read).not.toHaveBeenCalled();
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("cancels the unstable timer when the last consumer unmounts", async () => {
    observe([agent("unstable")]);
    unsubscribe.pop()?.();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(read).not.toHaveBeenCalled();
  });
});
