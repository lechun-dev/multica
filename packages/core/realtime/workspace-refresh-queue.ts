export function createWorkspaceRefreshQueue(refresh: (wsId: string) => Promise<void>) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlight = new Set<string>();
  const dirty = new Set<string>();
  let disposed = false;

  const schedule = (wsId: string) => {
    if (disposed) return;
    dirty.add(wsId);
    if (timers.has(wsId) || inFlight.has(wsId)) return;
    // 2026-12-09 coder(lq): A fixed window bounds continuous event streams;
    // serialize reads and retain one trailing refresh instead of cancelling slow reads.
    timers.set(wsId, setTimeout(async () => {
      timers.delete(wsId);
      dirty.delete(wsId);
      inFlight.add(wsId);
      try {
        await refresh(wsId);
      } finally {
        inFlight.delete(wsId);
        if (dirty.has(wsId)) schedule(wsId);
      }
    }, 1_000));
  };

  return {
    schedule,
    dispose() {
      disposed = true;
      timers.forEach(clearTimeout);
      timers.clear();
      dirty.clear();
    },
  };
}
