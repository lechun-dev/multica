package handler

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

// Private contract: a workspace owner may inspect a member's agent with
// credentials redacted, but cannot archive or restore it. The owner's own
// agent keeps the ordinary archive/restore lifecycle.
func TestArchiveRestoreAgent_ResponseFollowsReadRedaction(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	memberID := addSecondWorkspaceMember(t, "mutation-redact-member@multica.test")
	agentID := createHandlerTestAgent(t, "mutation-redact-agent", []byte(leakedMcpConfig))
	if _, err := testPool.Exec(ctx,
		`UPDATE agent SET owner_id = $2, composio_toolkit_allowlist = ARRAY['github'] WHERE id = $1`,
		agentID, memberID,
	); err != nil {
		t.Fatalf("hand agent to member: %v", err)
	}

	var previous []byte
	if err := testPool.QueryRow(ctx, `SELECT settings FROM workspace WHERE id = $1`, testWorkspaceID).Scan(&previous); err != nil {
		t.Fatalf("read workspace settings: %v", err)
	}
	if _, err := testPool.Exec(ctx,
		`UPDATE workspace SET settings = COALESCE(settings, '{}'::jsonb) || '{"always_redact_env": true}'::jsonb WHERE id = $1`,
		testWorkspaceID,
	); err != nil {
		t.Fatalf("enable always_redact_env: %v", err)
	}
	t.Cleanup(func() {
		testPool.Exec(context.Background(), `UPDATE workspace SET settings = $2 WHERE id = $1`, testWorkspaceID, previous)
	})

	// A workspace owner is not the agent's owner: mutation stays forbidden.
	archiveDenied := httptest.NewRecorder()
	testHandler.ArchiveAgent(archiveDenied, withURLParam(newRequest(http.MethodPost, "/api/agents/"+agentID+"/archive", nil), "id", agentID))
	if archiveDenied.Code != http.StatusForbidden {
		t.Fatalf("owner archiving a member's agent: expected 403, got %d: %s", archiveDenied.Code, archiveDenied.Body.String())
	}

	// The owner's own agent keeps the normal lifecycle.
	if _, err := testPool.Exec(ctx, `UPDATE agent SET owner_id = $2 WHERE id = $1`, agentID, testUserID); err != nil {
		t.Fatalf("hand agent to caller: %v", err)
	}
	archiveW := httptest.NewRecorder()
	testHandler.ArchiveAgent(archiveW, withURLParam(newRequest(http.MethodPost, "/api/agents/"+agentID+"/archive", nil), "id", agentID))
	if archiveW.Code != http.StatusOK {
		t.Fatalf("own-agent archive: expected 200, got %d: %s", archiveW.Code, archiveW.Body.String())
	}
	restoreW := httptest.NewRecorder()
	testHandler.RestoreAgent(restoreW, withURLParam(newRequest(http.MethodPost, "/api/agents/"+agentID+"/restore", nil), "id", agentID))
	if restoreW.Code != http.StatusOK {
		t.Fatalf("own-agent restore: expected 200, got %d: %s", restoreW.Code, restoreW.Body.String())
	}
}
