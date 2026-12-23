package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	"github.com/multica-ai/multica/server/pkg/projectauth"
	promtest "github.com/prometheus/client_golang/prometheus/testutil"
)

// 2026-12-23 coder(lq): With the frequent-read cache enabled, the first table
// read computes the visible id set once and the sibling reads reuse it instead
// of rebuilding issue_auth_visible. The result must still match the inline ACL
// predicate exactly.
func TestIssueTableVisibilityCacheMatchesInlinePredicate(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	fixture := newIssueTableVisibilityFixture(t)
	previous := testHandler.ProjectAuth
	previousCache := testHandler.FrequentReadCache
	testHandler.ProjectAuth = projectauth.New(newProjectAuthRepository(testPool), true)
	testHandler.FrequentReadCache = NewFrequentReadCache(nil, t.Name())
	t.Cleanup(func() {
		testHandler.ProjectAuth = previous
		testHandler.FrequentReadCache = previousCache
	})

	compile := func() issueTableSQL {
		t.Helper()
		// The cache probes use a savepoint, which needs the repeatable-read
		// table transaction the real handlers open.
		req := issueTableVisibilityRequest(t, fixture.reader, fixture.ws, nil)
		snapshot, tx, err := testHandler.beginIssueTableSnapshot(req.Context())
		if err != nil {
			t.Fatalf("begin snapshot: %v", err)
		}
		compiled, ok := snapshot.compileIssueTableQuery(
			httptest.NewRecorder(),
			req,
			issueTableVisibilitySpec(),
		)
		if !ok {
			tx.Rollback(context.Background())
			t.Fatal("compile failed with the project overlay enabled")
		}
		tx.Rollback(context.Background())
		return compiled
	}

	first := compile()
	if first.visibilityCTEs != "" {
		t.Fatalf("first compile should swap the CTE for the visible id list: %q", first.visibilityCTEs)
	}
	if !strings.Contains(first.where, "i.id = ANY($") {
		t.Fatalf("first compiled where must use the cached id array: %q", first.where)
	}
	var got int64
	fixture.fx.QueryRow(t, "SELECT count(*) FROM issue i WHERE "+first.where, first.args...).Scan(&got)
	if got != int64(fixture.expected) {
		t.Fatalf("cached-id query count=%d, want %d", got, fixture.expected)
	}

	second := compile()
	if second.visibilityCTEs != "" || !strings.Contains(second.where, "i.id = ANY($") {
		t.Fatalf("second compile did not reuse the cached id set: %q", second.where)
	}
	var again int64
	fixture.fx.QueryRow(t, "SELECT count(*) FROM issue i WHERE "+second.where, second.args...).Scan(&again)
	if again != got {
		t.Fatalf("reused visibility count=%d, want %d", again, got)
	}

	// Exercise the real rows handler with the cache enabled so argument
	// renumbering is checked past the compiler-level query.
	handler := *testHandler
	rowsRecorder := httptest.NewRecorder()
	handler.ListIssueTableRows(rowsRecorder, issueTableVisibilityRequest(t, fixture.reader, fixture.ws, issueTableRowsRequest{
		Query:     issueTableVisibilitySpec(),
		Group:     issueTableGroupSpec{Kind: "none"},
		Hierarchy: issueTableHierarchyRequest{Enabled: false},
		Page:      issueTablePageRequest{Limit: 50},
	}))
	if rowsRecorder.Code != http.StatusOK {
		t.Fatalf("cached rows status = %d: %s", rowsRecorder.Code, rowsRecorder.Body.String())
	}
	var rows issueTableRowsResponse
	if err := json.NewDecoder(rowsRecorder.Body).Decode(&rows); err != nil {
		t.Fatalf("decode cached rows: %v", err)
	}
	if rows.Total != int64(fixture.expected) || int64(len(rows.Rows)) != int64(fixture.expected) {
		t.Fatalf("cached rows total=%d rows=%d want %d", rows.Total, len(rows.Rows), fixture.expected)
	}

	groupsRecorder := httptest.NewRecorder()
	handler.ListIssueTableGroups(groupsRecorder, issueTableVisibilityRequest(t, fixture.reader, fixture.ws, issueTableGroupsRequest{
		Query: issueTableVisibilitySpec(),
		Group: issueTableGroupSpec{Kind: "status"},
		Page:  issueTablePageRequest{Limit: 50},
	}))
	if groupsRecorder.Code != http.StatusOK {
		t.Fatalf("cached groups status = %d: %s", groupsRecorder.Code, groupsRecorder.Body.String())
	}
	var groups issueTableGroupsResponse
	if err := json.NewDecoder(groupsRecorder.Body).Decode(&groups); err != nil {
		t.Fatalf("decode cached groups: %v", err)
	}
	var grouped int64
	for _, group := range groups.Groups {
		grouped += group.Count
	}
	if groups.Total != int64(fixture.expected) || grouped != groups.Total {
		t.Fatalf("cached groups total=%d grouped=%d want %d", groups.Total, grouped, fixture.expected)
	}

	includeTotal := true
	facetsRecorder := httptest.NewRecorder()
	handler.ListIssueTableFacets(facetsRecorder, issueTableVisibilityRequest(t, fixture.reader, fixture.ws, issueTableFacetsRequest{
		Query:        issueTableVisibilitySpec(),
		Facets:       []issueTableFacetSpec{{Kind: "status"}},
		IncludeTotal: &includeTotal,
	}))
	if facetsRecorder.Code != http.StatusOK {
		t.Fatalf("cached facets status = %d: %s", facetsRecorder.Code, facetsRecorder.Body.String())
	}
	var facets issueTableFacetsResponse
	if err := json.NewDecoder(facetsRecorder.Body).Decode(&facets); err != nil {
		t.Fatalf("decode cached facets: %v", err)
	}
	if facets.Total != int64(fixture.expected) || len(facets.Facets) != 1 {
		t.Fatalf("cached facets total=%d len=%d want %d", facets.Total, len(facets.Facets), fixture.expected)
	}
	var faceted int64
	for _, value := range facets.Facets[0].Values {
		faceted += value.Count
	}
	if faceted != facets.Total {
		t.Fatalf("cached faceted=%d want %d", faceted, facets.Total)
	}

	// A workspace permission invalidation must not leave the previous ids
	// usable: the next compile has to recompute and still produce the same
	// correct answer.
	testHandler.FrequentReadCache.InvalidateWorkspace(fixture.ws)
	third := compile()
	if third.visibilityCTEs != "" {
		t.Fatalf("recompiled after invalidation should still use the fresh id list: %q", third.visibilityCTEs)
	}
	var invalidated int64
	fixture.fx.QueryRow(t, "SELECT count(*) FROM issue i WHERE "+third.where, third.args...).Scan(&invalidated)
	if invalidated != int64(fixture.expected) {
		t.Fatalf("count after invalidation=%d, want %d", invalidated, fixture.expected)
	}
}

func TestIssueTableViewCacheKeySeparatesViewersAndRollout(t *testing.T) {
	cache := NewFrequentReadCache(nil, "visibility-key")
	base := issueTableVisibilityCacheKey(cache, "gen", "ws", "user-a", "fp")
	if base == issueTableVisibilityCacheKey(cache, "gen", "ws", "user-b", "fp") {
		t.Fatal("different viewers must not share a visibility cache key")
	}
	if base == issueTableVisibilityCacheKey(cache, "gen2", "ws", "user-a", "fp") {
		t.Fatal("different generations must not share a visibility cache key")
	}
	if base == issueTableVisibilityCacheKey(cache, "gen", "ws", "user-a", "fp|different-rollout") {
		t.Fatal("different query/rollout scopes must not share a visibility cache key")
	}
}

func TestIssueTableVisibilityCacheTTLConfig(t *testing.T) {
	t.Setenv("MULTICA_ISSUE_VISIBILITY_CACHE_TTL", "")
	if got := issueTableVisibilityCacheTTL(); got != 5*time.Minute {
		t.Fatalf("default visibility TTL = %s, want 5m", got)
	}
	t.Setenv("MULTICA_ISSUE_VISIBILITY_CACHE_TTL", "15s")
	if got := issueTableVisibilityCacheTTL(); got != 15*time.Second {
		t.Fatalf("configured short visibility TTL = %s, want 15s", got)
	}
	t.Setenv("MULTICA_ISSUE_VISIBILITY_CACHE_TTL", "2m")
	if got := issueTableVisibilityCacheTTL(); got != 2*time.Minute {
		t.Fatalf("configured visibility TTL = %s, want 2m", got)
	}
	t.Setenv("MULTICA_ISSUE_VISIBILITY_CACHE_TTL", "0")
	if got := issueTableVisibilityCacheTTL(); got != 0 {
		t.Fatalf("disabled visibility TTL = %s, want 0", got)
	}
	for _, invalid := range []string{"-1s", "not-a-duration"} {
		t.Setenv("MULTICA_ISSUE_VISIBILITY_CACHE_TTL", invalid)
		if got := issueTableVisibilityCacheTTL(); got != 5*time.Minute {
			t.Fatalf("invalid visibility TTL %q = %s, want 5m fallback", invalid, got)
		}
	}
	t.Setenv("MULTICA_ISSUE_VISIBILITY_CACHE_TTL", "10m")
	if got := issueTableVisibilityCacheTTL(); got != 5*time.Minute {
		t.Fatalf("visibility TTL cap = %s, want 5m", got)
	}
}

func TestIssueTableSQLWithVisibleIDsKeepsEmptySetNonNil(t *testing.T) {
	q := issueTableSQL{
		where:          "i.workspace_id = $1 AND i.id IN (SELECT id FROM issue_auth_visible)",
		args:           []any{"ws"},
		visibilityCTEs: "issue_auth_visible AS MATERIALIZED (SELECT 1::uuid AS id)",
	}
	withIDs := issueTableSQLWithVisibleIDs(q, []pgtype.UUID{})
	if withIDs.visibilityCTEs != "" {
		t.Fatal("visibility CTE should be dropped when concrete ids are supplied")
	}
	if !strings.Contains(withIDs.where, "i.id = ANY($2::uuid[])") {
		t.Fatalf("empty visible set must still produce an explicit ANY(empty) predicate: %q", withIDs.where)
	}
	if len(withIDs.args) != 2 {
		t.Fatalf("args=%d, want 2", len(withIDs.args))
	}
	ids, ok := withIDs.args[1].([]pgtype.UUID)
	if !ok || ids == nil || len(ids) != 0 {
		t.Fatalf("empty id set must stay a non-nil empty uuid list: %#v", withIDs.args[1])
	}
}

type visibilityGateState struct {
	count   atomic.Int32
	first   chan struct{}
	release chan struct{}
}

type visibilityGateDB struct {
	dbExecutor
	state *visibilityGateState
}

func (db *visibilityGateDB) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	if strings.Contains(sql, "SELECT id FROM issue_auth_visible") {
		if db.state.count.Add(1) == 1 {
			close(db.state.first)
		}
		<-db.state.release
	}
	return db.dbExecutor.Query(ctx, sql, args...)
}

// 2026-12-23 coder(lq): The status branch, facet and group requests arrive
// together with the same visibility key. Without singleflight every one would
// miss before the first fill and rebuild the CTE in parallel. Hold the first
// CTE probe until the other callers have reached the cache and verify only one
// evaluation happens.
func TestIssueTableVisibilityCacheCoalescesConcurrentMisses(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	fixture := newIssueTableVisibilityFixture(t)
	handler := *testHandler
	handler.ProjectAuth = projectauth.New(newProjectAuthRepository(testPool), true)
	handler.FrequentReadCache = NewFrequentReadCache(nil, t.Name())
	metrics := obsmetrics.NewReadCacheMetrics()
	handler.FrequentReadCache.Metrics = metrics

	const callers = 4
	state := &visibilityGateState{first: make(chan struct{}), release: make(chan struct{})}
	requests := make([]*http.Request, callers)
	for index := range requests {
		requests[index] = issueTableVisibilityRequest(t, fixture.reader, fixture.ws, nil)
	}
	results := make(chan error, callers)
	var wait sync.WaitGroup
	for index := 0; index < callers; index++ {
		wait.Add(1)
		go func(req *http.Request) {
			defer wait.Done()
			snapshot, tx, err := handler.beginIssueTableSnapshot(req.Context())
			if err != nil {
				results <- err
				return
			}
			snapshot.DB = &visibilityGateDB{dbExecutor: snapshot.DB, state: state}
			compiled, ok := snapshot.compileIssueTableQuery(
				httptest.NewRecorder(), req, issueTableVisibilitySpec(),
			)
			_ = tx.Rollback(context.Background())
			if !ok {
				results <- errors.New("compile failed while coalescing visibility cache misses")
				return
			}
			if compiled.visibilityCTEs != "" {
				results <- errors.New("compile did not take the coalesced visible-id path")
				return
			}
			results <- nil
		}(requests[index])
	}
	select {
	case <-state.first:
	case <-time.After(10 * time.Second):
		close(state.release)
		t.Fatal("no visibility probe reached the database")
	}
	time.Sleep(250 * time.Millisecond)
	got := state.count.Load()
	close(state.release)
	wait.Wait()
	close(results)
	for err := range results {
		if err != nil {
			t.Fatal(err)
		}
	}
	if got != 1 {
		t.Fatalf("concurrent visibility misses ran %d CTE probes, want 1", got)
	}
	if state.count.Load() != 1 {
		t.Fatalf("post-wait visibility probes = %d, want 1", state.count.Load())
	}
	if got := promtest.ToFloat64(metrics.Requests.WithLabelValues("visibility", "issue_visibility", "miss")); got != 1 {
		t.Fatalf("visibility miss counter = %v, want 1", got)
	}
	hits := promtest.ToFloat64(metrics.Requests.WithLabelValues("visibility", "issue_visibility", "hit"))
	shared := promtest.ToFloat64(metrics.Requests.WithLabelValues("visibility", "issue_visibility", "shared"))
	if hits+shared != callers-1 {
		t.Fatalf("visibility hit+shared = %v, want %d (hit=%v shared=%v)", hits+shared, callers-1, hits, shared)
	}
}
