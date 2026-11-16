package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/multica-ai/multica/server/internal/handler"
	"github.com/multica-ai/multica/server/internal/testutil"
)

// TestAutopilotWebhookTokenIsNotBroadcastToTheWorkspace is the end-to-end proof
// for the redaction unit-tested in internal/handler: through the real router,
// the real event bus and a real WebSocket client, a member who is refused the
// webhook token by GetAutopilot must not receive it from the fanout either.
//
// Holding that token fires the autopilot through the public ingress route, so a
// leak here is a permission bypass that no write gate can see. The leak predates
// MUL-7108 and is closed with it, since it is the same bypass.
func TestAutopilotWebhookTokenIsNotBroadcastToTheWorkspace(t *testing.T) {
	fx := testutil.New(testPool, testWorkspaceID, testUserID)

	email := fmt.Sprintf("autopilot-broadcast-reader-%d@multica.test", time.Now().UnixNano())
	reader := fx.User(t, "Autopilot Broadcast Reader", email)
	fx.Member(t, testWorkspaceID, reader, "member")
	readerToken, err := generateTestJWT(reader, email, "Autopilot Broadcast Reader")
	if err != nil {
		t.Fatalf("reader jwt: %v", err)
	}

	var agentID string
	fx.QueryRow(t, `SELECT id FROM agent WHERE workspace_id = $1 LIMIT 1`, testWorkspaceID).Scan(&agentID)
	autopilotID := fx.Insert(t, "autopilot", testutil.Cols{
		"workspace_id": testWorkspaceID, "title": "webhook broadcast redaction",
		"assignee_id": agentID, "assignee_type": "agent", "execution_mode": "run_only",
		"status": "active", "created_by_type": "member", "created_by_id": testUserID,
	})
	triggerID := fx.Insert(t, "autopilot_trigger", testutil.Cols{
		"autopilot_id": autopilotID, "kind": "webhook", "enabled": true,
		"provider": "generic", "webhook_token": fmt.Sprintf("tok_%d", time.Now().UnixNano()),
		"created_by_type": "member", "created_by_id": testUserID,
	})

	// The premise: this member is refused the secret on the read path. The
	// private Autopilot read gate hides the row from a plain member entirely.
	req, err := http.NewRequest(http.MethodGet, testServer.URL+"/api/autopilots/"+autopilotID+"?workspace_id="+testWorkspaceID, nil)
	if err != nil {
		t.Fatalf("build detail request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+readerToken)
	detailResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("read detail: %v", err)
	}
	detailResp.Body.Close()
	if detailResp.StatusCode != http.StatusNotFound {
		t.Fatalf("detail status = %d, want 404 for a non-audience member", detailResp.StatusCode)
	}

	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/ws?workspace_id=" + testWorkspaceID
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("websocket dial: %v", err)
	}
	defer conn.Close()
	if err := conn.WriteJSON(map[string]any{"type": "auth", "payload": map[string]string{"token": readerToken}}); err != nil {
		t.Fatalf("websocket auth: %v", err)
	}
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, ack, err := conn.ReadMessage()
	if err != nil || !strings.Contains(string(ack), "auth_ack") {
		t.Fatalf("websocket auth_ack: %s %v", ack, err)
	}
	// Same registration barrier the other WebSocket integration test uses: the
	// Hub adds the client to the room on its own goroutine.
	time.Sleep(100 * time.Millisecond)

	rotateResp := authRequest(t, "POST", "/api/autopilots/"+autopilotID+"/triggers/"+triggerID+"/rotate-webhook-token?workspace_id="+testWorkspaceID, nil)
	if rotateResp.StatusCode != http.StatusOK {
		rotateResp.Body.Close()
		t.Fatalf("rotate status = %d, want 200", rotateResp.StatusCode)
	}
	var rotated handler.AutopilotTriggerResponse
	readJSON(t, rotateResp, &rotated)
	// The writer's own response must still carry the live token — otherwise the
	// assertion below would pass on an endpoint that stopped issuing one.
	if rotated.WebhookToken == nil || *rotated.WebhookToken == "" {
		t.Fatal("rotate returned no token to the authorized caller")
	}

	// The workspace fanout for this event family is an invalidation signal:
	// the private projection deliberately drops the payload (see
	// workspaceSafeProjectionEvents), so clients refetch through the
	// authenticated endpoint. What must never arrive is the secret.
	var frame struct {
		Type    string         `json:"type"`
		Payload map[string]any `json:"payload"`
	}
	var rawMessage []byte
	deadline := time.Now().Add(3 * time.Second)
	for {
		conn.SetReadDeadline(deadline)
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("no autopilot:updated event reached the workspace room: %v", err)
		}
		if err := json.Unmarshal(raw, &frame); err != nil {
			t.Fatalf("parse websocket frame: %v", err)
		}
		if frame.Type == "autopilot:updated" {
			rawMessage = raw
			break
		}
	}
	if len(frame.Payload) != 0 {
		t.Fatalf("autopilot:updated broadcast carried payload %v, want an empty invalidation signal", frame.Payload)
	}
	// Presence, not value: a failure message is not a place to print a live
	// credential.
	for _, secretKey := range []string{"webhook_token", "webhook_url", "webhook_path"} {
		if strings.Contains(string(rawMessage), secretKey) {
			t.Fatalf("a non-writer received %s over the workspace websocket", secretKey)
		}
	}
}
