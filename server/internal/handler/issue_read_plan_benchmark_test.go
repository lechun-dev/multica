package handler

import (
	"encoding/json"
	"testing"
)

// 2026-12-10 coder(lq): Profile synthetic fixtures locally; never run an
// execution-plan benchmark against a deployed database.
func BenchmarkIssueReadPlan(b *testing.B) {
	ws, reader := newIssueTaskRoleBenchmark(b)
	fx := dbfx
	fx.Exec(b, `UPDATE issue child SET parent_issue_id=parent.id FROM issue parent
		WHERE child.workspace_id=$1 AND parent.workspace_id=$1
		AND parent.number=child.number-((child.number-1)%4) AND parent.id<>child.id`, ws)
	fx.Exec(b, "ANALYZE issue")
	const filter = "i.workspace_id=$1 AND i.archived_at IS NULL"
	for _, scenario := range []struct{ name, sql string }{
		{"list", issueListPageSQL("WITH "+issueVisibilityDefs("$1", "$2", true, filter, "SELECT unnest($3::text[])", positionListCandidates), filter, "i.position ASC, i.created_at DESC, i.id DESC", "$4", "$5", true, true)},
		{"progress", childIssueProgressAuthorizedSQL(true, "SELECT unnest($3::text[])")},
	} {
		b.Run(scenario.name, func(b *testing.B) {
			args := []any{ws, reader, []string{}}
			if scenario.name == "list" {
				args = append(args, 50, 0)
			}
			var encoded []byte
			if err := testPool.QueryRow(b.Context(), "EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) "+scenario.sql, args...).Scan(&encoded); err != nil {
				b.Fatal(err)
			}
			var plans []map[string]any
			if err := json.Unmarshal(encoded, &plans); err != nil {
				b.Fatal(err)
			}
			var walk func(map[string]any)
			walk = func(node map[string]any) {
				loops, _ := node["Actual Loops"].(float64)
				if loops > 100 || node["Parent Relationship"] == "InitPlan" {
					b.Logf("node=%v relation=%v cte=%v subplan=%v loops=%v rows=%v hits=%v", node["Node Type"], node["Relation Name"], node["CTE Name"], node["Subplan Name"], loops, node["Actual Rows"], node["Shared Hit Blocks"])
				}
				children, _ := node["Plans"].([]any)
				for _, child := range children {
					walk(child.(map[string]any))
				}
			}
			walk(plans[0]["Plan"].(map[string]any))
			b.Logf("planning_ms=%v execution_ms=%v", plans[0]["Planning Time"], plans[0]["Execution Time"])
			b.ResetTimer()
			for b.Loop() {
				rows, err := testPool.Query(b.Context(), scenario.sql, args...)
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
		})
	}
}
