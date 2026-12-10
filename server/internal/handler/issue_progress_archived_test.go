package handler

import (
	"net/http"
	"testing"

	"github.com/multica-ai/multica/server/internal/entitlement"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/projectauth"
)

func TestChildIssueProgressExcludesArchivedChildren(t *testing.T) {
	ws := dbfx.Workspace(t, "Archived progress", "archived-progress")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(t, ws, testUserID, "owner")
	parent := fx.Issue(t, "Parent")
	fx.Issue(t, "Active done", testutil.Cols{"parent_issue_id": parent, "status": "done"})
	fx.Issue(t, "Active open", testutil.Cols{"parent_issue_id": parent})
	fx.Issue(t, "Archived done", testutil.Cols{"parent_issue_id": parent, "status": "done", "archived_at": testutil.Raw("now()")})
	fx.Issue(t, "Archived open", testutil.Cols{"parent_issue_id": parent, "archived_at": testutil.Raw("now()")})
	for _, mode := range []string{"plain", "project_auth", "window"} {
		t.Run(mode, func(t *testing.T) {
			h := *testHandler
			h.ProjectAuth = nil
			if mode == "project_auth" {
				h.ProjectAuth = projectauth.New(newProjectAuthRepository(testPool), true)
			}
			if mode == "window" {
				h.Entitlements = issueWindowProvider(entitlement.ActionEnforce, 100)
			}
			req := newRequest(http.MethodGet, "/api/issues/child-progress", nil)
			req.Header.Set("X-Workspace-ID", ws)
			var body struct {
				Progress []struct {
					Parent       string `json:"parent_issue_id"`
					Total        int64  `json:"total"`
					Done         int64  `json:"done"`
					VisibleTotal int64  `json:"visible_total"`
					VisibleDone  int64  `json:"visible_done"`
					HiddenTotal  int64  `json:"hidden_total"`
				}
			}
			testutil.Call(t, h.ChildIssueProgress, req).Want(http.StatusOK).JSON(&body)
			if len(body.Progress) != 1 {
				t.Fatalf("want one parent, got %+v", body.Progress)
			}
			got := body.Progress[0]
			if got.Parent != parent || got.Total != 2 || got.Done != 1 || got.VisibleTotal != 2 || got.VisibleDone != 1 || got.HiddenTotal != 0 {
				t.Fatalf("progress must match active children only: %+v", got)
			}
		})
	}
}
