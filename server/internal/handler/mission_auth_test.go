package handler

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestMissionIdentityExchangeUsesExistingBindings(t *testing.T) {
	var exists bool
	dbfx.QueryRow(t, "SELECT to_regclass('dingtalk_notify_identities') IS NOT NULL").Scan(&exists)
	if !exists {
		t.Skip("optional DingTalk identity extension not installed in test database")
	}
	bind := func(t *testing.T, user string, active bool) string {
		t.Helper()
		ding := fmt.Sprintf("mission-test-%s-%d", user, time.Now().UnixNano())
		dbfx.InsertNoID(t, "dingtalk_notify_identities", testutil.Cols{
			"ding_user_id": ding, "multica_user_id": user, "active": active,
			"login_only": true, "updated_at": time.Now(),
		}, "ding_user_id = $1", ding)
		return ding
	}
	member := createPlainMember(t, "mission-exchange-member")
	outsider := dbfx.User(t, "Mission outsider", fmt.Sprintf("mission-outsider-%d@example.test", time.Now().UnixNano()))
	active := bind(t, member, true)
	for _, tc := range []struct {
		name, ding string
		status     int
		scope      string
	}{
		{"active workspace member", active, http.StatusOK, auth.MissionTaskReadScope},
		{"workspace owner", bind(t, testUserID, true), http.StatusOK, auth.MissionOwnerReadScope},
		{"inactive mapping", bind(t, member, false), http.StatusForbidden, ""},
		{"nonmember", bind(t, outsider, true), http.StatusForbidden, ""},
		{"unbound", "mission-test-not-bound", http.StatusForbidden, ""},
		{"invalid mapping", bind(t, "not-a-uuid", true), http.StatusConflict, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := testutil.JSONRequest(http.MethodPost, "/internal/auth/dingtalk/exchange", map[string]string{
				"ding_user_id": tc.ding, "workspace_id": testWorkspaceID, "purpose": "agent_task_read",
			})
			response := testutil.Call(t, testHandler.ExchangeDingTalkReadToken, req).Want(tc.status)
			if tc.status != http.StatusOK {
				return
			}
			out := response.Map()
			if out["expires_in"] != float64(300) || out["workspace_id"] != testWorkspaceID || response.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("exchange contract = %v", out)
			}
			parsed, err := jwt.Parse(out["access_token"].(string), func(token *jwt.Token) (any, error) { return auth.JWTSecret(), nil }, jwt.WithValidMethods([]string{"HS256"}))
			if err != nil {
				t.Fatal(err)
			}
			claims := parsed.Claims.(jwt.MapClaims)
			if claims["source"] != auth.MissionReadSource || claims["workspace_id"] != testWorkspaceID || claims["sid"] != nil {
				t.Fatalf("unscoped or browser-session claims: %v", claims)
			}
			if claims["scope"] != tc.scope || out["scope"] != tc.scope {
				t.Fatalf("wrong exchange scope: %v", out)
			}
			if tc.ding == active && (claims["sub"] != member || out["role"] != "member") {
				t.Fatalf("wrong bound identity/role: %v", out)
			}
		})
	}
	for _, body := range []string{
		`{"ding_user_id":"test","workspace_id":"invalid"}`,
		`{"ding_user_id":"test","workspace_id":"` + testWorkspaceID + `","user_id":"forged"}`,
		`{"ding_user_id":"test","workspace_id":"` + testWorkspaceID + `"} {}`,
		`{"ding_user_id":"test","workspace_id":"` + testWorkspaceID + `","purpose":"agent_admin"}`,
	} {
		testutil.Call(t, testHandler.ExchangeDingTalkReadToken, testutil.JSONRequest(http.MethodPost, "/internal/auth/dingtalk/exchange", body)).Want(http.StatusBadRequest)
	}
}

func TestMissionV2Exchange(t *testing.T) {
	member := createPlainMember(t, "v2-email@example.test")
	var email string
	dbfx.QueryRow(t, `SELECT email FROM "user" WHERE id=$1`, member).Scan(&email)
	other := fmt.Sprintf("v2-outsider-%d@example.test", time.Now().UnixNano())
	dbfx.User(t, "outsider", other)
	call := func(body map[string]string, status int) map[string]any {
		req := testutil.JSONRequest("POST", "/internal/auth/v2/exchange", body)
		return testutil.Call(t, testHandler.MissionV2Exchange(testWorkspaceID), req).Want(status).Map()
	}
	out := call(map[string]string{"workspace_id": testWorkspaceID, "email": " " + strings.ToUpper(email) + " "}, 200)
	if out["user_id"] != member || out["scope"] != auth.MissionV2Scope || out["expires_in"] != float64(300) {
		t.Fatal("wrong identity or lifetime")
	}
	call(map[string]string{"workspace_id": testWorkspaceID, "email": other}, 403)
	call(map[string]string{"workspace_id": testWorkspaceID, "email": "missing@example.test"}, 403)
	call(map[string]string{"workspace_id": testWorkspaceID, "email": email, "user_id": member}, 400)
	call(map[string]string{"workspace_id": "foreign", "email": email}, 400)
	dbfx.Exec(t, `UPDATE "user" SET account_disabled_at=NOW() WHERE id=$1`, member)
	call(map[string]string{"workspace_id": testWorkspaceID, "email": email}, 403)
	dbfx.Exec(t, `UPDATE "user" SET account_disabled_at=NULL WHERE id=$1`, member)
	dbfx.User(t, "ambiguous", " "+strings.ToUpper(email)+" ")
	call(map[string]string{"workspace_id": testWorkspaceID, "email": email}, 403)
}

func TestMissionV2ExchangeWorkspaceIntersection(t *testing.T) {
	member := createPlainMember(t, "v2-spaces@example.test")
	var email string
	dbfx.QueryRow(t, `SELECT email FROM "user" WHERE id=$1`, member).Scan(&email)
	second := dbfx.Workspace(t, "Second", fmt.Sprintf("second-%d", time.Now().UnixNano()))
	outside := dbfx.Workspace(t, "Outside", fmt.Sprintf("outside-%d", time.Now().UnixNano()))
	h := testHandler.MissionV2Exchange(testWorkspaceID + ", " + second)
	discover := func(want int) {
		req := testutil.JSONRequest("POST", "/internal/auth/v2/exchange", map[string]string{"email": email, "purpose": "workspaces"})
		out := testutil.Call(t, h, req).Want(200).Map()
		rows := out["workspaces"].([]any)
		if len(out) != 1 || len(rows) != want {
			t.Fatal("unexpected workspace count or exposed grant")
		}
		for _, row := range rows {
			item := row.(map[string]any)
			if len(item) != 2 || item["id"] == outside || item["name"] == nil {
				t.Fatal("unexpected workspace listing")
			}
		}
	}
	dbfx.Member(t, outside, member, "member")
	discover(1)
	dbfx.Member(t, second, member, "member")
	discover(2)
	call := func(id string, status int) {
		req := testutil.JSONRequest("POST", "/internal/auth/v2/exchange", map[string]string{"email": email, "workspace_id": id})
		testutil.Call(t, h, req).Want(status)
	}
	call(outside, 400)
	call(second, 200)
	dbfx.Exec(t, `DELETE FROM member WHERE user_id=$1 AND workspace_id=$2`, member, second)
	discover(1)
	call(second, 403)
}
