package handler

import (
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/projectauth"
)

func TestListInboxGroupedKeepsNewestAnchorsAndIndependentActions(t *testing.T) {
	t.Setenv("PROJECT_OWNER_BYPASS_ENABLED", "false")
	ws := dbfx.Workspace(t, "Grouped inbox", "grouped-inbox")
	dbfx.Member(t, ws, testUserID, "member")
	fx := testutil.New(testPool, ws, testUserID)
	issue := fx.Issue(t, "Noisy task")
	base := time.Now().UTC().Add(-time.Minute)
	newest := ""
	anchor := ""
	for n := range 40 {
		cols := testutil.Cols{"workspace_id": ws, "recipient_type": "member", "recipient_id": testUserID, "type": "status_changed", "severity": "info", "issue_id": issue, "title": "Activity", "created_at": base.Add(-time.Duration(n) * time.Second), "read": n == 0}
		if n == 10 {
			cols["details"] = `{"comment_id":"latest-comment"}`
		}
		if n == 20 {
			cols["details"] = `{"comment_id":"older-comment"}`
		}
		id := fx.Insert(t, "inbox_item", cols)
		if n == 0 {
			newest = id
		}
		if n == 10 {
			anchor = id
		}
	}
	want := []string{newest, anchor}
	for range 2 {
		want = append(want, fx.Insert(t, "inbox_item", testutil.Cols{"workspace_id": ws, "recipient_type": "member", "recipient_id": testUserID, "type": "task_access_request", "severity": "info", "issue_id": issue, "title": "Access request"}))
		want = append(want, fx.Insert(t, "inbox_item", testutil.Cols{"workspace_id": ws, "recipient_type": "member", "recipient_id": testUserID, "type": "system", "severity": "info", "title": "System notice"}))
	}
	other := fx.User(t, "Another recipient", "grouped-other@example.test")
	fx.Insert(t, "inbox_item", testutil.Cols{"workspace_id": ws, "recipient_type": "member", "recipient_id": other, "type": "system", "severity": "info", "title": "Other recipient"})
	hidden := fx.Issue(t, "Hidden task", testutil.Cols{"creator_id": other})
	fx.Insert(t, "inbox_item", testutil.Cols{"workspace_id": ws, "recipient_type": "member", "recipient_id": testUserID, "type": "status_changed", "severity": "info", "issue_id": hidden, "title": "Hidden activity"})
	archived := fx.Issue(t, "Archived task", testutil.Cols{"archived_at": base})
	fx.Insert(t, "inbox_item", testutil.Cols{"workspace_id": ws, "recipient_type": "member", "recipient_id": testUserID, "type": "status_changed", "severity": "info", "issue_id": archived, "title": "Archived task activity"})
	h := *testHandler
	h.ProjectAuth = projectauth.New(newProjectAuthRepository(testPool), true)
	read := func(query string) []InboxItemResponse {
		t.Helper()
		var out []InboxItemResponse
		testutil.Call(t, inboxWorkspaceHandler(h.ListInbox), inboxRequest(http.MethodGet, "/api/inbox"+query, ws)).Want(http.StatusOK).JSON(&out)
		return out
	}
	legacy := read("")
	if len(legacy) != 44 {
		t.Fatalf("legacy response changed: rows=%d", len(legacy))
	}
	grouped := read("?grouped=true")
	ids := make([]string, len(grouped))
	for n, row := range grouped {
		ids[n] = row.ID
	}
	slices.Sort(ids)
	slices.Sort(want)
	if !slices.Equal(ids, want) {
		t.Fatalf("grouped IDs=%v, want %v", ids, want)
	}
	if got := read("?grouped=false"); len(got) != len(legacy) {
		t.Fatal("explicit false must preserve the legacy list")
	}
	testutil.Call(t, inboxWorkspaceHandler(h.ListInbox), inboxRequest(http.MethodGet, "/api/inbox?grouped=invalid", ws)).Want(http.StatusBadRequest)
}

func TestListInboxGroupedDoesNotLimitIssueGroups(t *testing.T) {
	ws := dbfx.Workspace(t, "Complete grouped inbox", "complete-grouped-inbox")
	dbfx.Member(t, ws, testUserID, "owner")
	fx := testutil.New(testPool, ws, testUserID)
	for range 205 {
		issue := fx.Issue(t, "Task")
		fx.Insert(t, "inbox_item", testutil.Cols{"workspace_id": ws, "recipient_type": "member", "recipient_id": testUserID, "type": "status_changed", "severity": "info", "issue_id": issue, "title": "Activity"})
	}
	var out []InboxItemResponse
	testutil.Call(t, inboxWorkspaceHandler(testHandler.ListInbox), inboxRequest(http.MethodGet, "/api/inbox?grouped=true", ws)).Want(http.StatusOK).JSON(&out)
	if len(out) != 205 {
		t.Fatalf("grouped list lost tasks: rows=%d", len(out))
	}
}

func TestGroupedInboxAndUnreadSummaryAgreeOnTimestampTies(t *testing.T) {
	ws := dbfx.Workspace(t, "Inbox ties", "grouped-inbox-ties")
	dbfx.Member(t, ws, testUserID, "member")
	fx := testutil.New(testPool, ws, testUserID)
	issue := fx.Issue(t, "Tied activity")
	stamp := time.Now().UTC().Add(-time.Minute)
	ids := []string{}
	for range 2 {
		ids = append(ids, fx.Insert(t, "inbox_item", testutil.Cols{"workspace_id": ws, "recipient_type": "member", "recipient_id": testUserID, "type": "status_changed", "severity": "info", "issue_id": issue, "title": "Activity", "created_at": stamp}))
	}
	slices.Sort(ids)
	fx.Exec(t, "UPDATE inbox_item SET read=true WHERE id=$1", ids[1])
	for _, permissions := range []bool{false, true} {
		h := *testHandler
		if permissions {
			h.ProjectAuth = projectauth.New(newProjectAuthRepository(testPool), true)
		} else {
			h.ProjectAuth = nil
		}
		var items []InboxItemResponse
		testutil.Call(t, inboxWorkspaceHandler(h.ListInbox), inboxRequest(http.MethodGet, "/api/inbox?grouped=true", ws)).Want(http.StatusOK).JSON(&items)
		if len(items) != 1 || items[0].ID != ids[1] || !items[0].Read {
			t.Fatalf("incorrect tied group: %+v", items)
		}
		var summary []struct {
			WorkspaceID string `json:"workspace_id"`
			Count       int64  `json:"count"`
		}
		testutil.Call(t, h.UnreadInboxSummary, inboxRequest(http.MethodGet, "/api/inbox/unread-summary", ws)).Want(http.StatusOK).JSON(&summary)
		for _, entry := range summary {
			if entry.WorkspaceID == ws && entry.Count != 0 {
				t.Fatalf("summary disagrees with newest row: %+v", entry)
			}
		}
	}
}
