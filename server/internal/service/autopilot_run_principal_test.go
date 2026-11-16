package service

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/dispatch"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Automation dispatch principals. Upstream MUL-6951 (Elon review) made one
// automatic dispatch resolve ONE human for everything: admission (the trigger's
// created_by), the stamped originator, and every delegated run. This fork does
// not adopt that model. Its protected contract (PRIVATE_FEATURES "Task
// authorization") is:
//
//   - a MANUAL "run now" admits on the clicker's invocation permission;
//   - automation admits on the AUTOPILOT creator's invocation permission
//     (MUL-4525 §3), so a trigger creator's ownership of a private agent does
//     not silently widen who may fire the autopilot;
//   - a scheduled run carries NO authorizing human: the task's originator stays
//     NULL and the trigger's publisher is recorded as the audit-accountable
//     human, which execution-time authorization falls back to.
//
// These tests drive DispatchAutopilot so the admission gate actually runs (the
// older suite called dispatchRunOnly directly, which skips admission).

// principalSeq keeps generated names and emails unique across parallel subtests.
var principalSeq atomic.Int64

// principalFixture is the service-package equivalent of the handler suite's dbfx:
// every row these tests create goes through testutil.Fixture, which registers its
// own cleanup, so this file open-codes no INSERT / DELETE pairs.
//
// It deliberately does NOT reuse this package's seedAttributionFixture: that
// helper raw-inserts its user / workspace / member / runtime / agent with matching
// hand-written cleanups, which is the pattern CLAUDE.md prohibits for new tests,
// and it builds an agent and issue these tests do not use.
type principalFixture struct {
	*testutil.Fixture
	svc *AutopilotService
	q   *db.Queries
}

func newPrincipalFixture(t *testing.T) (principalFixture, string) {
	t.Helper()
	pool := newResolveOriginatorPool(t)
	q := db.New(pool)

	// Bootstrap: Fixture.User and Fixture.Workspace do not read the fixture's own
	// WorkspaceID / UserID, so an unbound fixture can create the base identity and
	// then adopt it. Cleanup runs in reverse creation order, so the member row goes
	// before the workspace and user it references.
	n := principalSeq.Add(1)
	fx := testutil.New(pool, "", "")
	ownerUserID := fx.User(t, "principal owner", fmt.Sprintf("principal-owner-%d@multica.test", n))
	workspaceID := fx.Workspace(t, "principal ws", fmt.Sprintf("principal-ws-%d", n))
	fx.Member(t, workspaceID, ownerUserID, "owner")
	fx.WorkspaceID = workspaceID
	fx.UserID = ownerUserID

	return principalFixture{
		Fixture: fx,
		q:       q,
		svc: &AutopilotService{
			Queries: q, TxStarter: pool, Bus: events.New(),
			TaskSvc: &TaskService{Queries: q, TxStarter: pool, Bus: events.New()},
		},
	}, ownerUserID
}

// member adds a fresh workspace member and returns their user id.
func (f principalFixture) member(t *testing.T, label string) string {
	t.Helper()
	n := principalSeq.Add(1)
	userID := f.User(t, label, fmt.Sprintf("%s-%d@multica.test", label, n))
	f.Member(t, f.WorkspaceID, userID, "member")
	return userID
}

// privateAgentOwnedBy builds a PRIVATE agent, so only its owner may invoke it and
// the gate's verdict names exactly which human was consulted. Fixture.Agent
// already defaults permission_mode/visibility to private; only the owner moves.
func (f principalFixture) privateAgentOwnedBy(t *testing.T, ownerID, label string) string {
	t.Helper()
	n := principalSeq.Add(1)
	runtimeID := f.Runtime(t, fmt.Sprintf("rt-%s-%d", label, n), testutil.Cols{"owner_id": ownerID})
	return f.Agent(t, fmt.Sprintf("agent-%s-%d", label, n), runtimeID, testutil.Cols{"owner_id": ownerID})
}

// autopilotWithTrigger wires a run_only autopilot created by apCreatorID over
// agentID, with one schedule trigger created by trigCreatorID. The two creators
// are independent — that separation is where the fork lived.
func (f principalFixture) autopilotWithTrigger(t *testing.T, agentID, apCreatorID, trigCreatorID string) (string, string) {
	t.Helper()
	n := principalSeq.Add(1)
	autopilotID := f.Insert(t, "autopilot", testutil.Cols{
		"workspace_id":    f.WorkspaceID,
		"title":           fmt.Sprintf("principal-ap-%d", n),
		"assignee_type":   "agent",
		"assignee_id":     agentID,
		"status":          "active",
		"execution_mode":  "run_only",
		"created_by_type": "member",
		"created_by_id":   apCreatorID,
	})
	triggerID := f.trigger(t, autopilotID, "member", trigCreatorID)
	return autopilotID, triggerID
}

// trigger inserts a schedule trigger. createdByType / createdByID are passed
// through untouched so a test can build the legacy (NULL) shape.
//
// published_by mirrors what CreateAutopilotTrigger writes: the member creating
// the trigger is also its first publisher (the create-site default). This fork's
// trigger_owner attribution resolves the audit-accountable human from
// published_by, so a fixture that published as an unrelated member would test a
// shape no creation path can produce.
func (f principalFixture) trigger(t *testing.T, autopilotID string, createdByType, createdByID any) string {
	t.Helper()
	n := principalSeq.Add(1)
	publishedByID := f.UserID
	if createdByType == "member" {
		if id, ok := createdByID.(string); ok {
			publishedByID = id
		}
	}
	return f.Insert(t, "autopilot_trigger", testutil.Cols{
		"autopilot_id":      autopilotID,
		"kind":              "schedule",
		"enabled":           true,
		"cron_expression":   fmt.Sprintf("%d * * * *", n%60),
		"published_by_type": "member",
		"published_by_id":   publishedByID,
		"created_by_type":   createdByType,
		"created_by_id":     createdByID,
	})
}

func (f principalFixture) dispatch(t *testing.T, autopilotID, triggerID string) *db.AutopilotRun {
	t.Helper()
	ap, err := f.q.GetAutopilot(context.Background(), util.MustParseUUID(autopilotID))
	if err != nil {
		t.Fatalf("load autopilot: %v", err)
	}
	run, err := f.svc.DispatchAutopilot(context.Background(), ap, util.MustParseUUID(triggerID), "schedule", nil)
	if err != nil {
		t.Fatalf("DispatchAutopilot: %v", err)
	}
	if run == nil {
		t.Fatal("dispatch returned no run")
	}
	return run
}

// Private fork contract (MUL-4525 §3, PRIVATE_FEATURES "Task authorization"):
// automation admission consults the AUTOPILOT creator's invocation permission,
// and a scheduled run carries no authorizing human — its originator stays NULL
// while the trigger's publisher is recorded as the audit-accountable human.
// Upstream MUL-6951 instead admits as the trigger's created_by and makes that
// human the originator; this fork deliberately does not adopt it (execution-time
// authorization falls back to the accountable human instead).
func TestAutopilotDispatch_AdmitsAsTheAutopilotCreatorNotTheTriggerCreator(t *testing.T) {
	fx, creatorA := newPrincipalFixture(t)
	triggerOwnerB := fx.member(t, "principal-b")

	// A owns both the private agent and the autopilot; B created and published
	// the trigger, but that does not move admission: A's invoke permission is
	// what the dispatch gate reads.
	agentID := fx.privateAgentOwnedBy(t, creatorA, "fork-a")
	autopilotID, triggerID := fx.autopilotWithTrigger(t, agentID, creatorA, triggerOwnerB)

	run := fx.dispatch(t, autopilotID, triggerID)
	if run.Status == "skipped" {
		t.Fatalf("dispatch was refused (%q), want admitted: the autopilot creator owns the private agent", run.FailureReason.String)
	}
	if n := fx.Count(t, `SELECT count(*) FROM agent_task_queue WHERE autopilot_run_id = $1`, run.ID); n != 1 {
		t.Fatalf("admitted dispatch enqueued %d tasks, want 1", n)
	}

	var originator, accountable pgtype.UUID
	var source pgtype.Text
	fx.QueryRow(t, `
		SELECT originator_user_id, accountable_user_id, originator_source
		FROM agent_task_queue WHERE autopilot_run_id = $1`, run.ID).Scan(&originator, &accountable, &source)

	if source.String != "trigger_owner" {
		t.Errorf("originator_source = %q, want trigger_owner", source.String)
	}
	if originator.Valid {
		t.Errorf("originator = %q, want NULL: a scheduled run authorizes as its accountable human, not as the trigger creator", util.UUIDToString(originator))
	}
	if got := util.UUIDToString(accountable); got != triggerOwnerB {
		t.Errorf("accountable = %q, want the trigger publisher %q", got, triggerOwnerB)
	}
}

// The mirror of the admission contract: B owns the trigger AND the private
// agent, but A created the autopilot, so A's invocation permission is what the
// gate reads — B's ownership of the agent does not stand in for it. The
// dispatch must be refused rather than run with rights neither human holds.
func TestAutopilotDispatch_TriggerCreatorOwningTheAgentDoesNotBypassTheAutopilotCreator(t *testing.T) {
	fx, creatorA := newPrincipalFixture(t)
	triggerOwnerB := fx.member(t, "principal-owner-b")

	agentID := fx.privateAgentOwnedBy(t, triggerOwnerB, "mirror-b")
	autopilotID, triggerID := fx.autopilotWithTrigger(t, agentID, creatorA, triggerOwnerB)

	run := fx.dispatch(t, autopilotID, triggerID)
	if run.Status != "skipped" {
		t.Fatalf("dispatch status = %q, want skipped: admission consults the autopilot creator, who cannot invoke B's private agent", run.Status)
	}
	if !run.FailureReason.Valid {
		t.Error("a refused dispatch must record why")
	}
	if got := run.ReasonCode.String; got != string(dispatch.ReasonInvocationNotAllowed) {
		t.Errorf("reason_code = %q, want %q", got, dispatch.ReasonInvocationNotAllowed)
	}
	if n := fx.Count(t, `SELECT count(*) FROM agent_task_queue WHERE autopilot_run_id = $1`, run.ID); n != 0 {
		t.Fatalf("refused dispatch still enqueued %d tasks", n)
	}
}

func TestResolveAutopilotTriggerPrincipal_FailsClosed(t *testing.T) {
	fx, creatorID := newPrincipalFixture(t)
	ctx := context.Background()

	agentID := fx.privateAgentOwnedBy(t, creatorID, "resolve")
	autopilotID, _ := fx.autopilotWithTrigger(t, agentID, creatorID, creatorID)
	apUUID := util.MustParseUUID(autopilotID)
	wsUUID := util.MustParseUUID(fx.WorkspaceID)

	t.Run("resolves the trigger creator", func(t *testing.T) {
		triggerID := util.MustParseUUID(fx.trigger(t, autopilotID, "member", creatorID))
		if got := ResolveAutopilotTriggerPrincipal(ctx, fx.q, triggerID, apUUID, wsUUID); util.UUIDToString(got) != creatorID {
			t.Fatalf("principal = %q, want %q", util.UUIDToString(got), creatorID)
		}
	})

	t.Run("legacy trigger with no creator resolves nobody", func(t *testing.T) {
		// published_by IS set here, so the pre-MUL-6951 resolver would have returned
		// a human. It must not be promoted to an authorization principal — that is
		// the rule_owner guess, and guessing is what fails closed now.
		triggerID := util.MustParseUUID(fx.trigger(t, autopilotID, nil, nil))
		if got := ResolveAutopilotTriggerPrincipal(ctx, fx.q, triggerID, apUUID, wsUUID); got.Valid {
			t.Fatalf("legacy trigger resolved %q; must fail closed", util.UUIDToString(got))
		}
	})

	t.Run("trigger belonging to another autopilot resolves nobody", func(t *testing.T) {
		otherAutopilotID, _ := fx.autopilotWithTrigger(t, agentID, creatorID, creatorID)
		triggerID := util.MustParseUUID(fx.trigger(t, autopilotID, "member", creatorID))
		got := ResolveAutopilotTriggerPrincipal(ctx, fx.q, triggerID, util.MustParseUUID(otherAutopilotID), wsUUID)
		if got.Valid {
			t.Fatalf("cross-autopilot trigger resolved %q; the binding check did not run", util.UUIDToString(got))
		}
	})

	t.Run("autopilot in another workspace resolves nobody", func(t *testing.T) {
		// The membership check alone cannot catch this: it only proves the resolved
		// human belongs to the workspace passed in. The SAME human is a member of
		// BOTH workspaces here, so membership passes on either side and only the
		// autopilot-to-workspace binding in the lookup can reject (Elon review).
		n := principalSeq.Add(1)
		otherWorkspaceID := fx.Workspace(t, "other ws", fmt.Sprintf("other-ws-%d", n))
		fx.Member(t, otherWorkspaceID, creatorID, "owner")

		triggerID := util.MustParseUUID(fx.trigger(t, autopilotID, "member", creatorID))
		if got := ResolveAutopilotTriggerPrincipal(ctx, fx.q, triggerID, apUUID, wsUUID); !got.Valid {
			t.Fatal("precondition: the trigger must resolve in its own workspace")
		}
		got := ResolveAutopilotTriggerPrincipal(ctx, fx.q, triggerID, apUUID, util.MustParseUUID(otherWorkspaceID))
		if got.Valid {
			t.Fatalf("a foreign workspace resolved %q; the autopilot is not bound to it", util.UUIDToString(got))
		}
	})

	t.Run("creator removed from the workspace resolves nobody", func(t *testing.T) {
		removed := fx.member(t, "principal-removed")
		triggerID := util.MustParseUUID(fx.trigger(t, autopilotID, "member", removed))
		if got := ResolveAutopilotTriggerPrincipal(ctx, fx.q, triggerID, apUUID, wsUUID); !got.Valid {
			t.Fatal("precondition: an in-workspace creator must resolve")
		}
		fx.Exec(t, `DELETE FROM member WHERE workspace_id = $1 AND user_id = $2`, fx.WorkspaceID, removed)
		if got := ResolveAutopilotTriggerPrincipal(ctx, fx.q, triggerID, apUUID, wsUUID); got.Valid {
			t.Fatalf("removed member still resolved %q; membership must be re-checked per dispatch", util.UUIDToString(got))
		}
	})
}
