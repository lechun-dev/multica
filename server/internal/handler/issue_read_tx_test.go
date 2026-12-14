package handler

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/projectauth"
)

func TestIssueReadJITIsTransactionLocal(t *testing.T) {
	ctx := context.Background()
	conn, err := testPool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	var before string
	if err := conn.QueryRow(ctx, "SHOW jit").Scan(&before); err != nil {
		t.Fatal(err)
	}
	h := &Handler{TxStarter: conn}
	for _, outcome := range []string{"commit", "rollback", "query_error", "cancel"} {
		t.Run(outcome, func(t *testing.T) {
			queryCtx, cancel := context.WithCancel(ctx)
			defer cancel()
			tx, err := h.beginIssueRead(queryCtx)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback(ctx)
			var jit, readOnly string
			if err := tx.QueryRow(ctx, "SELECT current_setting('jit'), current_setting('transaction_read_only')").Scan(&jit, &readOnly); err != nil || jit != "off" || readOnly != "on" {
				t.Fatalf("local settings: jit=%s read_only=%s error=%v", jit, readOnly, err)
			}
			switch outcome {
			case "commit":
				err = tx.Commit(ctx)
			case "query_error":
				if _, queryErr := tx.Exec(ctx, "SELECT 1/0"); queryErr == nil {
					t.Fatal("expected query failure")
				}
				err = tx.Rollback(ctx)
			case "cancel":
				cancel()
				err = tx.Rollback(ctx)
			default:
				err = tx.Rollback(ctx)
			}
			if err != nil {
				t.Fatal(err)
			}
			var after string
			if err := conn.QueryRow(ctx, "SHOW jit").Scan(&after); err != nil || after != before {
				t.Fatalf("JIT leaked beyond transaction: before=%s after=%s error=%v", before, after, err)
			}
		})
	}
}

type issueReadTestStarter struct {
	inner txStarter
	fail  string
	tx    *issueReadTestTx
}

func (s *issueReadTestStarter) Begin(ctx context.Context) (pgx.Tx, error) {
	tx, err := s.inner.Begin(ctx)
	if err != nil {
		return nil, err
	}
	s.tx = &issueReadTestTx{Tx: tx, fail: s.fail}
	return s.tx, nil
}

type issueReadTestTx struct {
	pgx.Tx
	fail               string
	jitValues          []string
	commits, rollbacks int
}

func (tx *issueReadTestTx) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	if tx.fail == "setup" && sql == "SET LOCAL jit = off" {
		return pgconn.CommandTag{}, errors.New("injected private setting failure")
	}
	return tx.Tx.Exec(ctx, sql, args...)
}

func (tx *issueReadTestTx) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	var jit string
	if err := tx.Tx.QueryRow(ctx, "SHOW jit").Scan(&jit); err != nil {
		return nil, err
	}
	tx.jitValues = append(tx.jitValues, jit)
	if tx.fail == "query" {
		return nil, errors.New("injected private query failure")
	}
	rows, err := tx.Tx.Query(ctx, sql, args...)
	if err == nil && tx.fail == "scan" {
		return issueReadScanFailure{rows}, nil
	}
	return rows, err
}

type issueReadScanFailure struct{ pgx.Rows }

func (issueReadScanFailure) Scan(...any) error { return errors.New("injected private scan failure") }

func (tx *issueReadTestTx) Commit(ctx context.Context) error {
	tx.commits++
	if tx.fail == "commit" {
		return errors.New("injected private commit failure")
	}
	return tx.Tx.Commit(ctx)
}

func (tx *issueReadTestTx) Rollback(ctx context.Context) error {
	tx.rollbacks++
	return tx.Tx.Rollback(ctx)
}

func TestIssueReadHandlersUseLocalJIT(t *testing.T) {
	ws := dbfx.Workspace(t, "Read transactions", "issue-read-transactions")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(t, ws, testUserID, "owner")
	parent := fx.Issue(t, "Parent")
	fx.Issue(t, "Child", testutil.Cols{"parent_issue_id": parent})
	for _, endpoint := range []string{"list", "progress", "table"} {
		for _, failure := range []string{"", "setup", "query", "scan", "commit"} {
			t.Run(endpoint+"/"+failure, func(t *testing.T) {
				h := *testHandler
				h.ProjectAuth = projectauth.New(newProjectAuthRepository(testPool), true)
				starter := &issueReadTestStarter{inner: testPool, fail: failure}
				h.TxStarter = starter
				handler, path := h.ListIssues, "/api/issues"
				if endpoint == "progress" {
					handler, path = h.ChildIssueProgress, "/api/issues/child-progress"
				} else if endpoint == "table" {
					handler, path = h.ListIssueTableRows, "/api/issues/table/rows"
				}
				method := http.MethodGet
				var input any
				if endpoint == "table" {
					method = http.MethodPost
					input = map[string]any{
						"query": map[string]any{
							"scope": map[string]any{"kind": "workspace"},
							"sort":  map[string]any{"field": "position", "direction": "asc"},
						},
						"group": map[string]any{"kind": "none"},
						"page":  map[string]any{"limit": 10},
					}
				}
				req := newRequest(method, path, input)
				req.Header.Set("X-Workspace-ID", ws)
				status := http.StatusOK
				if failure != "" {
					status = http.StatusInternalServerError
				}
				body := testutil.Call(t, handler, req).Want(status).Map()
				if starter.tx == nil || (failure != "setup" && len(starter.tx.jitValues) == 0) {
					t.Fatal("expected the real endpoint to execute inside its read transaction")
				}
				for _, jit := range starter.tx.jitValues {
					if jit != "off" {
						t.Fatalf("query planned without local JIT setting: %s", jit)
					}
				}
				wantRollbacks := 1
				if endpoint == "table" && failure == "" {
					wantRollbacks = 0
				}
				if starter.tx.rollbacks != wantRollbacks {
					t.Fatalf("transaction cleanup: rollbacks=%d want=%d", starter.tx.rollbacks, wantRollbacks)
				}
				wantCommits := 0
				if failure == "" || failure == "commit" {
					wantCommits = 1
				}
				if starter.tx.commits != wantCommits {
					t.Fatalf("commits=%d want=%d", starter.tx.commits, wantCommits)
				}
				if failure != "" && (len(body) != 1 || strings.Contains(body["error"].(string), "private")) {
					t.Fatalf("failed read must not return partial data or private details: %v", body)
				}
			})
		}
	}
}

func TestUnreadSummaryUsesLocalJIT(t *testing.T) {
	ws := dbfx.Workspace(t, "Unread transactions", "unread-read-transactions")
	fx := testutil.New(testPool, ws, testUserID)
	fx.Member(t, ws, testUserID, "owner")
	issue := fx.Issue(t, "Unread task")
	fx.Insert(t, "inbox_item", testutil.Cols{
		"workspace_id": ws, "recipient_type": "member", "recipient_id": testUserID,
		"type": "status_changed", "severity": "info", "issue_id": issue,
		"title": "Unread task", "read": false, "archived": false,
	})
	for _, failure := range []string{"", "setup", "query", "scan", "commit"} {
		t.Run(failure, func(t *testing.T) {
			h := *testHandler
			starter := &issueReadTestStarter{inner: testPool, fail: failure}
			h.TxStarter = starter
			counts, err := h.unreadInboxCountsWithinProjectPermissions(t.Context(), parseUUID(testUserID), true)
			if failure == "" {
				if err != nil || counts[parseUUID(ws)] != 1 {
					t.Fatalf("summary=%v err=%v, want one unread task", counts, err)
				}
			} else if err == nil || counts != nil {
				t.Fatalf("failed read returned partial counts=%v err=%v", counts, err)
			}
			if starter.tx == nil || starter.tx.rollbacks != 1 {
				t.Fatal("summary must clean up its transaction on every exit")
			}
			if failure != "setup" && len(starter.tx.jitValues) != 1 {
				t.Fatalf("expected one summary query, got %v", starter.tx.jitValues)
			}
			for _, jit := range starter.tx.jitValues {
				if jit != "off" {
					t.Fatalf("summary planned with JIT %q", jit)
				}
			}
			wantCommits := 0
			if failure == "" || failure == "commit" {
				wantCommits = 1
			}
			if starter.tx.commits != wantCommits {
				t.Fatalf("commits=%d want=%d", starter.tx.commits, wantCommits)
			}
		})
	}
}
