package handler

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// 2026-12-10 coder(lq): Compare equivalent synthetic notification groups,
// including the historical comment anchors consumed by installed clients.
func BenchmarkInboxNotificationProjection(b *testing.B) {
	ws := dbfx.Workspace(b, "Inbox projection benchmark", "inbox-projection-benchmark")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Exec(b, `INSERT INTO issue(workspace_id,title,status,priority,creator_type,creator_id,number)
  SELECT $1,'Task '||n,'todo','none','member',$2,n FROM generate_series(1,32) n`, ws, testUserID)
	fx.Cleanup(b, "DELETE FROM issue WHERE workspace_id=$1", ws)
	fx.Exec(b, `INSERT INTO inbox_item(workspace_id,recipient_type,recipient_id,type,severity,issue_id,title,body,created_at,details)
  SELECT $1,'member',$2,'status_changed','info',i.id,'Activity',repeat('x',2000),
   now()-n*interval '1 second',CASE WHEN n=50 THEN '{"comment_id":"comment"}'::jsonb ELSE '{}'::jsonb END
  FROM issue i CROSS JOIN generate_series(1,100) n WHERE i.workspace_id=$1`, ws, testUserID)
	fx.Cleanup(b, "DELETE FROM inbox_item WHERE workspace_id=$1", ws)
	for _, grouped := range []bool{false, true} {
		name := "raw"
		want := 3200
		if grouped {
			name = "grouped"
			want = 64
		}
		b.Run(name, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				var n int
				if grouped {
					rows, err := testHandler.Queries.ListGroupedInboxItems(b.Context(), db.ListGroupedInboxItemsParams{WorkspaceID: parseUUID(ws), RecipientType: "member", RecipientID: parseUUID(testUserID)})
					if err != nil {
						b.Fatal(err)
					}
					n = len(rows)
				} else {
					rows, err := testHandler.Queries.ListInboxItems(b.Context(), db.ListInboxItemsParams{WorkspaceID: parseUUID(ws), RecipientType: "member", RecipientID: parseUUID(testUserID)})
					if err != nil {
						b.Fatal(err)
					}
					n = len(rows)
				}
				if n != want {
					b.Fatalf("rows=%d want %d", n, want)
				}
			}
			b.ReportMetric(float64(want), "rows/op")
		})
	}
}
