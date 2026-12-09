package handler

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/projectauth"
)

func TestAgentTaskSnapshotPreservesVisibility(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	workspaceID := dbfx.Workspace(t, "Snapshot visibility", "snapshot-visibility-"+uuid.NewString())
	memberID := dbfx.Member(t, workspaceID, testUserID, "member")
	otherUserID := dbfx.User(t, "Snapshot peer", "snapshot-"+uuid.NewString()+"@multica.test")
	dbfx.Member(t, workspaceID, otherUserID, "member")
	fx := testutil.New(testPool, workspaceID, testUserID)
	runtimeID := fx.Runtime(t, "Snapshot visibility runtime")

	cases := []struct {
		name       string
		ownerID    string
		targetType string
		targetID   string
		overrides  testutil.Cols
		visible    bool
	}{
		{name: "own private", ownerID: testUserID, visible: true},
		{name: "other private", ownerID: otherUserID},
		{name: "workspace shared", ownerID: otherUserID, targetType: "workspace", targetID: workspaceID, visible: true},
		{name: "member shared", ownerID: otherUserID, targetType: "member", targetID: testUserID, visible: true},
		{name: "different member", ownerID: otherUserID, targetType: "member", targetID: otherUserID},
		{name: "team target", ownerID: otherUserID, targetType: "team", targetID: uuid.NewString()},
		{name: "archived own", ownerID: testUserID, overrides: testutil.Cols{"archived_at": testutil.Raw("now()")}, visible: true},
		{name: "system carrier", ownerID: testUserID, overrides: testutil.Cols{"kind": "system"}},
		{name: "different workspace", ownerID: testUserID, overrides: testutil.Cols{"workspace_id": testWorkspaceID, "runtime_id": testRuntimeID}},
	}
	wanted := make(map[string]bool, len(cases))
	for _, tc := range cases {
		cols := testutil.Cols{"owner_id": tc.ownerID}
		if tc.targetType != "" {
			cols["permission_mode"] = "public_to"
		}
		for key, value := range tc.overrides {
			cols[key] = value
		}
		agentID := fx.Agent(t, tc.name, runtimeID, cols)
		if tc.targetType != "" {
			fx.Insert(t, "agent_invocation_target", testutil.Cols{
				"agent_id": agentID, "target_type": tc.targetType, "target_id": tc.targetID,
			})
		}
		taskRuntimeID := runtimeID
		if tc.name == "different workspace" {
			taskRuntimeID = testRuntimeID
		}
		fx.Task(t, agentID, testutil.Cols{"runtime_id": taskRuntimeID})
		wanted[agentID] = tc.visible
	}

	for _, role := range []string{"member", "admin", "owner"} {
		t.Run(role, func(t *testing.T) {
			dbfx.Exec(t, "UPDATE member SET role=$1 WHERE id=$2", role, memberID)
			req := testutil.WithHeaders(newRequest(http.MethodGet, "/api/agent-task-snapshot", nil), "X-Workspace-ID", workspaceID)
			var tasks []AgentTaskResponse
			testutil.Call(t, testHandler.ListWorkspaceAgentTaskSnapshot, req).Want(http.StatusOK).JSON(&tasks)
			seen := make(map[string]bool)
			for _, task := range tasks {
				seen[task.AgentID] = true
			}
			for agentID, want := range wanted {
				if seen[agentID] != want {
					t.Errorf("agent %s visible=%v, want %v", agentID, seen[agentID], want)
				}
			}
		})
	}
}

func TestAgentTaskSnapshotCandidateScope(t *testing.T) {
	ctx := context.Background()
	workspaceID := dbfx.Workspace(t, "Snapshot candidates", "snapshot-candidates-"+uuid.NewString())
	fx := testutil.New(testPool, workspaceID, testUserID)
	runtimeID := fx.Runtime(t, "Snapshot candidates runtime")
	selected := fx.Agent(t, "Selected", runtimeID)
	unselected := fx.Agent(t, "Unselected", runtimeID)
	foreign := dbfx.Agent(t, "Other workspace", testRuntimeID)
	wanted := make(map[string]bool)
	for _, agentID := range []string{selected, unselected, foreign} {
		taskRuntimeID := runtimeID
		if agentID == foreign {
			taskRuntimeID = testRuntimeID
		}
		for _, status := range []string{"queued", "dispatched", "running", "waiting_local_directory", "completed", "cancelled"} {
			id := fx.Task(t, agentID, testutil.Cols{"runtime_id": taskRuntimeID, "status": status})
			if agentID == selected && status != "cancelled" {
				wanted[id] = true
			}
		}
		id := fx.Task(t, agentID, testutil.Cols{"status": "deferred", "runtime_id": taskRuntimeID, "context": testutil.Raw(`'{"wakeup_id":"10000000-0000-4000-8000-000000000001"}'::jsonb`)})
		fx.Task(t, agentID, testutil.Cols{"status": "deferred", "runtime_id": taskRuntimeID})
		if agentID == selected {
			wanted[id] = true
		}
	}

	for _, tc := range []struct {
		name string
		ids  []pgtype.UUID
		want map[string]bool
	}{
		{name: "selected and foreign candidates", ids: []pgtype.UUID{parseUUID(selected), parseUUID(foreign)}, want: wanted},
		{name: "empty candidates", ids: []pgtype.UUID{}},
		{name: "nil candidates"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rows, err := testHandler.Queries.ListWorkspaceAgentTaskSnapshot(ctx, db.ListWorkspaceAgentTaskSnapshotParams{
				WorkspaceID: parseUUID(workspaceID), AgentIds: tc.ids,
			})
			if err != nil {
				t.Fatal(err)
			}
			if len(rows) != len(tc.want) {
				t.Fatalf("got %d task rows, want %d", len(rows), len(tc.want))
			}
			for _, row := range rows {
				if !tc.want[uuidToString(row.ID)] {
					t.Errorf("unexpected task %s from agent %s", uuidToString(row.ID), uuidToString(row.AgentID))
				}
			}
		})
	}
}

func TestAgentTaskSnapshotNoVisibleAgentsReturnsArray(t *testing.T) {
	workspaceID := dbfx.Workspace(t, "Empty snapshot", "empty-snapshot-"+uuid.NewString())
	dbfx.Member(t, workspaceID, testUserID, "member")
	req := testutil.WithHeaders(newRequest(http.MethodGet, "/api/agent-task-snapshot", nil), "X-Workspace-ID", workspaceID)
	var tasks []AgentTaskResponse
	testutil.Call(t, testHandler.ListWorkspaceAgentTaskSnapshot, req).Want(http.StatusOK).JSON(&tasks)
	if tasks == nil || len(tasks) != 0 {
		t.Fatalf("want empty JSON array, got %#v", tasks)
	}
}

func TestAgentTaskSnapshotRechecksIssuePermissions(t *testing.T) {
	enableProjectAuthForTest(t)
	t.Setenv("PROJECT_OWNER_BYPASS_ENABLED", "false")
	workspaceID := dbfx.Workspace(t, "Snapshot issue access", "snapshot-access-"+uuid.NewString())
	dbfx.Member(t, workspaceID, testUserID, "member")
	creatorID := dbfx.User(t, "Snapshot creator", "snapshot-creator-"+uuid.NewString()+"@multica.test")
	dbfx.Member(t, workspaceID, creatorID, "member")
	fx := testutil.New(testPool, workspaceID, testUserID)
	runtimeID := fx.Runtime(t, "Snapshot issue runtime")
	agentID := fx.Agent(t, "Visible agent", runtimeID)
	grantedIssue := fx.Issue(t, "Granted issue", testutil.Cols{"creator_id": creatorID})
	hiddenIssue := fx.Issue(t, "Hidden issue", testutil.Cols{"creator_id": creatorID})
	if err := upsertProjectlessIssueAccessGrant(context.Background(), testPool, grantedIssue, testUserID, projectauth.TaskViewer); err != nil {
		t.Fatal(err)
	}
	fx.Cleanup(t, "DELETE FROM projectauth_issue_access_grants WHERE issue_id=$1", grantedIssue)
	grantedTask := fx.Task(t, agentID, testutil.Cols{"issue_id": grantedIssue, "runtime_id": runtimeID})
	hiddenTask := fx.Task(t, agentID, testutil.Cols{"issue_id": hiddenIssue, "runtime_id": runtimeID})
	for _, includeOwned := range []string{"true", "false"} {
		req := testutil.WithHeaders(newRequest(http.MethodGet, "/api/agent-task-snapshot?include_workspace_owned="+includeOwned, nil), "X-Workspace-ID", workspaceID)
		var tasks []AgentTaskResponse
		testutil.Call(t, testHandler.ListWorkspaceAgentTaskSnapshot, req).Want(http.StatusOK).JSON(&tasks)
		seen := make(map[string]bool)
		for _, task := range tasks {
			seen[task.ID] = true
		}
		if !seen[grantedTask] || seen[hiddenTask] {
			t.Errorf("scope=%s granted visible=%v hidden visible=%v", includeOwned, seen[grantedTask], seen[hiddenTask])
		}
	}
	fx.Exec(t, "DELETE FROM projectauth_issue_access_grants WHERE issue_id=$1 AND subject_id=$2", grantedIssue, testUserID)
	req := testutil.WithHeaders(newRequest(http.MethodGet, "/api/agent-task-snapshot", nil), "X-Workspace-ID", workspaceID)
	var tasks []AgentTaskResponse
	testutil.Call(t, testHandler.ListWorkspaceAgentTaskSnapshot, req).Want(http.StatusOK).JSON(&tasks)
	if len(tasks) != 0 {
		t.Fatalf("revoked grant still exposes tasks: %+v", tasks)
	}
}
