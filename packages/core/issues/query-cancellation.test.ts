// @vitest-environment node
import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiClient, setApiInstance } from "../api";
import type { IssueTableQuerySpec, IssueTableRowsRequest } from "../types";
import {
  childIssueProgressOptions,
  issueListOptions,
  issueTableFacetsOptions,
  issueTableGroupsOptions,
  issueTableRowPageOptions,
  projectGanttIssuesOptions,
} from "./queries";
import { refetchIssueUpdateHints } from "./ws-updaters";

const query: IssueTableQuerySpec = {
  scope: { kind: "workspace" },
  filters: {},
  sort: { field: "position", direction: "asc" },
};
const rows: IssueTableRowsRequest = {
  query,
  group: { kind: "status" },
  group_key: "todo",
  hierarchy: { enabled: false },
  parent_id: null,
  page: { limit: 50, cursor: null },
};
const scenarios = [
  { name: "status lists", requests: 4, observe: (qc: QueryClient) => new QueryObserver(qc, issueListOptions("ws")) },
  { name: "ID-window lists", requests: 1, observe: (qc: QueryClient) => new QueryObserver(qc, {
    queryKey: ["issues", "ws", "flat", "ids"],
    queryFn: ({ signal }) => api.listIssues({ ids: ["issue"] }, { signal }),
  }) },
  { name: "Gantt pages", requests: 1, observe: (qc: QueryClient) => new QueryObserver(qc, projectGanttIssuesOptions("ws", "project")) },
  { name: "table rows", requests: 1, observe: (qc: QueryClient) => new QueryObserver(qc, issueTableRowPageOptions("ws", rows)) },
  { name: "table groups", requests: 1, observe: (qc: QueryClient) => new InfiniteQueryObserver(qc, issueTableGroupsOptions("ws", query, { kind: "status" })) },
  { name: "table facets", requests: 1, observe: (qc: QueryClient) => new QueryObserver(qc, issueTableFacetsOptions("ws", { query, facets: [{ kind: "status" }] })) },
  { name: "child progress", requests: 1, observe: (qc: QueryClient) => new QueryObserver(qc, childIssueProgressOptions("ws")) },
];

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).reverse().forEach((cleanup) => cleanup());
  vi.unstubAllGlobals();
});

it("stops superseded list HTTP reads when a realtime hint starts their replacements", async () => {
  const { qc, requests } = setup();
  const observer = new QueryObserver(qc, issueListOptions("ws"));
  cleanups.push(observer.subscribe(() => {}));
  await vi.waitFor(() => expect(requests).toHaveLength(4));
  const refresh = refetchIssueUpdateHints(qc, "ws", new Set(["issue"]));
  await vi.waitFor(() => expect(requests).toHaveLength(8));
  expect(requests.slice(0, 4).every(({ signal }) => signal?.aborted)).toBe(true);
  requests.slice(4).forEach(({ finish }) => finish());
  await refresh;
  expect(observer.getCurrentResult().isSuccess).toBe(true);
  expect(requests).toHaveLength(8);
});

it("keeps ordinary table edits serialized with one trailing read rather than aborting each burst", async () => {
  const { qc, requests } = setup();
  const observer = new QueryObserver(qc, issueTableRowPageOptions("ws", rows));
  cleanups.push(observer.subscribe(() => {}));
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  const refreshes = Array.from({ length: 20 }, () => refetchIssueUpdateHints(qc, "ws", new Set(["issue"]), true));
  expect(requests).toHaveLength(1);
  expect(requests[0]!.signal?.aborted).toBe(false);
  requests[0]!.finish();
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  requests[1]!.finish();
  await Promise.all(refreshes);
  await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false));
  expect(observer.getCurrentResult().isSuccess).toBe(true);
  expect(requests).toHaveLength(2);
});

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  cleanups.push(() => qc.clear());
  setApiInstance(new ApiClient("https://api.example.test"));
  const requests: Array<{ signal: AbortSignal | null | undefined; finish: () => void }> = [];
  vi.stubGlobal("fetch", vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const signal = init?.signal;
    const abort = () => reject(new DOMException("Request cancelled", "AbortError"));
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    requests.push({ signal, finish: () => {
      signal?.removeEventListener("abort", abort);
      resolve(new Response(JSON.stringify({
        query_fingerprint: "fp", issues: [], total: 0, groups: [], rows: [],
        branch_total: 0, facets: [], progress: [], next_cursor: null,
      }), { status: 200, headers: { "Content-Type": "application/json" } }));
    } });
  })));
  return { qc, requests };
}

describe.each(scenarios)("$name HTTP cancellation", ({ observe, requests: expectedRequests }) => {
  it("aborts every HTTP request when the query is explicitly cancelled", async () => {
    const { qc, requests } = setup();
    const observer = observe(qc);
    cleanups.push(observer.subscribe(() => {}));
    await vi.waitFor(() => expect(requests).toHaveLength(expectedRequests));
    await qc.cancelQueries();
    expect(requests.map(({ signal }) => signal?.aborted)).toEqual(Array(expectedRequests).fill(true));
    expect(observer.getCurrentResult().isError).toBe(false);
  });

  it("shares a read until the last subscriber leaves and keeps completed data cached", async () => {
    const { qc, requests } = setup();
    const first = observe(qc);
    const second = observe(qc);
    const unsubscribeFirst = first.subscribe(() => {});
    const unsubscribeSecond = second.subscribe(() => {});
    cleanups.push(unsubscribeFirst, unsubscribeSecond);
    await vi.waitFor(() => expect(requests).toHaveLength(expectedRequests));
    unsubscribeFirst();
    expect(requests.some(({ signal }) => signal?.aborted)).toBe(false);
    requests.forEach(({ finish }) => finish());
    await vi.waitFor(() => expect(second.getCurrentResult().isSuccess).toBe(true));
    unsubscribeSecond();
    const remounted = observe(qc);
    cleanups.push(remounted.subscribe(() => {}));
    expect(remounted.getCurrentResult().isSuccess).toBe(true);
    expect(requests).toHaveLength(expectedRequests);
  });

  it("aborts an unfinished HTTP read when its last subscriber leaves", async () => {
    const { qc, requests } = setup();
    const unsubscribe = observe(qc).subscribe(() => {});
    cleanups.push(unsubscribe);
    await vi.waitFor(() => expect(requests).toHaveLength(expectedRequests));
    unsubscribe();
    expect(requests.map(({ signal }) => signal?.aborted)).toEqual(Array(expectedRequests).fill(true));
  });
});
