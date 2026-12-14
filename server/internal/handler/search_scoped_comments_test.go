package handler

import (
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func workspaceCommentSearchReference(query string) string {
	return strings.Replace(query, " AND c.issue_id IN (SELECT id FROM issue_auth_visible)", "", 1)
}

func TestSearchScopedCommentsPreserveRankingAndPagination(t *testing.T) {
	t.Setenv("PROJECT_OWNER_BYPASS_ENABLED", "false")
	ws := dbfx.Workspace(t, "Scoped search", "search-scoped-comments")
	reader := dbfx.User(t, "Search reader", "search-scoped-comments@example.test")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(t, ws, reader, "member")
	parent := fx.Issue(t, "Parent")
	child := fx.Issue(t, "Inherited", testutil.Cols{"parent_issue_id": parent})
	split := fx.Issue(t, "Split comments", testutil.Cols{"creator_id": reader})
	hidden := fx.Issue(t, "Hidden")
	archived := fx.Issue(t, "Archived", testutil.Cols{"creator_id": reader, "archived_at": testutil.Raw("now()")})
	closed := fx.Issue(t, "Closed", testutil.Cols{"creator_id": reader, "status": "done"})
	grant := fx.Insert(t, "projectauth_issue_access_grants", testutil.Cols{
		"workspace_id": ws, "issue_id": parent, "subject_type": "user", "subject_id": reader, "role_key": "viewer",
	})
	for _, id := range []string{parent, child, hidden, archived, closed} {
		fx.Comment(t, id, "needle alpha older", testutil.Cols{"created_at": testutil.Raw("now() - interval '2 minutes'")})
		fx.Comment(t, id, "needle alpha latest", testutil.Cols{"created_at": testutil.Raw("now() - interval '1 minute'")})
	}
	fx.Comment(t, split, "needle")
	fx.Comment(t, split, "alpha")
	check := func(wantCount int) {
		t.Helper()
		for _, phrase := range []string{"needle", "needle alpha"} {
			query, args := buildSearchQueryWithWorkspaceScope(phrase, splitSearchTerms(phrase), 0, false, false, []string{"done", "cancelled"}, nil, reader, true)
			args[3] = ws
			args[len(args)-2], args[len(args)-1] = 50, 0
			got := runCandidateSearchForParity(t, query, args)
			if len(got) != wantCount {
				t.Fatalf("phrase=%q rows=%+v, want %d", phrase, got, wantCount)
			}
			// 2026-12-14 coder(lq): Removing only the input restriction recreates
			// the workspace-wide comment scan without duplicating ranking SQL.
			baseline := workspaceCommentSearchReference(query)
			if want := runCandidateSearchForParity(t, baseline, args); !reflect.DeepEqual(got, want) {
				t.Fatalf("phrase=%q scoped=%+v workspace-wide=%+v", phrase, got, want)
			}
			for _, row := range got {
				if row.id == split && phrase == "needle alpha" {
					if row.matchSource != "comment" || row.matchedCommentContent != "" {
						t.Fatalf("cross-comment match must not invent a snippet: %+v", row)
					}
				} else if row.matchedCommentContent == "" || row.matchSource != "comment" {
					t.Fatalf("missing comment match: %+v", row)
				}
			}
			for offset := 0; offset <= len(got); offset++ {
				args[len(args)-2], args[len(args)-1] = 1, offset
				page := runCandidateSearchForParity(t, query, args)
				if want := got[offset:min(offset+1, len(got))]; len(page) != len(want) || (len(want) > 0 && !reflect.DeepEqual(page, want)) {
					t.Fatalf("offset=%d page=%+v, want %+v", offset, page, want)
				}
			}
		}
	}
	check(3)
	fx.Exec(t, "DELETE FROM projectauth_issue_access_grants WHERE id=$1", grant)
	check(1)
}

// 2026-12-14 coder(lq): Compare both comment-input strategies on the same
// synthetic rows and warmed connections, for narrow and workspace-wide access.
func BenchmarkSearchScopedComments(b *testing.B) {
	b.Setenv("PROJECT_OWNER_BYPASS_ENABLED", "false")
	ws := dbfx.Workspace(b, "Search benchmark", "search-comments-benchmark")
	reader := dbfx.User(b, "Search benchmark reader", "search-comments-benchmark@example.test")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(b, ws, reader, "member")
	project := fx.Project(b, "Search benchmark")
	fx.Insert(b, "projectauth_access_grants", testutil.Cols{
		"workspace_id": ws, "project_id": project, "subject_type": "user", "subject_id": testUserID, "role_key": "viewer",
	})
	fx.Exec(b, `INSERT INTO issue(workspace_id, project_id, title, status, priority, creator_type, creator_id, number, position)
		SELECT $1, $2, 'Task ' || n, 'todo', 'none', 'member',
			CASE WHEN n % 10 = 0 THEN $3::uuid ELSE $4::uuid END, n, n
		FROM generate_series(1,1200) n`, ws, project, reader, testUserID)
	fx.Cleanup(b, "DELETE FROM issue WHERE workspace_id=$1", ws)
	fx.Exec(b, `INSERT INTO comment(workspace_id, issue_id, author_type, author_id, content, type)
		SELECT $1, i.id, 'member', $2,
			CASE WHEN n % 4 = 0 THEN 'needle alpha ' ELSE '' END || repeat('unrelated text ',120), 'comment'
		FROM issue i CROSS JOIN generate_series(1,8) n WHERE i.workspace_id=$1`, ws, testUserID)
	fx.Cleanup(b, "DELETE FROM comment WHERE workspace_id=$1", ws)
	fx.Exec(b, "ANALYZE issue")
	fx.Exec(b, "ANALYZE comment")
	for _, actor := range []struct{ name, id string }{{"narrow", reader}, {"broad", testUserID}} {
		query, args := buildSearchQueryWithWorkspaceScope("needle alpha", []string{"needle", "alpha"}, 0, false, true, nil, nil, actor.id, true)
		args[3] = ws
		args[len(args)-2], args[len(args)-1] = 50, 0
		for _, scoped := range []bool{false, true} {
			sql := query
			if !scoped {
				sql = workspaceCommentSearchReference(sql)
			}
			b.Run(fmt.Sprintf("%s/scoped_%t", actor.name, scoped), func(b *testing.B) {
				read := func() {
					rows, err := testPool.Query(b.Context(), sql, args...)
					if err != nil {
						b.Fatal(err)
					}
					count := 0
					for rows.Next() {
						count++
					}
					if err := rows.Err(); err != nil || count != 50 {
						b.Fatalf("rows=%d err=%v", count, err)
					}
					rows.Close()
				}
				for range 5 {
					read()
				}
				b.ResetTimer()
				for b.Loop() {
					read()
				}
			})
		}
	}
}
