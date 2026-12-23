package handler

import (
	"context"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/missionevents"
	"github.com/multica-ai/multica/server/pkg/projectauth"
)

type missionEventAccess struct {
	allowed map[string]bool
}

func (r missionEventAccess) ResolveIssue(_ context.Context, _ projectauth.Subject, issueID string) (projectauth.EffectiveIssueAccess, error) {
	if r.allowed[issueID] {
		return projectauth.EffectiveIssueAccess{Permissions: []projectauth.Permission{projectauth.View}}, nil
	}
	return projectauth.EffectiveIssueAccess{}, nil
}
func (r missionEventAccess) ResolveIssues(ctx context.Context, subject projectauth.Subject, ids []string) (map[string]projectauth.EffectiveIssueAccess, error) {
	result := make(map[string]projectauth.EffectiveIssueAccess, len(ids))
	for _, id := range ids {
		access, _ := r.ResolveIssue(ctx, subject, id)
		result[id] = access
	}
	return result, nil
}
func (missionEventAccess) CanIssue(context.Context, projectauth.Subject, string, projectauth.Permission) error {
	return nil
}
func (missionEventAccess) ExplainIssue(context.Context, projectauth.Subject, string, projectauth.Permission) (projectauth.PermissionExplanation, error) {
	return projectauth.PermissionExplanation{}, nil
}
func (missionEventAccess) PreviewIssuePolicyChange(context.Context, projectauth.Subject, string, projectauth.ProjectAccessMode) (projectauth.PolicyImpact, error) {
	return projectauth.PolicyImpact{}, nil
}

func TestMissionEventQueryValidation(t *testing.T) {
	valid := httptest.NewRequest("GET", "/api/v2/events?wait=10&after=abc:12", nil)
	wait, after, ok := parseMissionEventQuery(httptest.NewRecorder(), valid)
	if !ok || wait != 10*time.Second || after != "abc:12" {
		t.Fatalf("valid query rejected: wait=%s after=%q ok=%v", wait, after, ok)
	}
	for _, path := range []string{
		"/api/v2/events?wait=16",
		"/api/v2/events?wait=-1",
		"/api/v2/events?wait=x",
		"/api/v2/events?after=",
		"/api/v2/events?after=a%20b",
		"/api/v2/events?unknown=1",
		"/api/v2/events?wait=1&wait=2",
	} {
		request := httptest.NewRequest("GET", path, nil)
		if _, _, ok := parseMissionEventQuery(httptest.NewRecorder(), request); ok {
			t.Fatalf("invalid query accepted: %s", path)
		}
	}
}

func TestMissionEventFilteringRechecksIssueViewPermission(t *testing.T) {
	handler := &Handler{EffectiveIssueAccess: missionEventAccess{allowed: map[string]bool{"allowed": true}}}
	page := missionevents.Page{
		Cursor: "epoch:3",
		Events: []missionevents.Locator{
			{Type: "issue:updated", Issue: "allowed"},
			{Type: "issue:updated", Issue: "denied"},
			{Type: "reset"},
		},
	}
	filtered := handler.filterMissionEvents(context.Background(), "workspace", "user", "member", page)
	if len(filtered.Events) != 2 {
		t.Fatalf("unexpected filtered events: %+v", filtered.Events)
	}
	if filtered.Events[0].Issue != "allowed" || filtered.Events[1].Type != "reset" {
		t.Fatalf("permission filter kept wrong events: %+v", filtered.Events)
	}
	if filtered.Cursor != page.Cursor {
		t.Fatalf("cursor changed: %q != %q", filtered.Cursor, page.Cursor)
	}
}
