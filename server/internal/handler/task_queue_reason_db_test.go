package handler

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestAgentTaskCapacityMatchesClaimAdmission(t *testing.T) {
	ctx := context.Background()
	workspaceID := dbfx.Workspace(t, "Queue capacity", "queue-capacity-"+uuid.NewString())
	fx := testutil.New(testPool, workspaceID, testUserID)
	runtimeID := fx.Runtime(t, "Queue capacity runtime")
	for _, status := range []string{"dispatched", "running", "waiting_local_directory", "queued", "deferred", "completed", "failed", "cancelled"} {
		t.Run(status, func(t *testing.T) {
			agentID := fx.Agent(t, status, runtimeID)
			fx.Task(t, agentID, testutil.Cols{"status": status, "runtime_id": runtimeID})
			rows, err := testHandler.Queries.ListAgentTaskCapacity(ctx, db.ListAgentTaskCapacityParams{
				WorkspaceID: parseUUID(workspaceID), AgentIds: []pgtype.UUID{parseUUID(agentID)},
			})
			if err != nil {
				t.Fatal(err)
			}
			admitted, err := testHandler.Queries.CountRunningTasks(ctx, parseUUID(agentID))
			if err != nil {
				t.Fatal(err)
			}
			if len(rows) != 1 || rows[0].ActiveTaskCount != admitted {
				t.Fatalf("capacity rows=%+v, admission count=%d", rows, admitted)
			}
		})
	}

	foreign := dbfx.Agent(t, "Foreign capacity", testRuntimeID)
	rows, err := testHandler.Queries.ListAgentTaskCapacity(ctx, db.ListAgentTaskCapacityParams{
		WorkspaceID: parseUUID(workspaceID), AgentIds: []pgtype.UUID{parseUUID(foreign)},
	})
	if err != nil || len(rows) != 0 {
		t.Fatalf("foreign candidate: rows=%+v err=%v", rows, err)
	}
	rows, err = testHandler.Queries.ListAgentTaskCapacity(ctx, db.ListAgentTaskCapacityParams{WorkspaceID: parseUUID(workspaceID)})
	if err != nil || len(rows) != 0 {
		t.Fatalf("empty candidates: rows=%+v err=%v", rows, err)
	}
}

func TestHydrateTaskQueueReasonsUsesCompleteAgentCapacity(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name string
		cols testutil.Cols
	}{
		{name: "user"},
		{name: "system", cols: testutil.Cols{"kind": "system"}},
		{name: "archived", cols: testutil.Cols{"archived_at": testutil.Raw("now()")}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			agentID := dbfx.Agent(t, "Capacity hint "+tc.name, testRuntimeID, tc.cols)
			// 2026-12-09 coder(lq): Work outside the response still consumes slots;
			// counting only returned tasks would mislabel the queue as having room.
			dbfx.Task(t, agentID, testutil.Cols{"status": "waiting_local_directory", "runtime_id": testRuntimeID})
			tasks := []AgentTaskResponse{
				{AgentID: agentID, WorkspaceID: testWorkspaceID, Status: "queued"},
				{AgentID: agentID, WorkspaceID: testWorkspaceID, Status: "queued"},
				{AgentID: agentID, WorkspaceID: testWorkspaceID, Status: "running"},
				{AgentID: uuid.NewString(), WorkspaceID: testWorkspaceID, Status: "queued"},
			}
			testHandler.hydrateTaskQueueReasons(ctx, tasks)
			for i, want := range []string{"agent_capacity_full", "agent_capacity_full", "", "awaiting_claim"} {
				if tasks[i].QueueReason != want {
					t.Errorf("row %d: reason=%q, want %q", i, tasks[i].QueueReason, want)
				}
			}
			cancelled, cancel := context.WithCancel(ctx)
			cancel()
			testHandler.hydrateTaskQueueReasons(cancelled, tasks[:1])
			if tasks[0].QueueReason != "awaiting_claim" {
				t.Fatalf("failed read must be neutral, got %q", tasks[0].QueueReason)
			}
		})
	}
}

func TestHydrateTaskQueueReasonsWorkspaceScope(t *testing.T) {
	workspaceID := dbfx.Workspace(t, "Capacity scope", "capacity-scope-"+uuid.NewString())
	fx := testutil.New(testPool, workspaceID, testUserID)
	runtimeID := fx.Runtime(t, "Capacity scope runtime")
	agentID := fx.Agent(t, "Capacity scope agent", runtimeID)
	fx.Task(t, agentID, testutil.Cols{"status": "running", "runtime_id": runtimeID})
	unlimited := dbfx.Agent(t, "Unlimited capacity hint", testRuntimeID, testutil.Cols{"max_concurrent_tasks": 0})
	dbfx.Task(t, unlimited, testutil.Cols{"status": "running", "runtime_id": testRuntimeID})
	tasks := []AgentTaskResponse{
		{AgentID: agentID, WorkspaceID: workspaceID, Status: "queued"},
		{AgentID: agentID, WorkspaceID: testWorkspaceID, Status: "queued"},
		{AgentID: unlimited, WorkspaceID: testWorkspaceID, Status: "queued"},
	}
	testHandler.hydrateTaskQueueReasons(context.Background(), tasks)
	for i, want := range []string{"agent_capacity_full", "awaiting_claim", "awaiting_claim"} {
		if tasks[i].QueueReason != want {
			t.Errorf("row %d: reason=%q, want %q", i, tasks[i].QueueReason, want)
		}
	}
}
