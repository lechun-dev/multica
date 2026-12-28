package handler

import "fmt"

// 2026-09-14 coder(lq): The zero scope retains the standalone ACL predicates.
// Heavy reads reuse those same rules with statement-local materialized sets;
// standalone checks remain live; human list reads may bind cached organization IDs.
type issueVisibilitySQL struct {
	materialized          bool
	projectsMaterialized  bool
	taskRolesMaterialized bool
}

// 2026-09-20 coder(lq): The table reads (rows/groups/facets) already open their
// own WITH list, so they need the definitions without a second WITH keyword.
// Keep this as the single source of the visibility set and let issueVisibilityCTEs
// wrap it for the callers that own the whole statement.
func issueVisibilityCTEDefs(workspaceRef, userRef string, includeWorkspaceOwned bool) string {
	return issueVisibilityCandidateCTEDefs(workspaceRef, userRef, includeWorkspaceOwned, "TRUE")
}

// 2026-10-09 coder(lq): Filter candidates before ACL evaluation, then include
// their direct parents without the list filters. Cross-project and archived
// parents still contribute Base, but grandparent inheritance never propagates.
func issueVisibilityCandidateCTEDefs(workspaceRef, userRef string, includeWorkspaceOwned bool, candidateWhere string) string {
	return issueVisibilityCandidateCTEDefsWithOrganizations(workspaceRef, userRef, includeWorkspaceOwned, candidateWhere, userOrganizationIDsSQL(workspaceRef, userRef))
}

// 2026-10-09 coder(lq): Only the organization source varies for cached reads;
// grants, roles, membership and direct-parent inheritance retain the same SQL.
func issueVisibilityCandidateCTEDefsWithOrganizations(workspaceRef, userRef string, includeWorkspaceOwned bool, candidateWhere, organizationSQL string) string {
	return issueVisibilityDefs(workspaceRef, userRef, includeWorkspaceOwned, candidateWhere, organizationSQL, listCandidateIDs)
}

type issueVisibilityCandidateMode uint8

const (
	listCandidateIDs issueVisibilityCandidateMode = iota
	explicitBatchRows
	positionListCandidates
)

// 2026-12-10 coder(lq): Explicit batches share the same row-carrying ACL
// plan as lists, while keeping their requested IDs and parents bounded.
func issueVisibilityIDBatchCTEDefs(includeWorkspaceOwned bool) string {
	return issueVisibilityDefs("$1", "$3", includeWorkspaceOwned, "i.id = ANY($2::uuid[])", userOrganizationIDsSQL("$1", "$3"), explicitBatchRows)
}

func issueVisibilityDefs(workspaceRef, userRef string, includeWorkspaceOwned bool, candidateWhere, organizationSQL string, mode issueVisibilityCandidateMode) string {
	principals := issueVisibilitySQL{materialized: true}
	issues := issueVisibilitySQL{materialized: true, projectsMaterialized: true, taskRolesMaterialized: true}
	ownerClause := "FALSE"
	if includeWorkspaceOwned {
		ownerClause = fmt.Sprintf("(%s AND EXISTS (SELECT 1 FROM member m WHERE m.workspace_id = %s AND m.user_id = %s::uuid AND m.role = 'owner'))", workspaceOwnerBypassPredicate(workspaceRef), workspaceRef, userRef)
	}
	// 2026-12-10 coder(lq): Carry the narrow ACL inputs through the candidate
	// set so permission checks and project discovery do not reload every task.
	const aclCols = "i.id, i.parent_issue_id, i.workspace_id, i.project_id, i.creator_type, i.creator_id, i.assignee_type, i.assignee_id"
	candidateCols := aclCols
	visibleCols := "c.id"
	// 2026-12-09 coder(lq): Reuse task roles for every materialized read,
	// including progress and ID batches, not just counted position pages.
	// A defined role without view permission still masks its built-in default.
	taskRoleCTEs := fmt.Sprintf(`issue_auth_task_role_defs AS MATERIALIZED (
			SELECT r.role_key, p.role_id IS NOT NULL AS can_view
			FROM projectauth_task_roles r
			LEFT JOIN projectauth_task_role_permissions p ON p.role_id = r.id AND p.permission = 'project.view'
			WHERE r.workspace_id = %s
		), issue_auth_task_view_roles AS MATERIALIZED (
			SELECT role_key FROM issue_auth_task_role_defs WHERE can_view
			UNION ALL
			SELECT k FROM unnest(ARRAY[%s]::text[]) AS defaults(k)
			WHERE k NOT IN (SELECT role_key FROM issue_auth_task_role_defs)
		), `, workspaceRef, defaultTaskViewRolesSQL)
	if mode == positionListCandidates {
		candidateCols += ", i.position, i.created_at"
		visibleCols += ", c.position, c.created_at"
	}
	baseSource := "issue_auth_base_candidates"
	baseCandidateFilter := ""
	// 2026-12-14 coder(lq): Candidate IDs are unique already. Add only missing
	// direct parents instead of deduplicating every wide candidate row again.
	baseCTE := fmt.Sprintf(`, issue_auth_base_candidates AS MATERIALIZED (
  SELECT * FROM issue_auth_candidates
  UNION ALL
  SELECT %s FROM issue i
  WHERE i.workspace_id = %s AND i.id IN (SELECT parent_issue_id FROM issue_auth_candidates)
    AND NOT EXISTS (SELECT 1 FROM issue_auth_candidates c WHERE c.id = i.id)
 )`, candidateCols, workspaceRef)
	projectCandidateWhere := "visible_project.id IN (SELECT project_id FROM issue_auth_base_candidates)"
	if candidateWhere == "TRUE" {
		baseCTE = ""
		baseSource = "issue_auth_candidates"
		projectCandidateWhere = "TRUE"
	}
	return taskRoleCTEs + fmt.Sprintf(`issue_auth_organizations(organization_id) AS MATERIALIZED (
		%s
	), issue_auth_candidates AS MATERIALIZED (
		SELECT %s FROM issue i WHERE i.workspace_id = %s AND (%s)
	)%s, issue_auth_projects AS MATERIALIZED (
		SELECT visible_project.id FROM project visible_project
		WHERE visible_project.workspace_id = %s
		  AND (%s) AND %s
	), issue_auth_base AS MATERIALIZED (
		SELECT visible_issue.id FROM %s visible_issue
		WHERE visible_issue.workspace_id = %s%s AND %s
	), issue_auth_visible AS MATERIALIZED (
		SELECT %s FROM issue_auth_candidates c
		WHERE %s OR c.id IN (SELECT id FROM issue_auth_base)
		  OR c.parent_issue_id IN (SELECT id FROM issue_auth_base)
	)
	`, organizationSQL, candidateCols, workspaceRef, candidateWhere, baseCTE,
		workspaceRef, projectCandidateWhere, principals.projectAccess("visible_project.id", workspaceRef, userRef),
		baseSource, workspaceRef, baseCandidateFilter, issues.base("visible_issue", workspaceRef, userRef), visibleCols, ownerClause)
}

func issueVisibilityCTEs(workspaceRef, userRef string, includeWorkspaceOwned bool) string {
	return "WITH " + issueVisibilityCTEDefs(workspaceRef, userRef, includeWorkspaceOwned)
}

// 2026-09-14 coder(lq): Match issue_effective_status exactly: canonical keys
// take precedence over catalog overrides, and unknown keys stay nonterminal.
func terminalIssueStatusSetSQL(workspaceRef string) string {
	return fmt.Sprintf(`SELECT key FROM (VALUES ('done'), ('cancelled')) canonical(key)
		UNION
		SELECT key FROM issue_status
		WHERE workspace_id = %s AND category IN ('done', 'cancelled')
		  AND key NOT IN ('backlog', 'todo', 'in_progress', 'in_review', 'done', 'blocked', 'cancelled')`, workspaceRef)
}

// childIssueProgressVisibleIDsSQL is the cached-snapshot counterpart of
// childIssueProgressAuthorizedSQL. The viewer's full visible id set has
// already been computed (with the same ACL rules), so this only materializes
// those ids and applies the progress aggregation.
func childIssueProgressVisibleIDsSQL(idsRef string) string {
	return fmt.Sprintf(`WITH issue_auth_visible AS MATERIALIZED (
		SELECT unnest(%s::uuid[]) AS id
	)
	SELECT i.parent_issue_id,
		COUNT(*)::bigint AS total,
		COUNT(*) FILTER (WHERE i.status IN (%s))::bigint AS done
	FROM issue i
	JOIN issue_auth_visible child_visible ON child_visible.id = i.id
	JOIN issue_auth_visible parent_visible ON parent_visible.id = i.parent_issue_id
	WHERE i.workspace_id = $1
	  AND i.archived_at IS NULL
	GROUP BY i.parent_issue_id`, idsRef, terminalIssueStatusSetSQL("$1"))
}

func childIssueProgressAuthorizedSQL(includeWorkspaceOwned bool, organizationSource ...string) string {
	// 2026-12-14 coder(lq): Only active children contribute progress. Keep
	// their parents even when archived; the shared ACL builder also retains
	// those parents' own direct-parent Base without propagating ancestor access.
	candidateWhere := "(i.archived_at IS NULL AND i.parent_issue_id IS NOT NULL) OR i.id IN (SELECT child.parent_issue_id FROM issue child WHERE child.workspace_id = $1 AND child.archived_at IS NULL AND child.parent_issue_id IS NOT NULL)"
	organizationSQL := userOrganizationIDsSQL("$1", "$2")
	if len(organizationSource) > 0 {
		organizationSQL = organizationSource[0]
	}
	return "WITH " + issueVisibilityCandidateCTEDefsWithOrganizations("$1", "$2", includeWorkspaceOwned, candidateWhere, organizationSQL) + fmt.Sprintf(`
	SELECT i.parent_issue_id,
		COUNT(*)::bigint AS total,
		COUNT(*) FILTER (WHERE i.status IN (%s))::bigint AS done
	FROM issue i
	JOIN issue_auth_visible child_visible ON child_visible.id = i.id
	JOIN issue_auth_visible parent_visible ON parent_visible.id = i.parent_issue_id
	WHERE i.workspace_id = $1
	  AND i.archived_at IS NULL
	GROUP BY i.parent_issue_id`, terminalIssueStatusSetSQL("$1"))
}
