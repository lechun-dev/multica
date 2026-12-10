package handler

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/projectauth"
)

// The task detail renders the assignee and creator from the task payload. It used
// to resolve them from the browser's workspace-wide agent directory, which cannot
// name an agent that is not in that list and rendered "Unknown Agent" instead.
func TestIssueDetailProjectsAgentActorNames(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	runtimeID := dbfx.Runtime(t, "Actor names runtime")
	agentName := "Actor names agent"
	agentID := dbfx.Agent(t, agentName, runtimeID)
	issueID := dbfx.Issue(t, "Actor names task", testutil.Cols{
		"assignee_type": "agent",
		"assignee_id":   agentID,
		"creator_type":  "agent",
		"creator_id":    agentID,
	})

	req := withURLParams(newRequestAs(testUserID, http.MethodGet, "/api/issues/"+issueID, nil), "id", issueID)
	var body struct {
		AssigneeName *string `json:"assignee_name"`
		CreatorName  *string `json:"creator_name"`
	}
	testutil.Call(t, testHandler.GetIssue, req).Want(http.StatusOK).JSON(&body)

	if body.AssigneeName == nil || *body.AssigneeName != agentName {
		t.Fatalf("assignee_name = %v, want %q", body.AssigneeName, agentName)
	}
	if body.CreatorName == nil || *body.CreatorName != agentName {
		t.Fatalf("creator_name = %v, want %q", body.CreatorName, agentName)
	}
}

func TestIssueTableActorNamesDoNotGrantAgentAccess(t *testing.T) {
	fixture := newIssueTableVisibilityFixture(t)
	runtimeID := fixture.fx.Runtime(t, "Display identity runtime")
	agentID := fixture.fx.Agent(t, "Private task assignee", runtimeID, testutil.Cols{"permission_mode": "private"})
	hiddenAgentID := fixture.fx.Agent(t, "Hidden task assignee", runtimeID, testutil.Cols{"permission_mode": "private"})
	visibleID := fixture.fx.Issue(t, "Readable task identity", testutil.Cols{
		"creator_id": fixture.reader, "assignee_type": "agent", "assignee_id": agentID,
	})
	hiddenProjectID := fixture.fx.Project(t, "No reader grant")
	hiddenID := fixture.fx.Issue(t, "Unreadable task identity", testutil.Cols{
		"project_id": hiddenProjectID, "assignee_type": "agent", "assignee_id": hiddenAgentID,
	})
	reads := &issueActorNameReads{DBTX: testPool}
	h := *testHandler
	h.Queries = db.New(reads)
	h.ProjectAuth = projectauth.New(newProjectAuthRepository(testPool), true)
	var body issueTableRowsResponse
	testutil.Call(t, h.ListIssueTableRows, issueTableVisibilityRequest(t, fixture.reader, fixture.ws, issueTableRowsRequest{
		Query: issueTableVisibilitySpec(), Group: issueTableGroupSpec{Kind: "none"},
		Page: issueTablePageRequest{Limit: 50},
	})).Want(http.StatusOK).JSON(&body)
	index := slices.IndexFunc(body.Rows, func(row issueTableRowResponse) bool { return row.Issue.ID == visibleID })
	if index < 0 || body.Rows[index].Issue.AssigneeName == nil || *body.Rows[index].Issue.AssigneeName != "Private task assignee" {
		t.Fatal("readable task must carry its private assignee's display name")
	}
	if slices.ContainsFunc(body.Rows, func(row issueTableRowResponse) bool { return row.Issue.ID == hiddenID }) {
		t.Fatal("actor enrichment must not expose an unreadable task")
	}
	if reads.fullReads != 0 || reads.scopedReads != 1 || len(reads.agentIDs) != 1 || reads.agentIDs[0] != parseUUID(agentID) {
		t.Fatalf("name read must contain only the readable page's agent, got %+v", reads.agentIDs)
	}
	req := newRequestAs(fixture.reader, http.MethodGet, "/api/agents", nil)
	req.Header.Set("X-Workspace-ID", fixture.ws)
	var agents []AgentResponse
	testutil.Call(t, h.ListAgents, req).Want(http.StatusOK).JSON(&agents)
	if slices.ContainsFunc(agents, func(agent AgentResponse) bool { return agent.ID == agentID }) {
		t.Fatal("display identity must not enter the invocation directory")
	}
	req = withURLParam(newRequestAs(fixture.reader, http.MethodGet, "/api/agents/"+agentID, nil), "id", agentID)
	req.Header.Set("X-Workspace-ID", fixture.ws)
	testutil.Call(t, h.GetAgent, req).Want(http.StatusForbidden)
}

type issueActorNameReads struct {
	db.DBTX
	fullReads   int
	scopedReads int
	failScoped  bool
	agentIDs    []pgtype.UUID
}

func (r *issueActorNameReads) Query(ctx context.Context, query string, args ...any) (pgx.Rows, error) {
	if strings.HasPrefix(query, "-- name: ListAllAgents :many") {
		r.fullReads++
	}
	if strings.HasPrefix(query, "-- name: GetAgentsByIDsInWorkspace :many") {
		r.scopedReads++
		r.agentIDs = append(r.agentIDs, args[1].([]pgtype.UUID)...)
		if r.failScoped {
			return nil, errors.New("display identity unavailable")
		}
	}
	return r.DBTX.Query(ctx, query, args...)
}

func TestIssueActorNamesUsePageScopedReads(t *testing.T) {
	workspaceID := dbfx.Workspace(t, "Actor name reads", "actor-names-"+uuid.NewString())
	fx := testutil.New(testPool, workspaceID, testUserID)
	fx.Member(t, workspaceID, testUserID, "owner")
	runtimeID := fx.Runtime(t, "Actor name reads runtime")
	activeID := fx.Agent(t, "Active actor", runtimeID)
	archivedID := fx.Agent(t, "Archived actor", runtimeID, testutil.Cols{"archived_at": testutil.Raw("now()")})
	systemID := fx.Agent(t, "Hidden system actor", runtimeID, testutil.Cols{"kind": "system"})
	outsideID := dbfx.Agent(t, "Other workspace actor", dbfx.Runtime(t, "Outside actor runtime"))
	missingID := uuid.NewString()
	fx.Agent(t, "Unrelated actor", runtimeID)
	cases := []struct {
		name         string
		assigneeType string
		assigneeID   string
		creatorType  string
		creatorID    string
		wantAssignee string
		wantCreator  string
	}{
		{"active and archived", "agent", activeID, "agent", archivedID, "Active actor", "Archived actor"},
		{"repeated actor", "agent", activeID, "agent", activeID, "Active actor", "Active actor"},
		{"foreign and system", "agent", outsideID, "agent", systemID, "", ""},
		{"missing and member", "agent", missingID, "member", testUserID, "", handlerTestName},
		{"member only", "member", testUserID, "member", testUserID, handlerTestName, handlerTestName},
		{"non-agent identity", "squad", activeID, "member", testUserID, "", handlerTestName},
	}
	issueIDs := make([]string, len(cases))
	for i, tc := range cases {
		issueIDs[i] = fx.Issue(t, tc.name, testutil.Cols{
			"assignee_type": tc.assigneeType, "assignee_id": tc.assigneeID,
			"creator_type": tc.creatorType, "creator_id": tc.creatorID,
		})
	}
	assertName := func(t *testing.T, field string, got *string, want string) {
		t.Helper()
		if want == "" {
			if got != nil {
				t.Fatalf("%s = %q, want absent", field, *got)
			}
		} else if got == nil || *got != want {
			t.Fatalf("%s = %v, want %q", field, got, want)
		}
	}
	assertReads := func(t *testing.T, reads *issueActorNameReads, wantIDs []string) {
		t.Helper()
		wantReads := 0
		if len(wantIDs) > 0 {
			wantReads = 1
		}
		if reads.fullReads != 0 || reads.scopedReads != wantReads {
			t.Fatalf("agent name queries: full=%d, scoped=%d; want full=0, scoped=%d", reads.fullReads, reads.scopedReads, wantReads)
		}
		gotIDs := make([]string, len(reads.agentIDs))
		for i, id := range reads.agentIDs {
			gotIDs[i] = uuidToString(id)
		}
		slices.Sort(gotIDs)
		slices.Sort(wantIDs)
		if !slices.Equal(gotIDs, wantIDs) {
			t.Fatalf("name lookup IDs = %v, want deduplicated page actors %v", gotIDs, wantIDs)
		}
	}
	for i, tc := range cases {
		t.Run("detail/"+tc.name, func(t *testing.T) {
			reads := &issueActorNameReads{DBTX: testPool}
			h := *testHandler
			h.Queries = db.New(reads)
			req := withURLParam(newRequest(http.MethodGet, "/api/issues/"+issueIDs[i], nil), "id", issueIDs[i])
			req.Header.Set("X-Workspace-ID", workspaceID)
			var body IssueResponse
			testutil.Call(t, h.GetIssue, req).Want(http.StatusOK).JSON(&body)
			assertName(t, "assignee_name", body.AssigneeName, tc.wantAssignee)
			assertName(t, "creator_name", body.CreatorName, tc.wantCreator)
			var wantIDs []string
			if tc.assigneeType == "agent" {
				wantIDs = append(wantIDs, tc.assigneeID)
			}
			if tc.creatorType == "agent" && !slices.Contains(wantIDs, tc.creatorID) {
				wantIDs = append(wantIDs, tc.creatorID)
			}
			assertReads(t, reads, wantIDs)
		})
	}
	t.Run("list", func(t *testing.T) {
		reads := &issueActorNameReads{DBTX: testPool}
		h := *testHandler
		h.Queries = db.New(reads)
		req := newRequest(http.MethodGet, "/api/issues?include_total=false", nil)
		req.Header.Set("X-Workspace-ID", workspaceID)
		var body struct {
			Issues []IssueResponse `json:"issues"`
		}
		testutil.Call(t, h.ListIssues, req).Want(http.StatusOK).JSON(&body)
		for i, id := range issueIDs {
			index := slices.IndexFunc(body.Issues, func(issue IssueResponse) bool { return issue.ID == id })
			if index < 0 {
				t.Fatalf("list missing fixture %q", cases[i].name)
			}
			assertName(t, cases[i].name+" assignee_name", body.Issues[index].AssigneeName, cases[i].wantAssignee)
			assertName(t, cases[i].name+" creator_name", body.Issues[index].CreatorName, cases[i].wantCreator)
		}
		assertReads(t, reads, []string{activeID, archivedID, outsideID, systemID, missingID})
	})
	t.Run("empty list", func(t *testing.T) {
		reads := &issueActorNameReads{DBTX: testPool}
		h := *testHandler
		h.Queries = db.New(reads)
		req := newRequest(http.MethodGet, "/api/issues?q="+uuid.NewString(), nil)
		req.Header.Set("X-Workspace-ID", workspaceID)
		var body struct {
			Issues []IssueResponse `json:"issues"`
		}
		testutil.Call(t, h.ListIssues, req).Want(http.StatusOK).JSON(&body)
		if len(body.Issues) != 0 {
			t.Fatal("expected no matching fixtures")
		}
		assertReads(t, reads, nil)
	})
	t.Run("table page", func(t *testing.T) {
		reads := &issueActorNameReads{DBTX: testPool}
		h := *testHandler
		h.Queries = db.New(reads)
		req := newRequest(http.MethodPost, "/api/issues/table/rows", issueTableRowsRequest{
			Query: issueTableVisibilitySpec(),
			Group: issueTableGroupSpec{Kind: "none"},
			Page:  issueTablePageRequest{Limit: 50},
		})
		req.Header.Set("X-Workspace-ID", workspaceID)
		var body issueTableRowsResponse
		testutil.Call(t, h.ListIssueTableRows, req).Want(http.StatusOK).JSON(&body)
		for i, id := range issueIDs {
			index := slices.IndexFunc(body.Rows, func(row issueTableRowResponse) bool { return row.Issue.ID == id })
			if index < 0 {
				t.Fatalf("table missing fixture %q", cases[i].name)
			}
			assertName(t, cases[i].name+" assignee_name", body.Rows[index].Issue.AssigneeName, cases[i].wantAssignee)
			assertName(t, cases[i].name+" creator_name", body.Rows[index].Issue.CreatorName, cases[i].wantCreator)
		}
		assertReads(t, reads, []string{activeID, archivedID, outsideID, systemID, missingID})
	})
	t.Run("table page boundaries", func(t *testing.T) {
		for _, search := range []string{"active and archived", uuid.NewString()} {
			reads := &issueActorNameReads{DBTX: testPool}
			h := *testHandler
			h.Queries = db.New(reads)
			spec := issueTableVisibilitySpec()
			spec.Search = search
			req := newRequest(http.MethodPost, "/api/issues/table/rows", issueTableRowsRequest{
				Query: spec, Group: issueTableGroupSpec{Kind: "none"},
				Page: issueTablePageRequest{Limit: 1},
			})
			req.Header.Set("X-Workspace-ID", workspaceID)
			var body issueTableRowsResponse
			testutil.Call(t, h.ListIssueTableRows, req).Want(http.StatusOK).JSON(&body)
			if search == cases[0].name {
				if len(body.Rows) != 1 || body.Rows[0].Issue.ID != issueIDs[0] {
					t.Fatal("expected the requested single-row page")
				}
				assertReads(t, reads, []string{activeID, archivedID})
			} else {
				if len(body.Rows) != 0 {
					t.Fatal("expected an empty table page")
				}
				assertReads(t, reads, nil)
			}
		}
	})
}

func TestIssueRunsProjectAgentDisplayIdentity(t *testing.T) {
	ws := dbfx.Workspace(t, "Run identities", "run-identities-"+uuid.NewString())
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(t, ws, testUserID, "owner")
	rt := fx.Runtime(t, "Run identity runtime")
	active := fx.Agent(t, "Private run agent", rt, testutil.Cols{"permission_mode": "private", "avatar_url": "https://example.test/agent.png"})
	archived := fx.Agent(t, "Archived run agent", rt, testutil.Cols{"archived_at": testutil.Raw("now()")})
	system := fx.Agent(t, "System run agent", rt, testutil.Cols{"kind": "system"})
	foreign := dbfx.Agent(t, "Foreign run agent", dbfx.Runtime(t, "Foreign runtime"))
	issue := fx.Issue(t, "Run display identity")
	for _, id := range []string{active, active, archived, system, foreign} {
		fx.Task(t, id, testutil.Cols{"issue_id": issue, "runtime_id": rt, "status": "running"})
	}
	type runIdentity struct {
		AgentID   string `json:"agent_id"`
		AgentName string `json:"agent_name"`
		Avatar    string `json:"agent_avatar_url"`
		Agent     any    `json:"agent"`
	}
	for _, endpoint := range []string{"history", "active history", "active endpoint", "unavailable identity"} {
		t.Run(endpoint, func(t *testing.T) {
			reads := &issueActorNameReads{DBTX: testPool, failScoped: endpoint == "unavailable identity"}
			h := *testHandler
			h.Queries = db.New(reads)
			path := "/api/issues/" + issue + "/task-runs"
			if endpoint == "active history" {
				path += "?active=true"
			}
			req := withURLParam(newRequest(http.MethodGet, path, nil), "id", issue)
			req.Header.Set("X-Workspace-ID", ws)
			var body []runIdentity
			if endpoint == "active endpoint" {
				var out struct {
					Tasks []runIdentity `json:"tasks"`
				}
				testutil.Call(t, h.GetActiveTaskForIssue, req).Want(http.StatusOK).JSON(&out)
				body = out.Tasks
			} else {
				testutil.Call(t, h.ListTasksByIssue, req).Want(http.StatusOK).JSON(&body)
			}
			if len(body) != 5 {
				t.Fatalf("runs = %d, want 5", len(body))
			}
			for _, row := range body {
				want := ""
				avatar := ""
				if !reads.failScoped {
					if row.AgentID == active {
						want = "Private run agent"
						avatar = "https://example.test/agent.png"
					}
					if row.AgentID == archived {
						want = "Archived run agent"
					}
				}
				if row.AgentName != want || row.Avatar != avatar {
					t.Errorf("identity = %q / %q, want %q / %q", row.AgentName, row.Avatar, want, avatar)
				}
				if row.Agent != nil {
					t.Fatal("display metadata must not include claim-only agent configuration")
				}
			}
			if reads.fullReads != 0 || reads.scopedReads != 1 || len(reads.agentIDs) != 4 {
				t.Fatalf("expected one distinct-ID batch, got full=%d scoped=%d IDs=%v", reads.fullReads, reads.scopedReads, reads.agentIDs)
			}
		})
	}
	t.Run("foreign issue is rejected before identity enrichment", func(t *testing.T) {
		for _, activeEndpoint := range []bool{false, true} {
			reads := &issueActorNameReads{DBTX: testPool}
			h := *testHandler
			h.Queries = db.New(reads)
			req := withURLParam(newRequest(http.MethodGet, "/api/issues/"+issue+"/task-runs", nil), "id", issue)
			handler := h.ListTasksByIssue
			if activeEndpoint {
				handler = h.GetActiveTaskForIssue
			}
			testutil.Call(t, handler, req).Want(http.StatusNotFound)
			if reads.scopedReads != 0 {
				t.Fatal("unreadable issue must not enrich identities")
			}
		}
	})

	t.Run("empty history", func(t *testing.T) {
		empty := fx.Issue(t, "Empty run history")
		reads := &issueActorNameReads{DBTX: testPool}
		h := *testHandler
		h.Queries = db.New(reads)
		req := withURLParam(newRequest(http.MethodGet, "/api/issues/"+empty+"/task-runs", nil), "id", empty)
		req.Header.Set("X-Workspace-ID", ws)
		var body []runIdentity
		testutil.Call(t, h.ListTasksByIssue, req).Want(http.StatusOK).JSON(&body)
		if len(body) != 0 || reads.scopedReads != 0 || reads.fullReads != 0 {
			t.Fatal("empty history must not load identities")
		}
	})
}

func TestActorDisplayIdentityErrorPolicies(t *testing.T) {
	agent := createHandlerTestAgent(t, "Display metadata error", nil)
	issue := dbfx.Issue(t, "Display metadata policy", testutil.Cols{"assignee_type": "agent", "assignee_id": agent})
	comment := dbfx.Comment(t, issue, "Historical reply", testutil.Cols{"author_type": "agent", "author_id": agent})
	reads := &issueActorNameReads{DBTX: testPool, failScoped: true}
	h := *testHandler
	h.Queries = db.New(reads)
	req := withURLParam(newRequest(http.MethodGet, "/api/issues/"+issue, nil), "id", issue)
	testutil.Call(t, h.GetIssue, req).Want(http.StatusInternalServerError)
	req = withURLParam(newRequest(http.MethodGet, "/api/issues/"+issue+"/timeline", nil), "id", issue)
	var entries []TimelineEntry
	testutil.Call(t, h.ListTimeline, req).Want(http.StatusOK).JSON(&entries)
	found := false
	for _, entry := range entries {
		if entry.ID == comment {
			found = true
			if entry.ActorName != "" {
				t.Fatal("failed metadata must remain absent")
			}
		}
	}
	if !found {
		t.Fatal("identity failure must not hide the authorized comment")
	}
}
