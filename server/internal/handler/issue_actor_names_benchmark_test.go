package handler

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func BenchmarkIssueActorNameReads(b *testing.B) {
	ctx := context.Background()
	workspaceID := dbfx.Workspace(b, "Actor lookup benchmark", "actor-lookup-"+uuid.NewString())
	fx := testutil.New(testPool, workspaceID, testUserID)
	runtimeID := fx.Runtime(b, "Actor lookup benchmark runtime")
	ids := make([]pgtype.UUID, 0, 200)
	wantNames := make(map[pgtype.UUID]string, 200)
	for i := range 200 {
		name := fmt.Sprintf("Lookup benchmark agent %d", i)
		id := parseUUID(fx.Agent(b, name, runtimeID, testutil.Cols{
			"instructions": strings.Repeat("synthetic agent instructions ", 200),
		}))
		ids = append(ids, id)
		wantNames[id] = name
	}
	fx.Exec(b, "ANALYZE agent")

	for _, size := range []int{1, 20, 200} {
		params := db.GetAgentsByIDsInWorkspaceParams{WorkspaceID: parseUUID(workspaceID), Ids: ids[:size]}
		for _, version := range []string{"before", "after"} {
			b.Run(fmt.Sprintf("%d-of-200/%s", size, version), func(b *testing.B) {
				read := func() int {
					names := make(map[pgtype.UUID]string)
					if version == "before" {
						rows, err := testHandler.Queries.ListAllAgents(ctx, params.WorkspaceID)
						if err != nil {
							b.Fatal(err)
						}
						for _, row := range rows {
							names[row.ID] = row.Name
						}
					} else {
						rows, err := testHandler.Queries.GetAgentsByIDsInWorkspace(ctx, params)
						if err != nil {
							b.Fatal(err)
						}
						for _, row := range rows {
							names[row.ID] = row.Name
						}
					}
					for _, id := range params.Ids {
						if names[id] != wantNames[id] {
							b.Fatalf("actor name = %q, want %q", names[id], wantNames[id])
						}
					}
					return len(names)
				}
				for range 10 {
					read()
				}
				b.ReportAllocs()
				rowsRead := 0
				for b.Loop() {
					rowsRead = read()
				}
				b.ReportMetric(float64(rowsRead), "rows/read")
			})
		}
	}
}
