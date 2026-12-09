package handler

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type unscopedSnapshotReference struct{ db.DBTX }

func (r unscopedSnapshotReference) Query(ctx context.Context, query string, args ...any) (pgx.Rows, error) {
	// 2026-12-09 coder(lq): Reconstruct the released workspace-wide query while
	// sharing sqlc's projection and decoder so both measurements do equal work.
	const candidateFilter = " AND a.id = ANY($2::uuid[])"
	if strings.Count(query, candidateFilter) != 2 {
		return nil, fmt.Errorf("snapshot reference requires both candidate filters")
	}
	return r.DBTX.Query(ctx, strings.ReplaceAll(query, candidateFilter, ""), args[0])
}

func BenchmarkAgentScopedReads(b *testing.B) {
	ctx := context.Background()
	workspaceID := dbfx.Workspace(b, "Scoped read benchmark", "scoped-reads-"+uuid.NewString())
	fx := testutil.New(testPool, workspaceID, testUserID)
	runtimeID := fx.Runtime(b, "Scoped read benchmark runtime")
	ids := make([]pgtype.UUID, 0, 120)
	for i := range 120 {
		id := fx.Agent(b, fmt.Sprintf("Benchmark agent %d", i), runtimeID, testutil.Cols{
			"instructions": strings.Repeat("benchmark instructions ", 100),
		})
		ids = append(ids, parseUUID(id))
	}
	fx.Cleanup(b, "DELETE FROM agent_task_queue WHERE agent_id=ANY($1::uuid[])", ids)
	fx.Exec(b, `INSERT INTO agent_task_queue (agent_id, runtime_id, status, created_at, completed_at, context)
		SELECT a.id, a.runtime_id,
			CASE n WHEN 1 THEN 'queued' WHEN 2 THEN 'running' ELSE 'completed' END,
			now() - n * interval '1 minute',
			CASE WHEN n > 2 THEN now() - n * interval '1 minute' END,
			jsonb_build_object('benchmark_payload', repeat('synthetic task payload ', 100))
		FROM agent a CROSS JOIN generate_series(1, 32) n WHERE a.workspace_id=$1`, workspaceID)
	fx.Exec(b, "ANALYZE agent; ANALYZE agent_task_queue")
	reference := db.New(unscopedSnapshotReference{testPool})

	for _, size := range []int{1, 12, 120} {
		params := db.ListWorkspaceAgentTaskSnapshotParams{WorkspaceID: parseUUID(workspaceID), AgentIds: ids[:size]}
		selected := make(map[pgtype.UUID]bool, size)
		for _, id := range params.AgentIds {
			selected[id] = true
		}
		for _, kind := range []string{"snapshot", "capacity-reads"} {
			for _, version := range []string{"before", "after"} {
				b.Run(fmt.Sprintf("%s/%d-of-120/%s", kind, size, version), func(b *testing.B) {
					read := func() int {
						if kind == "capacity-reads" && version == "after" {
							rows, err := testHandler.Queries.ListAgentTaskCapacity(ctx, db.ListAgentTaskCapacityParams{
								WorkspaceID: params.WorkspaceID, AgentIds: params.AgentIds,
							})
							if err != nil {
								b.Fatal(err)
							}
							return len(rows)
						}
						q := testHandler.Queries
						rowsRead := 0
						if version == "before" {
							q = reference
							if kind == "capacity-reads" {
								agents, err := testHandler.Queries.ListAllAgentsAnyKind(ctx, params.WorkspaceID)
								if err != nil {
									b.Fatal(err)
								}
								rowsRead = len(agents)
							}
						}
						tasks, err := q.ListWorkspaceAgentTaskSnapshot(ctx, params)
						if err != nil {
							b.Fatal(err)
						}
						rowsRead += len(tasks)
						if kind == "snapshot" {
							visible := 0
							for _, task := range tasks {
								if selected[task.AgentID] {
									visible++
								}
							}
							if visible != size*3 {
								b.Fatalf("got %d visible tasks, want %d", visible, size*3)
							}
						}
						return rowsRead
					}
					for range 10 {
						read()
					}
					rowsRead := 0
					for b.Loop() {
						rowsRead = read()
					}
					b.ReportMetric(float64(rowsRead), "rows/read")
				})
			}
		}
	}
}
