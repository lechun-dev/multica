package handler

import (
	"context"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/projectauth"
)

func TestIssueVisibilityBaseCandidatesContainEachParentOnce(t *testing.T) {
	ws := dbfx.Workspace(t, "Parent candidates", "parent-candidate-deduplication")
	fx := testutil.New(testPool, ws, testUserID)
	parent := fx.Issue(t, "Visible parent")
	archived := fx.Issue(t, "Archived parent", testutil.Cols{"archived_at": testutil.Raw("now()")})
	for _, id := range []string{parent, archived} {
		for range 3 {
			fx.Issue(t, "Child", testutil.Cols{"parent_issue_id": id})
		}
	}
	for _, mode := range []issueVisibilityCandidateMode{listCandidateIDs, explicitBatchRows, positionListCandidates} {
		ctes := issueVisibilityDefs("$1", "$2", true, "i.archived_at IS NULL", userOrganizationIDsSQL("$1", "$2"), mode)
		var total, distinct, parents int
		fx.QueryRow(t, "WITH "+ctes+`SELECT count(*), count(DISTINCT id),
			count(*) FILTER (WHERE id IN ($3::uuid, $4::uuid)) FROM issue_auth_base_candidates`,
			ws, testUserID, parent, archived).Scan(&total, &distinct, &parents)
		if total != 8 || distinct != 8 || parents != 2 {
			t.Fatalf("mode=%d base rows=%d unique=%d parents=%d, want 8/8/2", mode, total, distinct, parents)
		}
	}
}

// 2026-09-14 coder(lq): Compare materialized reads with the standalone policy,
// then exercise HTTP pagination and revocation on the same isolated fixture.
func TestIssueVisibilityCTEsMatchStandalonePolicy(t *testing.T) {
	ws := dbfx.Workspace(t, "Visibility SQL", "visibility-sql")
	user := dbfx.User(t, "Visibility reader", "visibility-sql@example.test")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(t, ws, user, "member")
	fx.Member(t, ws, testUserID, "owner")
	project := fx.Project(t, "Shared project")
	privateProject := fx.Project(t, "Task shares only")
	creatorProject := fx.Project(t, "Creator fallback", testutil.Cols{"created_by": user})
	parent := fx.Issue(t, "Parent", testutil.Cols{"project_id": project})
	privateParent := fx.Issue(t, "Private parent", testutil.Cols{"project_id": privateProject})
	fx.Issue(t, "Done child", testutil.Cols{"project_id": project, "parent_issue_id": parent, "status": "done"})
	fx.Issue(t, "Archived child", testutil.Cols{"project_id": project, "parent_issue_id": parent, "status": "cancelled", "archived_at": testutil.Raw("now()")})
	fx.Issue(t, "Hidden child", testutil.Cols{"project_id": privateProject, "parent_issue_id": parent})
	fx.Issue(t, "Visible child hidden parent", testutil.Cols{"project_id": project, "parent_issue_id": privateParent})
	fx.Issue(t, "Task creator", testutil.Cols{"project_id": privateProject, "creator_id": user})
	fx.Issue(t, "Project creator", testutil.Cols{"project_id": creatorProject})
	fx.Issue(t, "Projectless assignee", testutil.Cols{"assignee_type": "member", "assignee_id": user})
	sharedTask := fx.Issue(t, "Direct share", testutil.Cols{"project_id": privateProject, "parent_issue_id": parent})
	roleTask := fx.Issue(t, "Task role", testutil.Cols{"project_id": privateProject, "parent_issue_id": parent})
	projectless := fx.Issue(t, "Projectless share", testutil.Cols{"parent_issue_id": parent})
	org := fx.Insert(t, "projectauth_organizations", testutil.Cols{"workspace_id": ws, "provider": "test", "external_id": "parent"})
	childOrg := fx.Insert(t, "projectauth_organizations", testutil.Cols{"workspace_id": ws, "provider": "test", "external_id": "child", "parent_id": org})
	fx.InsertNoID(t, "projectauth_organization_members", testutil.Cols{"workspace_id": ws, "organization_id": childOrg, "user_id": user}, "workspace_id = $1 AND user_id = $2", ws, user)
	grant := func(projectID string, issueID any, subjectType, subjectID string, extra testutil.Cols) {
		cols := testutil.Cols{"workspace_id": ws, "project_id": projectID, "issue_id": issueID, "subject_type": subjectType, "subject_id": subjectID}
		for key, value := range extra {
			cols[key] = value
		}
		fx.Insert(t, "projectauth_access_grants", cols)
	}
	grant(project, nil, "organization", org, testutil.Cols{"role_key": "viewer"})
	grant(privateProject, sharedTask, "user", user, testutil.Cols{"permission": "project.view"})
	grant(privateProject, roleTask, "user", user, testutil.Cols{"role_key": "task-only"})
	grant(privateProject, roleTask, "role", "task-only", testutil.Cols{"permission": "project.view"})
	// 2026-09-14 coder(lq): A sibling's role must not activate a project-wide grant.
	grant(privateProject, nil, "role", "task-only", testutil.Cols{"permission": "project.view"})
	fx.Insert(t, "projectauth_issue_access_grants", testutil.Cols{"workspace_id": ws, "issue_id": projectless, "subject_type": "everyone", "subject_id": ws, "role_key": "viewer"})

	check := func(t *testing.T, reader string, includeOwned bool) {
		t.Helper()
		old := "SELECT i.id FROM issue i WHERE i.workspace_id = $1 AND " + issueProjectVisibilityPredicateWithWorkspaceScope("i", "$1", "$2", includeOwned)
		ctes := issueVisibilityCTEs("$1", "$2", includeOwned)
		difference := ctes + fmt.Sprintf(`SELECT count(*) FROM (
			((%s) EXCEPT ALL (SELECT id FROM issue_auth_visible))
			UNION ALL
			((SELECT id FROM issue_auth_visible) EXCEPT ALL (%s))
		) differences`, old, old)
		if n := fx.Count(t, difference, ws, reader); n != 0 {
			t.Fatalf("materialized visibility differs by %d rows", n)
		}
		// 2026-10-09 coder(lq): Bound organization IDs must preserve the same
		// policy under ancestry cycles, disabled parents and empty role overrides.
		organizations, err := (&projectAuthRepository{db: testPool}).listUserOrganizations(context.Background(), ws, reader)
		if err != nil {
			t.Fatal(err)
		}
		bound := "WITH " + issueVisibilityCandidateCTEDefsWithOrganizations("$1", "$2", includeOwned, "TRUE", "SELECT unnest($3::text[])")
		boundDifference := strings.Replace(difference, ctes, bound, 1)
		if n := fx.Count(t, boundDifference, ws, reader, organizations); n != 0 {
			t.Fatalf("bound organization visibility differs by %d rows", n)
		}
		oldProgress := fmt.Sprintf(`SELECT i.parent_issue_id, count(*)::bigint total,
			count(*) FILTER (WHERE issue_effective_status(i.workspace_id, i.status) IN ('done', 'cancelled'))::bigint done
			FROM issue i JOIN issue p ON p.id = i.parent_issue_id AND p.workspace_id = i.workspace_id
			WHERE i.workspace_id = $1 AND i.archived_at IS NULL AND %s AND %s GROUP BY i.parent_issue_id`,
			issueProjectVisibilityPredicateWithWorkspaceScope("i", "$1", "$2", includeOwned),
			issueProjectVisibilityPredicateWithWorkspaceScope("p", "$1", "$2", includeOwned))
		var before, after []byte
		fx.QueryRow(t, "SELECT COALESCE(jsonb_agg(row ORDER BY parent_issue_id), '[]') FROM ("+oldProgress+") row", ws, reader).Scan(&before)
		fx.QueryRow(t, "SELECT COALESCE(jsonb_agg(row ORDER BY parent_issue_id), '[]') FROM ("+childIssueProgressAuthorizedSQL(includeOwned)+") row", ws, reader).Scan(&after)
		if !reflect.DeepEqual(before, after) {
			t.Fatalf("progress mismatch: old=%s new=%s", before, after)
		}
	}
	for _, bypass := range []string{"true", "false"} {
		t.Run("owner-bypass-"+bypass, func(t *testing.T) {
			t.Setenv("PROJECT_OWNER_BYPASS_ENABLED", bypass)
			for _, reader := range []string{user, testUserID} {
				for _, includeOwned := range []bool{true, false} {
					check(t, reader, includeOwned)
				}
			}
		})
	}
	t.Setenv("PROJECT_OWNER_BYPASS_ENABLED", "false")
	previous := testHandler.ProjectAuth
	testHandler.ProjectAuth = projectauth.New(newProjectAuthRepository(testPool), true)
	t.Cleanup(func() { testHandler.ProjectAuth = previous })
	var expected int
	fx.QueryRow(t, issueVisibilityCTEs("$1", "$2", true)+`SELECT count(*) FROM issue i
		WHERE i.id IN (SELECT id FROM issue_auth_visible) AND i.archived_at IS NULL`, ws, user).Scan(&expected)
	for _, offset := range []int{0, 1, expected + 10} {
		for _, sort := range []string{"position", "status"} {
			req := newRequestAs(user, http.MethodGet, fmt.Sprintf("/api/issues?limit=1&offset=%d&sort=%s", offset, sort), nil)
			req.Header.Set("X-Workspace-ID", ws)
			response := testutil.Call(t, testHandler.ListIssues, req).Want(http.StatusOK).Map()
			if response["total"] != float64(expected) {
				t.Fatalf("sort=%s offset=%d total=%v want %d", sort, offset, response["total"], expected)
			}
		}
	}
	// 2026-12-04 coder(lq): An uncounted page uses the independent full-row
	// plan. Compare complete payloads, including ties and empty offsets.
	fx.Exec(t, "UPDATE issue SET position=0, created_at='2026-01-01T00:00:00Z' WHERE workspace_id=$1", ws)
	comparePages := func() {
		t.Helper()
		for _, filter := range []string{"", "&project_id=" + privateProject} {
			for _, offset := range []int{0, 2, expected + 10} {
				var pages [2]struct {
					Issues []IssueResponse `json:"issues"`
					Total  int             `json:"total"`
				}
				for i, count := range []bool{true, false} {
					path := fmt.Sprintf("/api/issues?limit=2&offset=%d&include_total=%t%s", offset, count, filter)
					req := newRequestAs(user, http.MethodGet, path, nil)
					req.Header.Set("X-Workspace-ID", ws)
					testutil.Call(t, testHandler.ListIssues, req).Want(http.StatusOK).JSON(&pages[i])
				}
				if !reflect.DeepEqual(pages[0].Issues, pages[1].Issues) || pages[1].Total != 0 {
					t.Fatalf("count changed page payload or order: offset=%d filter=%s", offset, filter)
				}
			}
		}
	}
	comparePages()
	check(t, user, true)
	fx.Exec(t, "UPDATE projectauth_organizations SET parent_id = $1 WHERE id = $2", childOrg, org)
	check(t, user, true)
	fx.Exec(t, "UPDATE projectauth_organizations SET status = 'disabled' WHERE id = $1", org)
	comparePages()
	check(t, user, true)
	// 2026-09-14 coder(lq): An empty role must disable the missing-role fallback.
	fx.Insert(t, "project_permission_roles", testutil.Cols{"workspace_id": ws, "role_key": "viewer", "name": "No view"})
	check(t, user, true)
	fx.Exec(t, "DELETE FROM projectauth_access_grants WHERE workspace_id = $1 AND subject_type = 'user'", ws)
	check(t, user, true)
	fx.Exec(t, "DELETE FROM member WHERE workspace_id = $1 AND user_id = $2", ws, user)
	check(t, user, true)
}

// 2026-10-09 coder(lq): Narrow lists must retain archived/cross-project parents,
// exclude grandparent-only access, and reflect expiry/revocation immediately.
func TestIssueVisibilityCandidatesPreserveDirectParentBase(t *testing.T) {
	t.Setenv("PROJECT_OWNER_BYPASS_ENABLED", "false")
	ws := dbfx.Workspace(t, "Scoped visibility", "scoped-visibility")
	reader := dbfx.User(t, "Scoped reader", "scoped-reader@example.test")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(t, ws, reader, "member")
	shared := fx.Project(t, "Parent project")
	private := fx.Project(t, "Child project")
	parent := fx.Issue(t, "Archived parent", testutil.Cols{"project_id": shared, "archived_at": testutil.Raw("now()")})
	child := fx.Issue(t, "Restricted cross-project child", testutil.Cols{"project_id": private, "parent_issue_id": parent})
	grandchild := fx.Issue(t, "Grandchild", testutil.Cols{"project_id": private, "parent_issue_id": child})
	fx.InsertNoID(t, "projectauth_issue_policies", testutil.Cols{"workspace_id": ws, "issue_id": child, "project_access_mode": "restricted"}, "workspace_id=$1 AND issue_id=$2", ws, child)
	grant := fx.Insert(t, "projectauth_access_grants", testutil.Cols{"workspace_id": ws, "project_id": shared, "issue_id": parent, "subject_type": "user", "subject_id": reader, "role_key": "viewer"})
	foreign := dbfx.Issue(t, "Foreign assigned issue", testutil.Cols{"assignee_type": "member", "assignee_id": reader})
	h := &Handler{DB: testPool, ProjectAuth: projectauth.New(newProjectAuthRepository(testPool), true)}
	batch := []pgtype.UUID{parseUUID(child), parseUUID(child), parseUUID(grandchild), parseUUID(parent), parseUUID(foreign)}
	candidateWhere := "i.archived_at IS NULL AND i.project_id = $3::uuid"
	check := func(want int) {
		t.Helper()
		got, err := h.visibleIssueIDsByProjectPermissionWithWorkspaceScope(context.Background(), parseUUID(ws), parseUUID(reader), batch, true)
		if err != nil {
			t.Fatal(err)
		}
		_, parentVisible := got[parseUUID(parent)]
		_, childVisible := got[parseUUID(child)]
		if len(got) != 2*want || parentVisible != (want == 1) || childVisible != (want == 1) {
			t.Fatalf("batch visibility: parent=%t child=%t count=%d, want parent and child visible=%t", parentVisible, childVisible, len(got), want == 1)
		}
		ctes := "WITH " + issueVisibilityCandidateCTEDefs("$1", "$2", true, candidateWhere)
		standalone := "SELECT i.id FROM issue i WHERE i.workspace_id=$1 AND " + candidateWhere + " AND " + issueProjectVisibilityPredicate("i", "$1", "$2")
		if diff := fx.Count(t, ctes+`SELECT count(*) FROM (
			((SELECT id FROM issue_auth_visible) EXCEPT ALL (`+standalone+`))
			UNION ALL ((`+standalone+`) EXCEPT ALL (SELECT id FROM issue_auth_visible))
		) delta`, ws, reader, private); diff != 0 {
			t.Fatalf("scoped and standalone policies differ by %d rows", diff)
		}
		if got := fx.Count(t, ctes+"SELECT count(*) FROM issue_auth_visible", ws, reader, private); got != want {
			t.Fatalf("visible count=%d want=%d", got, want)
		}
		if got := fx.Count(t, "SELECT COALESCE(sum(total), 0) FROM ("+childIssueProgressAuthorizedSQL(true)+") progress", ws, reader); got != want {
			t.Fatalf("active child must retain its archived parent's ACL source: total=%d want=%d", got, want)
		}
		if got := fx.Count(t, ctes+"SELECT count(*) FROM issue_auth_visible WHERE id = $4", ws, reader, private, grandchild); got != 0 {
			t.Fatal("grandparent-only access propagated to grandchild")
		}
		if got := fx.Count(t, ctes+"SELECT count(*) FROM issue_auth_candidates", ws, reader, private); got != 2 {
			t.Fatalf("candidate scope contains %d tasks, want 2", got)
		}
	}
	check(1)
	fx.InsertNoID(t, "projectauth_grant_constraints", testutil.Cols{"workspace_id": ws, "grant_id": grant, "expires_at": testutil.Raw("now() - interval '1 minute'")}, "workspace_id=$1 AND grant_id=$2", ws, grant)
	check(0)
	fx.Exec(t, "DELETE FROM projectauth_grant_constraints WHERE grant_id=$1", grant)
	check(1)
	fx.Exec(t, "DELETE FROM projectauth_access_grants WHERE id=$1", grant)
	check(0)
}

func TestIssueVisibilityCandidateSources(t *testing.T) {
	// 2026-12-10 coder(lq): Lists and ID batches reuse their candidate ACL
	// inputs, including the requested tasks and their direct parents.
	const ids = "i.id = ANY($2::uuid[])"
	list := issueVisibilityCandidateCTEDefs("$1", "$3", true, ids)
	batch := issueVisibilityIDBatchCTEDefs(true)
	for _, tt := range []struct{ name, sql, source string }{
		{"list", list, "issue_auth_base_candidates"},
		{"explicit batch", batch, "issue_auth_base_candidates"},
	} {
		if !strings.Contains(tt.sql, "FROM "+tt.source+" visible_issue") || !strings.Contains(tt.sql, ids) {
			t.Errorf("%s did not use the intended candidate source and ID filter", tt.name)
		}
	}
}

func TestTerminalIssueStatusSetMatchesEffectiveStatus(t *testing.T) {
	ws := dbfx.Workspace(t, "Status SQL", "status-sql")
	fx := testutil.New(testPool, ws, testUserID)
	for _, pair := range [][2]string{{"done", "todo"}, {"todo", "done"}, {"custom_done", "done"}, {"custom_cancelled", "cancelled"}, {"custom_active", "in_progress"}} {
		fx.Insert(t, "issue_status", testutil.Cols{"workspace_id": ws, "key": pair[0], "name": pair[0], "category": pair[1], "color": "#000000", "position": 0})
	}
	query := fmt.Sprintf(`SELECT count(*) FROM (
		VALUES ('backlog'), ('todo'), ('in_progress'), ('in_review'), ('done'), ('blocked'), ('cancelled'),
		('custom_done'), ('custom_cancelled'), ('custom_active'), ('unknown')
	) statuses(status)
	WHERE (issue_effective_status($1, status) IN ('done', 'cancelled'))
	IS DISTINCT FROM (status IN (%s))`, terminalIssueStatusSetSQL("$1"))
	if n := fx.Count(t, query, ws); n != 0 {
		t.Fatalf("terminal status set differs for %d keys", n)
	}
}

// 2026-09-14 coder(lq): Synthetic baseline sized like the reported incident.
// Run only against a disposable test database; no production records are used.
func BenchmarkIssueVisibilitySQL(b *testing.B) {
	for _, projects := range []int{1, 10} {
		b.Run(fmt.Sprintf("projects_%d", projects), func(b *testing.B) {
			benchmarkIssueVisibilitySQL(b, projects)
		})
	}
}

func benchmarkIssueVisibilitySQL(b *testing.B, projectCount int) {
	b.Setenv("PROJECT_OWNER_BYPASS_ENABLED", "false")
	ws := dbfx.Workspace(b, "Visibility benchmark", "visibility-benchmark")
	user := dbfx.User(b, "Benchmark reader", "visibility-benchmark@example.test")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(b, ws, user, "member")
	projects := make([]string, projectCount)
	for i := range projects {
		projects[i] = fx.Project(b, fmt.Sprintf("Benchmark project %d", i))
	}
	project := projects[0]
	parent := fx.Issue(b, "Parent", testutil.Cols{"project_id": project})
	org := fx.Insert(b, "projectauth_organizations", testutil.Cols{"workspace_id": ws, "provider": "test", "external_id": "benchmark"})
	fx.InsertNoID(b, "projectauth_organization_members", testutil.Cols{"workspace_id": ws, "organization_id": org, "user_id": user}, "workspace_id = $1", ws)
	fx.Exec(b, `INSERT INTO issue (workspace_id, project_id, parent_issue_id, title, status, priority, creator_type, creator_id, number, position)
		SELECT $1, ($2::uuid[])[1 + (n - 1) % cardinality($2::uuid[])], $3, 'Child ' || n, CASE WHEN n % 2 = 0 THEN 'done' ELSE 'todo' END,
		'none', 'member', $4, n + 1, n FROM generate_series(1, 700) n`, ws, projects, parent, testUserID)
	fx.Cleanup(b, "DELETE FROM issue WHERE workspace_id = $1 AND parent_issue_id = $2", ws, parent)
	fx.Exec(b, `INSERT INTO projectauth_access_grants (workspace_id, project_id, subject_type, subject_id, role_key)
		SELECT $1, ($2::uuid[])[1 + (n - 1) % cardinality($2::uuid[])], 'organization',
		CASE WHEN n > 1300 - cardinality($2::uuid[]) THEN $3 ELSE gen_random_uuid()::text END, 'viewer'
		FROM generate_series(1, 1300) n`, ws, projects, org)
	fx.Cleanup(b, "DELETE FROM projectauth_access_grants WHERE workspace_id = $1", ws)
	fx.Exec(b, "ANALYZE issue")
	fx.Exec(b, "ANALYZE projectauth_access_grants")
	b.Run("batch_32", func(b *testing.B) {
		var batch []pgtype.UUID
		if err := testPool.QueryRow(context.Background(), "SELECT array_agg(id ORDER BY number) FROM issue WHERE workspace_id = $1 AND number BETWEEN 2 AND 33", ws).Scan(&batch); err != nil || len(batch) != 32 {
			b.Fatalf("build candidate batch: got %d IDs, err=%v", len(batch), err)
		}
		h := &Handler{DB: testPool, ProjectAuth: projectauth.New(newProjectAuthRepository(testPool), true)}
		workspaceID, userID := parseUUID(ws), parseUUID(user)
		check := func() {
			visible, err := h.visibleIssueIDsByProjectPermissionWithWorkspaceScope(context.Background(), workspaceID, userID, batch, true)
			if err != nil || len(visible) != len(batch) {
				b.Fatalf("visible=%d want=%d err=%v", len(visible), len(batch), err)
			}
		}
		for range 10 {
			check()
		}
		for b.Loop() {
			check()
		}
	})
	predicate := issueProjectVisibilityPredicateWithWorkspaceScope("i", "$1", "$2", true)
	oldProgress := fmt.Sprintf(`SELECT i.parent_issue_id, count(*) total,
		count(*) FILTER (WHERE issue_effective_status(i.workspace_id, i.status) IN ('done', 'cancelled')) done
		FROM issue i JOIN issue p ON p.id = i.parent_issue_id AND p.workspace_id = i.workspace_id
		WHERE i.workspace_id = $1 AND %s AND %s GROUP BY i.parent_issue_id`, predicate,
		issueProjectVisibilityPredicateWithWorkspaceScope("p", "$1", "$2", true))
	// 2026-10-09 coder(lq): Retain the released full-workspace CTE plan as a
	// benchmark baseline, separate from the older inline-policy reference.
	legacyCTEs := fmt.Sprintf(`WITH issue_auth_organizations(organization_id) AS MATERIALIZED (%s),
		issue_auth_projects AS MATERIALIZED (
		 SELECT visible_project.id FROM project visible_project WHERE visible_project.workspace_id=$1 AND %s
		), issue_auth_visible AS MATERIALIZED (
		 SELECT visible_issue.id FROM issue visible_issue WHERE visible_issue.workspace_id=$1 AND %s
		) `, userOrganizationIDsSQL("$1", "$2"),
		(issueVisibilitySQL{materialized: true}).projectAccess("visible_project.id", "$1", "$2"),
		(issueVisibilitySQL{materialized: true, projectsMaterialized: true}).predicate("visible_issue", "$1", "$2", true))

	for _, scenario := range []struct{ name, sql string }{
		{"count_released", legacyCTEs + "SELECT count(*) FROM issue_auth_visible"},
		{"selective_released", legacyCTEs + "SELECT count(*) FROM issue_auth_visible WHERE id=$3"},
		{"count_before", "SELECT count(*) FROM issue i WHERE i.workspace_id = $1 AND " + predicate},
		{"count_after", issueVisibilityCTEs("$1", "$2", true) + "SELECT count(*) FROM issue i WHERE i.workspace_id = $1 AND i.id IN (SELECT id FROM issue_auth_visible)"},
		{"progress_before", "SELECT COALESCE(sum(total) + sum(done), 0)::bigint FROM (" + oldProgress + ") progress"},
		{"progress_after", "SELECT COALESCE(sum(total) + sum(done), 0)::bigint FROM (" + childIssueProgressAuthorizedSQL(true) + ") progress"},
		{"selective_before", "SELECT count(*) FROM issue i WHERE i.workspace_id = $1 AND i.id = $3 AND " + predicate},
		{"selective_after", "WITH " + issueVisibilityCandidateCTEDefs("$1", "$2", true, "i.id = $3") + "SELECT count(*) FROM issue i WHERE i.workspace_id = $1 AND i.id = $3 AND i.id IN (SELECT id FROM issue_auth_visible)"},
	} {
		b.Run(scenario.name, func(b *testing.B) {
			args := []any{ws, user}
			if scenario.name == "selective_before" || scenario.name == "selective_after" || scenario.name == "selective_released" {
				args = append(args, parent)
			}
			// 2026-09-14 coder(lq): Warm both plans past pgx/Postgres preparation
			// thresholds so repeated samples do not compare different plan modes.
			for range 10 {
				var count int
				if err := testPool.QueryRow(context.Background(), scenario.sql, args...).Scan(&count); err != nil {
					b.Fatal(err)
				}
			}
			for b.Loop() {
				var count int
				if err := testPool.QueryRow(context.Background(), scenario.sql, args...).Scan(&count); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
	b.Run("position_page", func(b *testing.B) {
		const filter = "i.workspace_id = $1 AND i.archived_at IS NULL"
		const visible = filter + " AND i.id IN (SELECT id FROM issue_auth_visible)"
		const order = "i.position ASC, i.created_at DESC, i.id DESC"
		for _, plan := range []struct {
			name   string
			narrow bool
		}{{"wide", false}, {"narrow", true}} {
			b.Run(plan.name, func(b *testing.B) {
				mode := listCandidateIDs
				if plan.narrow {
					mode = positionListCandidates
				}
				ctes := "WITH " + issueVisibilityDefs("$1", "$2", true, filter, userOrganizationIDsSQL("$1", "$2"), mode)
				sql := issueListPageSQL(ctes, visible, order, "$3", "$4", true, plan.narrow)
				read := func() {
					rows, err := testPool.Query(b.Context(), sql, ws, user, 50, 0)
					if err != nil {
						b.Fatal(err)
					}
					n := 0
					for rows.Next() {
						n++
					}
					if err := rows.Err(); err != nil || n != 50 {
						b.Fatalf("rows=%d err=%v", n, err)
					}
				}
				for range 10 {
					read()
				}
				for b.Loop() {
					read()
				}
			})
		}
	})
}

func TestIssueMaterializedVisibilityDoesNotReloadEachIssue(t *testing.T) {
	for _, mode := range []issueVisibilityCandidateMode{listCandidateIDs, explicitBatchRows, positionListCandidates} {
		sql := issueVisibilityDefs("$1", "$2", true, "i.archived_at IS NULL", "SELECT unnest($3::text[])", mode)
		if strings.Contains(sql, "FROM issue direct_issue") {
			t.Errorf("mode %d reloads each candidate inside its direct-grant check", mode)
		}
	}
	// Standalone permission checks still resolve an issue from its ID.
	if !strings.Contains(issueDirectAccessPredicate("$3", "$1", "$2"), "FROM issue direct_issue") {
		t.Fatal("standalone checks must retain their workspace-scoped issue lookup")
	}
}
