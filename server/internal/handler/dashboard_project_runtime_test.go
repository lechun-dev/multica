package handler

import (
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/projectauth"
)

func TestDashboardProjectRuntimePreservesMeteredCoverage(t *testing.T) {
	t.Setenv("PROJECT_OWNER_BYPASS_ENABLED", "false")
	ws := dbfx.Workspace(t, "Runtime coverage", "runtime-project-coverage")
	reader := dbfx.User(t, "Runtime reader", "runtime-coverage@example.test")
	fx := testutil.New(testPool, ws, reader)
	fx.Member(t, ws, reader, "member")
	runtime := fx.Runtime(t, "Runtime coverage")
	agent := fx.Agent(t, "Runtime coverage", runtime)
	project := fx.Project(t, "Visible project")
	hiddenProject := fx.Project(t, "Hidden project")
	fx.Insert(t, "projectauth_access_grants", testutil.Cols{
		"workspace_id": ws, "project_id": project,
		"subject_type": "user", "subject_id": reader, "role_key": "viewer",
	})
	issue := fx.Issue(t, "Visible task", testutil.Cols{"project_id": project})
	hidden := fx.Issue(t, "Hidden task", testutil.Cols{"project_id": hiddenProject})
	finished := testutil.Cols{
		"runtime_id":   runtime,
		"started_at":   testutil.Raw("now() - interval '2 minutes'"),
		"completed_at": testutil.Raw("now() - interval '1 minute'"),
	}
	metered := fx.Task(t, agent, finished, testutil.Cols{"issue_id": issue, "status": "completed"})
	fx.Task(t, agent, finished, testutil.Cols{"issue_id": issue, "status": "failed"})
	fx.Task(t, agent, finished, testutil.Cols{"issue_id": issue, "status": "cancelled"})
	fx.Task(t, agent, finished, testutil.Cols{"issue_id": hidden, "status": "completed"})
	// 2026-12-14 coder(lq): A zero-token usage row is still metered, and
	// multiple usage rows must count one task rather than multiply its runtime.
	for _, model := range []string{"runtime-coverage-a", "runtime-coverage-b"} {
		fx.Insert(t, "task_usage", testutil.Cols{
			"task_id": metered, "provider": "test", "model": model,
			"input_tokens": 0, "output_tokens": 0,
		})
	}
	want, err := testHandler.Queries.ListDashboardAgentRunTime(t.Context(), db.ListDashboardAgentRunTimeParams{
		WorkspaceID: parseUUID(ws), ProjectID: parseUUID(project),
		Since: pgtype.Timestamptz{Time: time.Now().Add(-24 * time.Hour), Valid: true},
	})
	if err != nil || len(want) != 1 {
		t.Fatalf("project-scoped baseline: rows=%+v err=%v", want, err)
	}
	h := *testHandler
	h.ProjectAuth = projectauth.New(newProjectAuthRepository(testPool), true)
	for _, projectParam := range []string{"", "&project_id=" + project} {
		req := newRequestAs(reader, http.MethodGet, "/api/dashboard/agent-runtime?days=7"+projectParam, nil)
		req.Header.Set("X-Workspace-ID", ws)
		var rows []DashboardAgentRunTimeResponse
		testutil.Call(t, h.GetDashboardAgentRunTime, req).Want(http.StatusOK).JSON(&rows)
		if len(rows) != 1 {
			t.Fatalf("project=%q rows=%+v, want one visible agent", projectParam, rows)
		}
		got := rows[0]
		if got.AgentID != agent || got.TotalSeconds != want[0].TotalSeconds || got.TaskCount != 3 ||
			got.MeteredTaskCount != 1 || got.FailedCount != 1 || got.CancelledCount != 1 {
			t.Fatalf("project=%q runtime=%+v, want 180 seconds, 3 tasks, 1 metered/failed/cancelled", projectParam, got)
		}
	}
}
