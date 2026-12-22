package auth

import (
	"github.com/golang-jwt/jwt/v5"
	"net/http/httptest"
	"testing"
	"time"
)

func TestMissionV2BoundRoutes(t *testing.T) {
	const ws = "7db83b86-61ad-4e24-82bd-c9db7ea5bfaa"
	c := MissionReadClaimsWithScope("u", "user@example.test", ws, MissionV2Scope, time.Now())
	c["aud"] = MissionV2Audience
	raw := signSession(t, c)
	token, err := jwt.Parse(raw, func(*jwt.Token) (any, error) { return JWTSecret(), nil })
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseSessionToken(raw); err == nil {
		t.Fatal("V2 must not log into a browser")
	}
	claims := token.Claims.(jwt.MapClaims)
	for _, tc := range []struct {
		method, path string
		want         bool
	}{
		{"GET", "/api/issues/" + ws + "/attachments/" + ws, true},
		{"GET", "/api/v2/events", true}, {"POST", "/api/v2/events", false},
		{"GET", "/api/v2/events/other", false}, {"GET", "/api/v2/events?workspace_id=foreign", false},
		{"GET", "/api/inbox", true}, {"POST", "/api/inbox", false},
		{"GET", "/api/inbox/" + ws + "/read", false}, {"POST", "/api/inbox/" + ws + "/read", true},
		{"POST", "/api/inbox/" + ws + "/archive", false}, {"GET", "/api/inbox/unread-summary", false},
		{"POST", "/api/issues/" + ws + "/attachments/draft", true},
		{"GET", "/api/issues/" + ws + "/attachments/draft", false},
		{"POST", "/api/issues/" + ws + "/attachments/" + ws, false},
		{"GET", "/api/issues/" + ws + "/attachments/" + ws + "/download", false},
		{"GET", "/api/me", true}, {"GET", "/api/issues/" + ws + "/task-runs?active=true", true},
		{"POST", "/api/chat/sessions/" + ws + "/messages", true}, {"POST", "/api/issues/" + ws + "/comments", true},
		{"POST", "/api/issues", true}, {"POST", "/api/tokens", false}, {"GET", "/internal/agent/members", false},
		{"GET", "/api/issues?workspace_id=foreign", false}, {"POST", "/api/issues/" + ws + "/archive", false},
		{"DELETE", "/api/issues/" + ws, false}, {"GET", "/api/chat/sessions/" + ws + "/", false},
		{"GET", "/api/issues/" + ws + "/../tokens", false}, {"POST", "/api/auth/refresh", false},
	} {
		r := httptest.NewRequest(tc.method, tc.path, nil)
		r.Header.Set("X-Workspace-ID", ws)
		if ValidateMissionReadScope(r, token, claims, false) != tc.want || ValidateMissionReadScope(r, token, claims, true) {
			t.Errorf("unexpected route: %s %s", tc.method, tc.path)
		}
		r.Header.Set("X-Workspace-ID", "foreign")
		if ValidateMissionReadScope(r, token, claims, false) {
			t.Fatal("workspace mismatch")
		}
	}
	r := httptest.NewRequest("POST", "/api/issues", nil)
	r.Header.Set("X-Workspace-ID", ws)
	claims["aud"] = MissionReadAudience
	for _, scope := range []string{MissionTaskReadScope, MissionOwnerReadScope, MissionV2Scope} {
		claims["scope"] = scope
		if ValidateMissionReadScope(r, token, claims, false) {
			t.Fatal("read audience gained write permission")
		}
	}
}
