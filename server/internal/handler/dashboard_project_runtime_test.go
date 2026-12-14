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
	since := pgtype.Timestamptz{Time: time.Now().Add(-24 * time.Hour), Valid: true}
	want, err := testHandler.Queries.ListDashboardAgentRunTime(t.Context(), db.ListDashboardAgentRunTimeParams{
		WorkspaceID: parseUUID(ws), ProjectID: parseUUID(project),
		Since: since,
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

	for report, endpoint := range map[string]func(*Handler, http.ResponseWriter, *http.Request){
		"agent-runtime":     (*Handler).GetDashboardAgentRunTime,
		"runtime/daily":     (*Handler).GetDashboardRunTimeDaily,
		"failures/daily":    (*Handler).GetDashboardFailuresDaily,
		"failures/by-agent": (*Handler).GetDashboardFailuresByAgent,
	} {
		t.Run(report, func(t *testing.T) {
			h := h
			starter := &issueReadTestStarter{inner: testPool}
			h.TxStarter = starter
			req := newRequestAs(reader, http.MethodGet, "/api/dashboard/"+report+"?days=7", nil)
			req.Header.Set("X-Workspace-ID", ws)
			var result []map[string]any
			testutil.Call(t, func(w http.ResponseWriter, r *http.Request) { endpoint(&h, w, r) }, req).Want(http.StatusOK).JSON(&result)
			if len(result) == 0 || starter.tx == nil || starter.tx.commits != 1 || len(starter.tx.jitValues) != 1 || starter.tx.jitValues[0] != "off" {
				t.Fatalf("expected a populated dashboard with one committed JIT-free read: rows=%d tx=%+v", len(result), starter.tx)
			}
		})
	}
	for _, failure := range []string{"setup", "query", "scan", "commit"} {
		t.Run(failure, func(t *testing.T) {
			h := h
			starter := &issueReadTestStarter{inner: testPool, fail: failure}
			h.TxStarter = starter
			rows, err := h.listDashboardAgentRunTimeWithProjectPermission(t.Context(), parseUUID(ws), reader, since)
			if err == nil || rows != nil || starter.tx == nil || starter.tx.rollbacks != 1 {
				t.Fatalf("failed dashboard must roll back without partial results: rows=%v err=%v", rows, err)
			}
		})
	}
}
