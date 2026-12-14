package handler

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func childProgressCTEs(t testing.TB, query string) string {
	t.Helper()
	at := strings.Index(query, "\n\tSELECT i.parent_issue_id,")
	if at < 0 {
		t.Fatal("child progress query has no aggregate projection")
	}
	return query[:at]
}

// 2026-12-14 coder(lq): Reuse the production aggregate and ACL rules; only
// restore the earlier candidate scope when comparing results and plans.
func allHierarchyProgressReference(t testing.TB, query string) string {
	t.Helper()
	ctes := childProgressCTEs(t, query)
	const candidates = "i.parent_issue_id IS NOT NULL OR i.id IN (SELECT child.parent_issue_id FROM issue child WHERE child.workspace_id = $1 AND child.parent_issue_id IS NOT NULL)"
	return "WITH " + issueVisibilityCandidateCTEDefsWithOrganizations("$1", "$2", true, candidates, "SELECT unnest($3::text[])") + query[len(ctes):]
}

func TestChildIssueProgressSkipsArchivedBranchesWithoutLosingParentAccess(t *testing.T) {
	t.Setenv("PROJECT_OWNER_BYPASS_ENABLED", "false")
	ws := dbfx.Workspace(t, "Progress scope", "progress-candidate-scope")
	reader := dbfx.User(t, "Progress reader", "progress-candidate-reader@example.test")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(t, ws, reader, "member")
	project := fx.Project(t, "Shared ancestor")
	private := fx.Project(t, "Private descendants")
	archived := testutil.Cols{"project_id": private, "archived_at": testutil.Raw("now()")}
	grandparent := fx.Issue(t, "Archived ancestor", testutil.Cols{"project_id": project, "archived_at": testutil.Raw("now()")})
	parent := fx.Issue(t, "Archived parent", testutil.Cols{"project_id": private, "parent_issue_id": grandparent, "archived_at": testutil.Raw("now()")})
	fx.Issue(t, "Independently visible child", testutil.Cols{"project_id": private, "parent_issue_id": parent, "creator_id": reader, "status": "done"})
	sharedParent := fx.Issue(t, "Directly shared archived parent", archived)
	fx.Issue(t, "Child inheriting direct parent access", testutil.Cols{"project_id": private, "parent_issue_id": sharedParent})
	fx.Issue(t, "Archived sibling", testutil.Cols{"project_id": private, "parent_issue_id": sharedParent, "archived_at": testutil.Raw("now()")})
	unusedParent := fx.Issue(t, "Archived-only branch", archived)
	fx.Issue(t, "Archived-only child", testutil.Cols{"project_id": private, "parent_issue_id": unusedParent, "archived_at": testutil.Raw("now()")})
	fx.Issue(t, "Standalone task")
	for _, grant := range [][2]string{{grandparent, project}, {sharedParent, private}} {
		fx.Insert(t, "projectauth_access_grants", testutil.Cols{"workspace_id": ws, "project_id": grant[1], "issue_id": grant[0], "subject_type": "user", "subject_id": reader, "role_key": "viewer"})
	}
	query := childIssueProgressAuthorizedSQL(true, "SELECT unnest($3::text[])")
	args := []any{ws, reader, []string{}}
	ctes := childProgressCTEs(t, query)
	if got := fx.Count(t, ctes+"SELECT count(*) FROM issue_auth_candidates", args...); got != 4 {
		t.Fatalf("progress candidates=%d, want only two active children and their two parents", got)
	}
	if got := fx.Count(t, ctes+"SELECT count(*) FROM issue_auth_base_candidates", args...); got != 5 {
		t.Fatalf("Base candidates=%d, want the four candidates and their archived ancestor", got)
	}
	check := func(want int) {
		t.Helper()
		before := allHierarchyProgressReference(t, query)
		delta := fmt.Sprintf(`SELECT count(*) FROM (
			((%s) EXCEPT ALL (%s)) UNION ALL ((%s) EXCEPT ALL (%s))
		) differences`, before, query, query, before)
		if got := fx.Count(t, delta, args...); got != 0 {
			t.Fatalf("progress scope changed %d result rows", got)
		}
		if got := fx.Count(t, "SELECT count(*) FROM ("+query+") progress", args...); got != want {
			t.Fatalf("visible parents=%d, want %d", got, want)
		}
	}
	check(2)
	fx.Exec(t, "DELETE FROM projectauth_access_grants WHERE workspace_id=$1 AND issue_id=$2", ws, grandparent)
	check(1)
	fx.Exec(t, "DELETE FROM projectauth_access_grants WHERE workspace_id=$1", ws)
	check(0)
}

func BenchmarkChildIssueProgressScope(b *testing.B) {
	for _, archivedBranches := range []int{0, 80} {
		b.Run(fmt.Sprintf("archived_%d_percent", archivedBranches), func(b *testing.B) {
			ws, reader := newIssueTaskRoleBenchmark(b)
			fx := testutil.New(testPool, ws, testUserID)
			fx.Exec(b, `UPDATE issue child SET parent_issue_id=parent.id FROM issue parent
				WHERE child.workspace_id=$1 AND parent.workspace_id=$1
				AND parent.number=child.number-((child.number-1)%4) AND parent.id<>child.id`, ws)
			fx.Exec(b, `UPDATE issue SET archived_at=now() WHERE workspace_id=$1
				AND ((number-1)/4)%100 < $2`, ws, archivedBranches)
			fx.Exec(b, "ANALYZE issue")
			query := childIssueProgressAuthorizedSQL(true, "SELECT unnest($3::text[])")
			for _, scenario := range []struct{ name, sql string }{
				{"all_hierarchy", allHierarchyProgressReference(b, query)},
				{"active_branches", query},
			} {
				b.Run(scenario.name, func(b *testing.B) {
					var encoded []byte
					if err := testPool.QueryRow(b.Context(), "EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) "+scenario.sql, ws, reader, []string{}).Scan(&encoded); err != nil {
						b.Fatal(err)
					}
					type planNode struct {
						Subplan string     `json:"Subplan Name"`
						Rows    int        `json:"Actual Rows"`
						Hits    int        `json:"Shared Hit Blocks"`
						Plans   []planNode `json:"Plans"`
					}
					var plans []struct {
						ExecutionMS float64  `json:"Execution Time"`
						Plan        planNode `json:"Plan"`
					}
					if err := json.Unmarshal(encoded, &plans); err != nil || len(plans) != 1 {
						b.Fatalf("decode progress plan: count=%d err=%v", len(plans), err)
					}
					var walk func(planNode)
					walk = func(node planNode) {
						if node.Subplan == "CTE issue_auth_candidates" || node.Subplan == "CTE issue_auth_base" {
							b.Logf("%s rows=%d hits=%d", node.Subplan, node.Rows, node.Hits)
						}
						for _, child := range node.Plans {
							walk(child)
						}
					}
					walk(plans[0].Plan)
					b.Logf("execution_ms=%.3f shared_hits=%d", plans[0].ExecutionMS, plans[0].Plan.Hits)
					read := func() {
						rows, err := testPool.Query(b.Context(), scenario.sql, ws, reader, []string{})
						if err != nil {
							b.Fatal(err)
						}
						for rows.Next() {
						}
						if err := rows.Err(); err != nil {
							b.Fatal(err)
						}
						rows.Close()
					}
					for range 10 {
						read()
					}
					b.ResetTimer()
					for b.Loop() {
						read()
					}
				})
			}
		})
	}
}
