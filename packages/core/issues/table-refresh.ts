import type { QueryClient } from "@tanstack/react-query";
import { issueKeys } from "./queries";

const pendingFollowups = new WeakSet<Promise<unknown>>();

// 2026-12-08 coder(lq): Branches and cursor pages are independent reads. Let
// each finish and reconcile once for edits received after its snapshot began.
export function refreshTableAfterEdit(client: QueryClient, wsId: string) {
  const cache = client.getQueryCache();
  const filters = { queryKey: issueKeys.tableAll(wsId) };
  for (const query of cache.findAll(filters)) {
    const flight = query.promise;
    if (query.state.fetchStatus !== "fetching" || !flight || pendingFollowups.has(flight)) continue;
    pendingFollowups.add(flight);
    void flight.then(() => {
      if (cache.get(query.queryHash) !== query || query.promise !== flight) return;
      return client.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false });
    }, () => { /* Keep the existing error/retry and cancellation policy. */ });
  }
  return client.invalidateQueries(filters, { cancelRefetch: false });
}
