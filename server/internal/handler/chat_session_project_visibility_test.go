package handler

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/testutil"
)

// 2026-12-23 coder(lq): The project-auth chat list now materializes accessible
// projects once and filters the agent allow-list before per-session message
// work. Compare the handlers' surviving session ids with the fixture's
// expected visibility.
func TestListChatSessionsWithProjectPermission_AgentFilterAndProjectSet(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	ws := dbfx.Workspace(t, "Chat project visibility", "chat-project-visibility")
	reader := dbfx.User(t, "Chat visibility reader", "chat-visibility-reader@example.test")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(t, ws, testUserID, "owner")
	fx.Member(t, ws, reader, "member")
	agentA := fx.Agent(t, "Chat visibility agent A", "", testutil.Cols{"owner_id": reader})
	agentB := fx.Agent(t, "Chat visibility agent B", "", testutil.Cols{"owner_id": reader})
	shared := fx.Project(t, "Shared chat project")
	hidden := fx.Project(t, "Hidden chat project")
	fx.Insert(t, "projectauth_access_grants", testutil.Cols{
		"workspace_id": ws, "project_id": shared,
		"subject_type": "user", "subject_id": reader, "role_key": "viewer",
	})

	now := testutil.Raw("now()")
	sharedSession := fx.ChatSession(t, agentA, testutil.Cols{
		"project_id": shared, "explicitly_created_at": now,
	})
	hiddenSession := fx.ChatSession(t, agentA, testutil.Cols{
		"project_id": hidden, "explicitly_created_at": now,
	})
	projectlessOwn := fx.ChatSession(t, agentA, testutil.Cols{
		"creator_id": reader, "explicitly_created_at": now,
	})
	otherAgentSession := fx.ChatSession(t, agentB, testutil.Cols{
		"project_id": shared, "explicitly_created_at": now,
	})

	allowed := []pgtype.UUID{parseUUID(agentA)}
	resp, err := testHandler.listChatSessionsWithProjectPermission(
		context.Background(), parseUUID(ws), parseUUID(reader),
		false, false, allowed,
	)
	if err != nil {
		t.Fatalf("listChatSessionsWithProjectPermission: %v", err)
	}
	got := make(map[string]bool, len(resp))
	for _, session := range resp {
		got[session.ID] = true
	}
	for _, tc := range []struct {
		name string
		id   string
		want bool
	}{
		{"project grant visible", sharedSession, true},
		{"hidden project not visible", hiddenSession, false},
		{"projectless creator visible", projectlessOwn, true},
		{"disallowed agent excluded before row work", otherAgentSession, false},
	} {
		if got[tc.id] != tc.want {
			t.Errorf("%s: visible=%v, want %v", tc.name, got[tc.id], tc.want)
		}
	}
}
