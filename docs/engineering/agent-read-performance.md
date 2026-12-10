# Scoped agent reads

## Changes and compatibility

- Resolve agent visibility before querying the task snapshot, and constrain both
  the active-task and latest-outcome branches to candidate agent IDs. Keep the
  workspace predicate even when the caller supplies IDs.
- Retain all active rows, deferred wakeups, the latest completed/failed outcome,
  existing response fields, and subsequent live task/project permission checks.
  Empty candidates return no tasks, never the entire workspace.
- Owner catalog workload reads use only its unarchived candidate agents.
- Queue hints use one batch of admission counts for agents represented by queued
  responses instead of loading every profile and another full task snapshot.
  Counts include all of each candidate's dispatched, running and
  waiting-local-directory tasks, not only tasks on the response page. Archived
  and system agents remain eligible. Failed reads retain the neutral hint.
- Issue list, detail and table actor names reuse the workspace-scoped actor lookup,
  passing only distinct agent IDs already present in the authorized response.
  This avoids full profiles and unrelated agents. Archived user agents retain
  their names; missing, system and cross-workspace agents remain unnamed. Empty
  or member-only responses perform no agent-name lookup. Member-name handling
  and error responses are unchanged.
- Issue actors, timeline authors and issue run records share the same deduplicated
  workspace-scoped agent display lookup. Issue-run responses carry optional
  `agent_name` and `agent_avatar_url`, not claim-only agent configuration. Active
  and historical run cards, execution-log avatars and transcript headers use
  this metadata; transcript dialogs no longer fetch their own agent directory.
  Older responses still use the existing shared directory cache. Run and timeline
  enrichment remains best effort; required issue-name lookup errors retain their
  existing behavior. Member identity rules are unchanged.
- Shared web/desktop realtime handling merges task lifecycle and agent-directory
  refreshes in fixed one-second windows, waits for slow reads, and retains one
  trailing refresh. Progress events do not invalidate task projections.
- The shared invocation directory no longer polls online agents every 30 seconds.
  Initial reads, existing agent/runtime events and reconnects retain their query
  path. Returning to a page refreshes a directory older than five minutes.
  Only an unarchived `unstable` runtime projection schedules a recheck five
  minutes after its last successful directory read; a subsequent offline/online
  result stops the timer. New observers reuse that deadline and in-flight reads
  are not restarted. Failed reads keep normal query retries, not a tight timer.
  Hidden runtime heartbeat timestamps remain private: without a newer event,
  the displayed unstable-to-offline transition can lag by up to five minutes.
  The separate Owner catalog workload refresh is unchanged.

No migration or cross-request authorization cache is needed. The optional run
display fields are additive and tolerate missing or malformed values.
Backend changes also apply to existing clients; realtime request batching requires
the updated web or desktop client.

## Synthetic comparison

Measured on 2026-12-09 using PostgreSQL 17 on an Apple M1 Max. The checkout's
managed environment created and migrated an isolated local database. No production
or staging data was used.

`BenchmarkAgentScopedReads` creates 120 agents with 32 tasks each: one queued, one
running, and 30 completed. Each task carries a synthetic payload, and each agent
has instructions. A snapshot therefore contains 360 rows before candidate
filtering. Ten warmup reads precede each measurement; the table reports the median
of three runs of 100 reads, with the Go process limited to one CPU. No frontend
test suite ran concurrently with the recorded comparison.

| Read path | Candidate agents | Before | After | Rows returned to the backend, before → after |
| --- | ---: | ---: | ---: | ---: |
| Snapshot | 1 / 120 | 4.71 ms | 0.88 ms | 360 → 3 |
| Snapshot | 12 / 120 | 4.58 ms | 2.21 ms | 360 → 36 |
| Snapshot | 120 / 120 | 4.99 ms | 5.02 ms | 360 → 360 |
| Queue-hint reads | 1 / 120 | 5.23 ms | 0.30 ms | 480 → 1 |
| Queue-hint reads | 12 / 120 | 4.97 ms | 0.32 ms | 480 → 12 |
| Queue-hint reads | 120 / 120 | 5.76 ms | 0.42 ms | 480 → 120 |

Snapshot measurements share the generated decoder; the reference removes only
the two candidate predicates and applies candidate filtering after reading.
Queue-hint measurements compare the old two-read inputs (full profiles plus
workspace snapshot) with the new aggregate read. They do not measure complete
endpoint handling or client latency.

The all-agents snapshot result is within run-to-run noise: the before samples
ranged from 4.87 to 5.41 ms and the after samples from 4.90 to 5.44 ms. **No speedup
is established for that case.** The scoped snapshot path is retained for its
measured selective-candidate improvement; no separate all-agents fast path is
added. The queue-hint change reduces transferred rows and read time even when all
agents are candidates.

These are synthetic query/decoding measurements, not a production CPU reduction
claim. Visibility proportions, payload sizes, historical volume, request rate,
and installed client versions affect the production result.

### Issue actor names

`BenchmarkIssueActorNameReads` compares the released `ListAllAgents` plus name
map construction with the existing `GetAgentsByIDsInWorkspace` projection plus
name map construction. It creates 200 synthetic agents, each with 5,800 bytes of
instructions, in its own workspace. Both paths verify the requested names.
The environment, warmup, iteration count and CPU limit match the comparison
above; no other test suite ran during measurement. Values are medians of three
runs, measured on 2026-12-09.

| Requested agents | Before | After | Rows read, before → after | Go allocation per read, before → after |
| --- | ---: | ---: | ---: | ---: |
| 1 / 200 | 1.663 ms | 0.096 ms | 200 → 1 | 1,820,125 B → 751 B |
| 20 / 200 | 1.617 ms | 0.145 ms | 200 → 20 | 1,820,126 B → 11,183 B |
| 200 / 200 | 1.661 ms | 0.291 ms | 200 → 200 | 1,820,125 B → 112,973 B |

This changes the scope and width of a name read, not the number of HTTP
requests. The full-page case still benefits from avoiding profile decoding.
These timings exclude endpoint authorization, member names, issue SQL and HTTP
transfer; larger synthetic profiles amplify the difference. A new SQL
fingerprint alone is not evidence of fewer calls: production comparisons must
combine the old and replacement reads and separately track rows, elapsed time
and request volume. No cache or index migration is introduced by this change.

## Reproduce and acceptance

With this checkout's managed database available:

```sh
bash scripts/dev-env.sh exec -- bash -c 'cd server && ../scripts/go-test-with-agent-cli-guard.sh -- go test ./internal/handler -run "^$" -bench "^BenchmarkAgentScopedReads$" -benchtime=100x -count=3 -cpu=1'
bash scripts/dev-env.sh exec -- bash -c 'cd server && ../scripts/go-test-with-agent-cli-guard.sh -- go test ./internal/handler -run "^$" -bench "^BenchmarkIssueActorNameReads$" -benchtime=100x -count=3 -cpu=1'
```

Functional coverage lives beside the implementations:

- `agent_snapshot_visibility_test.go`: agent visibility, candidate/workspace
  isolation, empty arrays, task permission filtering, grant revocation and both
  workspace-owned scopes.
- `agent_test.go`: active rows, historical outcomes, cancellation exclusion,
  deterministic latest-outcome selection and working-agent projections.
- `task_queue_reason_db_test.go`: admission-count parity, complete capacity,
  archived/system agents, workspace isolation and neutral failed-read behavior.
- `issue_actor_names_test.go`: list/detail name parity, archived authors,
  workspace and actor-kind isolation, private-agent display without invocation
  or profile access, table page boundaries, missing actors, page-wide deduplication,
  and no agent read for empty/member-only results.
- `agent-directory-refresh.test.ts`: no idle online/offline polling, cold-load
  sharing, unstable expiry, multiple observers, recovery, slow/error reads,
  stale-page focus refresh and observer cleanup.
- `use-realtime-sync-ws-instance.test.tsx`: stream batching, initial in-flight
  reads, slow-read trailing refresh, final-state convergence, workspace switches
  and cleanup. The agent-directory regression sends 20 events over four seconds:
  the released dispatcher reads 20 times, and the updated dispatcher reads four.

Staging still needs a browser check of task start/progress/completion/failure,
reconnect and workspace navigation. Production acceptance compares request counts,
endpoint latency, query execution deltas, and 15-second CPU peak frequency and
duration under comparable activity, rather than treating a lower minute average
as proof of resolution.
