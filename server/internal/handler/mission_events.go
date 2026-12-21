package handler

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/missionevents"
	"github.com/multica-ai/multica/server/pkg/projectauth"
)

// 2026-12-21 coder(lq): The staging baseline has no private-project realtime
// audience helper. Events are locators from the workspace change stream; this
// endpoint re-checks each caller's current task view permission before delivery.
func (h *Handler) MissionV2Events(w http.ResponseWriter, r *http.Request) {
	if h.MissionEvents == nil || h.EffectiveIssueAccess == nil {
		writeError(w, http.StatusServiceUnavailable, "mission event stream unavailable")
		return
	}
	wait, after, ok := parseMissionEventQuery(w, r)
	if !ok {
		return
	}
	workspaceID := h.resolveWorkspaceID(r)
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, "workspace_id is required")
		return
	}
	member, ok := h.requireWorkspaceMember(w, r, workspaceID, "workspace not found")
	if !ok {
		return
	}
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	page := h.MissionEvents.Wait(r.Context(), workspaceID, userID, after, wait)
	page = h.filterMissionEvents(r.Context(), workspaceID, userID, member.Role, page)
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, page)
}

func (h *Handler) filterMissionEvents(ctx context.Context, workspaceID, userID, role string, page missionevents.Page) missionevents.Page {
	if page.Reset || len(page.Events) == 0 {
		return page
	}
	if h.EffectiveIssueAccess == nil {
		kept := make([]missionevents.Locator, 0, len(page.Events))
		for _, event := range page.Events {
			if event.Type == "reset" {
				kept = append(kept, event)
			}
		}
		page.Events = kept
		return page
	}
	subject := projectauth.Subject{UserID: userID, WorkspaceID: workspaceID, WorkspaceRole: projectauth.WorkspaceRole(role)}
	allowed := make(map[string]bool, len(page.Events))
	for _, event := range page.Events {
		if event.Type == "reset" || event.Issue == "" || allowed[event.Issue] {
			continue
		}
		checkCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		access, err := h.EffectiveIssueAccess.ResolveIssue(checkCtx, subject, event.Issue)
		cancel()
		if err != nil {
			continue
		}
		for _, permission := range access.Permissions {
			if permission == projectauth.View {
				allowed[event.Issue] = true
				break
			}
		}
	}
	kept := make([]missionevents.Locator, 0, len(page.Events))
	for _, event := range page.Events {
		if event.Type == "reset" {
			kept = append(kept, event)
			continue
		}
		if event.Issue != "" && allowed[event.Issue] {
			kept = append(kept, event)
		}
	}
	page.Events = kept
	return page
}

func parseMissionEventQuery(w http.ResponseWriter, r *http.Request) (time.Duration, string, bool) {
	values := r.URL.Query()
	for key, entries := range values {
		if (key != "workspace_id" && key != "wait" && key != "after") || len(entries) != 1 {
			writeError(w, http.StatusBadRequest, "invalid event stream query")
			return 0, "", false
		}
	}
	wait := 0
	if values.Has("wait") {
		n, err := strconv.Atoi(values.Get("wait"))
		if err != nil || n < 0 || n > 15 {
			writeError(w, http.StatusBadRequest, "invalid event stream wait")
			return 0, "", false
		}
		wait = n
	}
	after := values.Get("after")
	if values.Has("after") && (len(after) == 0 || len(after) > 96 || strings.ContainsAny(after, " \t\r\n")) {
		writeError(w, http.StatusBadRequest, "invalid event stream cursor")
		return 0, "", false
	}
	return time.Duration(wait) * time.Second, after, true
}
