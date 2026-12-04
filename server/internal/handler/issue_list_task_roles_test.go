package handler

import (
	"fmt"
	"net/http"
	"slices"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/projectauth"
)

func TestIssueListPositionPageTaskRoleCatalog(t *testing.T) {
	t.Setenv("PROJECT_OWNER_BYPASS_ENABLED", "false")
	ws := dbfx.Workspace(t, "Task roles", "list-task-role-catalog")
	reader := dbfx.User(t, "Task reader", "list-task-role-reader@example.test")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(t, ws, reader, "member")
	project := fx.Project(t, "Private")
	parent := fx.Issue(t, "Project task", testutil.Cols{"project_id": project, "position": 1})
	standalone := fx.Issue(t, "Projectless", testutil.Cols{"position": 2})
	child := fx.Issue(t, "Inherited", testutil.Cols{"parent_issue_id": parent, "position": 3})
	fx.Issue(t, "Grandchild", testutil.Cols{"parent_issue_id": child, "position": 4})
	grant := fx.Insert(t, "projectauth_access_grants", testutil.Cols{"workspace_id": ws, "project_id": project, "issue_id": parent, "subject_type": "user", "subject_id": reader, "role_key": "viewer"})
	fx.Insert(t, "projectauth_issue_access_grants", testutil.Cols{"workspace_id": ws, "issue_id": standalone, "subject_type": "user", "subject_id": reader, "role_key": "custom"})

	defineRole := func(workspace, key string) string {
		return fx.Insert(t, "projectauth_task_roles", testutil.Cols{"workspace_id": workspace, "role_key": key, "name": key})
	}
	allowView := func(id string) {
		fx.InsertNoID(t, "projectauth_task_role_permissions", testutil.Cols{"role_id": id, "permission": "project.view"}, "role_id=$1", id)
	}
	other := dbfx.Workspace(t, "Other task roles", "other-task-role-catalog")
	allowView(defineRole(other, "custom"))
	defineRole(other, "viewer")
	// 2026-12-04 coder(lq): Identically named project or foreign task roles
	// must neither suppress a missing built-in nor authorize a custom grant.
	fx.Insert(t, "project_permission_roles", testutil.Cols{"workspace_id": ws, "role_key": "viewer", "name": "Project viewer"})
	h := *testHandler
	h.ProjectAuth = projectauth.New(newProjectAuthRepository(testPool), true)
	check := func(want ...string) {
		t.Helper()
		for offset := 0; offset <= len(want); offset++ {
			req := newRequestAs(reader, http.MethodGet, fmt.Sprintf("/api/issues?limit=1&offset=%d", offset), nil)
			req.Header.Set("X-Workspace-ID", ws)
			var page struct {
				Issues []IssueResponse
				Total  int
			}
			testutil.Call(t, h.ListIssues, req).Want(http.StatusOK).JSON(&page)
			ids := make([]string, len(page.Issues))
			for i, issue := range page.Issues {
				ids[i] = issue.ID
			}
			if page.Total != len(want) || !slices.Equal(ids, want[offset:min(offset+1, len(want))]) {
				t.Fatalf("offset %d: total=%d IDs=%v, want ordered IDs %v", offset, page.Total, ids, want)
			}
		}
	}
	check(parent, child)
	viewer := defineRole(ws, "viewer")
	check()
	custom := defineRole(ws, "custom")
	allowView(custom)
	check(standalone)
	allowView(viewer)
	check(parent, standalone, child)
	fx.InsertNoID(t, "projectauth_grant_constraints", testutil.Cols{"workspace_id": ws, "grant_id": grant, "expires_at": testutil.Raw("now() - interval '1 minute'")}, "workspace_id=$1 AND grant_id=$2", ws, grant)
	check(standalone)
	fx.Exec(t, "DELETE FROM projectauth_task_role_permissions WHERE role_id=$1 AND permission='project.view'", custom)
	check()
}

// 2026-12-04 coder(lq): Project-wide grants alone do not exercise repeated
// task-role checks. Give both project and projectless tasks direct role grants.
func BenchmarkIssueListDirectTaskRoles(b *testing.B) {
	b.Setenv("PROJECT_OWNER_BYPASS_ENABLED", "false")
	ws := dbfx.Workspace(b, "Role benchmark", "task-role-bench")
	reader := dbfx.User(b, "Role benchmark reader", "role-bench@example.test")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(b, ws, reader, "member")
	project := fx.Project(b, "Private benchmark project")
	fx.Exec(b, `INSERT INTO issue(workspace_id, project_id, title, status, priority, creator_type, creator_id, number, position)
		SELECT $1, CASE WHEN n % 2 = 0 THEN $2::uuid END, 'Task ' || n, 'todo', 'none', 'member', $3, n, n
		FROM generate_series(1,1200) n`, ws, project, testUserID)
	fx.Cleanup(b, "DELETE FROM issue WHERE workspace_id=$1", ws)
	fx.Exec(b, `INSERT INTO projectauth_task_roles(workspace_id, role_key, name)
		SELECT $1, 'r' || n, 'Role ' || n FROM generate_series(1,40) n`, ws)
	fx.Cleanup(b, "DELETE FROM projectauth_task_roles WHERE workspace_id=$1", ws)
	fx.Exec(b, `INSERT INTO projectauth_task_role_permissions(role_id, permission)
		SELECT id, 'project.view' FROM projectauth_task_roles WHERE workspace_id=$1 AND substr(role_key,2)::int <= 30`, ws)
	fx.Cleanup(b, `DELETE FROM projectauth_task_role_permissions WHERE role_id IN (SELECT id FROM projectauth_task_roles WHERE workspace_id=$1)`, ws)
	fx.Exec(b, `INSERT INTO projectauth_access_grants(workspace_id, project_id, issue_id, subject_type, subject_id, role_key)
		SELECT workspace_id, project_id, id, 'user', $2, 'r' || (1 + number % 40) FROM issue WHERE workspace_id=$1 AND project_id IS NOT NULL`, ws, reader)
	fx.Cleanup(b, "DELETE FROM projectauth_access_grants WHERE workspace_id=$1", ws)
	fx.Exec(b, `INSERT INTO projectauth_issue_access_grants(workspace_id, issue_id, subject_type, subject_id, role_key)
		SELECT workspace_id, id, 'user', $2, 'r' || (1 + number % 40) FROM issue WHERE workspace_id=$1 AND project_id IS NULL`, ws, reader)
	fx.Cleanup(b, "DELETE FROM projectauth_issue_access_grants WHERE workspace_id=$1", ws)
	for _, table := range []string{"issue", "projectauth_access_grants", "projectauth_issue_access_grants", "projectauth_task_roles", "projectauth_task_role_permissions"} {
		fx.Exec(b, "ANALYZE "+table)
	}
	const filter = "i.workspace_id = $1 AND i.archived_at IS NULL"
	ctes := "WITH " + issueVisibilityDefs("$1", "$2", true, filter, "SELECT unnest($3::text[])", positionListCandidates)
	sql := issueListPageSQL(ctes, filter+" AND i.id IN (SELECT id FROM issue_auth_visible)", "i.position ASC, i.created_at DESC, i.id DESC", "$4", "$5", true, true)
	read := func(b *testing.B) {
		rows, err := testPool.Query(b.Context(), sql, ws, reader, []string{}, 50, 0)
		if err != nil {
			b.Error(err)
			return
		}
		n := 0
		for rows.Next() {
			n++
		}
		if err := rows.Err(); err != nil || n != 50 {
			b.Errorf("rows=%d err=%v", n, err)
		}
	}
	for range 10 {
		read(b)
	}
	b.Run("serial", func(b *testing.B) {
		for b.Loop() {
			read(b)
		}
	})
	b.Run("parallel", func(b *testing.B) {
		b.RunParallel(func(pb *testing.PB) {
			for pb.Next() {
				read(b)
			}
		})
	})
}
