package auth

import (
	"net/http"
	"strings"

	"github.com/multica-ai/multica/server/internal/util"
)

const MissionV2Audience = "lechun-a2a-v2"
const MissionV2Scope = "v2_work"

// 2026-12-20 coder(lq): Only the V2 adapter's concrete routes, never arbitrary subpaths.
// The shared non-session source keeps cookies, renewal, daemons and WebSockets excluded.
func missionV2Route(r *http.Request) bool {
	if r.URL.RawPath != "" || r.URL.EscapedPath() != r.URL.Path {
		return false
	}
	path := r.URL.Path
	get, post := r.Method == http.MethodGet, r.Method == http.MethodPost
	switch path {
	case "/api/me", "/api/projects", "/api/agents", "/api/runtimes":
		return get
	case "/api/v2/events":
		return get
	case "/api/inbox":
		return get
	case "/api/issues":
		return get || post
	case "/api/chat/sessions":
		return post
	}
	parts := strings.Split(path, "/")
	if len(parts) < 4 || parts[0] != "" || parts[1] != "api" {
		return false
	}
	valid := func(s string) bool { _, err := util.ParseUUID(s); return len(s) == 36 && err == nil }
	switch parts[2] {
	case "inbox":
		return post && len(parts) == 5 && valid(parts[3]) && parts[4] == "read"
	case "projects":
		return get && len(parts) == 4 && valid(parts[3])
	case "issues":
		if !valid(parts[3]) {
			return false
		}
		if len(parts) == 6 && parts[4] == "attachments" {
			return get && valid(parts[5]) || post && parts[5] == "draft"
		}
		if len(parts) == 5 && parts[4] == "attachments" {
			return get
		}
		return get && len(parts) == 4 || len(parts) == 5 && (parts[4] == "comments" && (get || post) || parts[4] == "task-runs" && get)
	case "chat":
		if len(parts) < 5 || parts[3] != "sessions" || !valid(parts[4]) {
			return false
		}
		if len(parts) == 5 {
			return get
		}
		switch strings.Join(parts[5:], "/") {
		case "messages":
			return post
		case "messages/page", "pending-task":
			return get
		}
	}
	return false
}
