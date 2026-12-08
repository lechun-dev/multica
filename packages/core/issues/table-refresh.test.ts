// @vitest-environment node
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { issueKeys } from "./queries";
import { refetchIssueUpdateHints } from "./ws-updaters";

function setup() {
  const qc = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity, staleTime: Infinity}}});
  const key = [...issueKeys.tableAll("ws"), "rows", "page-a"];
  const readers: Array<(value: number) => void> = [];
  const observer = new QueryObserver(qc, {queryKey: key, queryFn: () =>
    new Promise<number>(resolve => readers.push(resolve))});
  const unmount = observer.subscribe(() => {});
  const notify = (ordinary = true) => refetchIssueUpdateHints(qc, "ws", new Set(["issue"]), ordinary);
  return {qc, key, readers, unmount, notify};
}

it("reconciles a burst during a table read with one trailing authoritative read", async () => {
  const {qc, key, readers, unmount, notify} = setup();
  const idle = [...issueKeys.tableAll("ws"), "rows", "page-b"];
  qc.setQueryData(idle, 0);
  const pending = Array.from({length: 20}, () => notify());
  expect(readers).toHaveLength(1);
  readers[0]!(1);
  await Promise.all(pending);
  await vi.waitFor(() => expect(readers).toHaveLength(2));
  readers[1]!(2);
  await vi.waitFor(() => expect(qc.getQueryData(key)).toBe(2));
  expect(qc.getQueryState(idle)?.isInvalidated).toBe(true);
  expect(readers).toHaveLength(2);
  unmount();
});

it("unknown or visibility-changing edits supersede even the first in-flight read", async () => {
  const {qc, key, readers, unmount, notify} = setup();
  const first = notify();
  const strict = notify(false);
  await vi.waitFor(() => expect(readers).toHaveLength(2));
  readers[1]!(2);
  await Promise.all([first, strict]);
  readers[0]!(1);
  await Promise.resolve();
  expect(qc.getQueryData(key)).toBe(2);
  expect(readers).toHaveLength(2);
  unmount();
});

it("does not start a trailing read for an unmounted page", async () => {
  const {qc, key, readers, unmount, notify} = setup();
  const refresh = notify();
  unmount();
  readers[0]!(1);
  await refresh;
  expect(readers).toHaveLength(1);
  expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
});
