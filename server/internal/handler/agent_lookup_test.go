package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

// 2026-12-23 coder(lq): The CLI lookup endpoint must apply the same visibility
// filter as ListAgents while returning only id/name.
func TestListAgentLookup_MatchesListVisibility(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	agentID, ownerID, memberID := privateAgentTestFixture(t)

	cases := []struct {
		name   string
		userID string
		want   bool
	}{
		{"agent owner", ownerID, true},
		{"plain member", memberID, false},
		{"workspace owner without ownership", testUserID, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			testHandler.ListAgentLookup(w, newRequestAs(tc.userID, http.MethodGet, "/api/agents/lookup", nil))
			if w.Code != http.StatusOK {
				t.Fatalf("status = %d: %s", w.Code, w.Body.String())
			}
			if got := listContainsAgent(t, w.Body.Bytes(), agentID); got != tc.want {
				t.Fatalf("private agent visible=%v, want %v", got, tc.want)
			}
		})
	}

	w := httptest.NewRecorder()
	testHandler.ListAgentLookup(w, newRequestAs(ownerID, http.MethodGet, "/api/agents/lookup", nil))
	var rows []map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil {
		t.Fatalf("decode lookup: %v", err)
	}
	for _, row := range rows {
		if len(row) != 2 {
			t.Fatalf("lookup must serialize only id/name, got keys %v", row)
		}
	}
}
