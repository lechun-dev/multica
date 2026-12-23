package handler

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/logger"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	"github.com/multica-ai/multica/server/internal/util"
	"github.com/multica-ai/multica/server/pkg/projectauth"
)

// issueTableVisibilityCacheMaxIDs bounds the amount of data one cached
// visibility snapshot can keep in Redis. Larger sets still use the short-lived
// ids for the request that computed them, but are not shared.
const issueTableVisibilityCacheMaxIDs = 50_000

const (
	issueTableVisibilityCacheDefaultTTL = 5 * time.Minute
	issueTableVisibilityCacheMaxTTL     = 5 * time.Minute
)

// issueTableVisibilityCacheTTL returns the maximum cache age. The default is
// 5 minutes; 0 disables cross-request reuse, and invalid/overlong values fall
// back to the default or the 5 minute cap. The existing generation is still
// bumped by permission and issue mutations, so a 5 minute entry only survives
// unchanged while the workspace is quiet enough.
func issueTableVisibilityCacheTTL() time.Duration {
	raw := strings.TrimSpace(os.Getenv("MULTICA_ISSUE_VISIBILITY_CACHE_TTL"))
	if raw == "" {
		return issueTableVisibilityCacheDefaultTTL
	}
	ttl, err := time.ParseDuration(raw)
	if err != nil || ttl < 0 {
		return issueTableVisibilityCacheDefaultTTL
	}
	if ttl > issueTableVisibilityCacheMaxTTL {
		return issueTableVisibilityCacheMaxTTL
	}
	return ttl
}

type issueTableVisibilityCacheEntry struct {
	IDs []string `json:"ids"`
}

// 2026-12-23 coder(lq): A single issue-surface render fans out into several
// independent HTTP reads (one /table/rows per concrete status branch, facets,
// the working-agents facet and child-progress). Each used to rebuild the same
// statement-local issue_auth_visible CTE. Cache the resulting visible ids for
// the visibility window, tied to the existing per-workspace generation
// (permission/project/member mutations bump it, timed grants still cap TTL).
func issueTableVisibilityCacheKey(cache *FrequentReadCache, generation, workspace, userID, fingerprint string) string {
	digest := sha256.Sum256([]byte("v1\x00" + generation + "\x00" + workspace + "\x00" + userID + "\x00" + fingerprint))
	return cache.prefix + "issue-visibility:" + hex.EncodeToString(digest[:])
}

func encodeIssueTableVisibleIDs(ids []pgtype.UUID) (string, bool) {
	entry := issueTableVisibilityCacheEntry{IDs: make([]string, len(ids))}
	for index, id := range ids {
		if !id.Valid {
			return "", false
		}
		entry.IDs[index] = util.UUIDToString(id)
	}
	payload, err := json.Marshal(entry)
	if err != nil || len(payload) > 2<<20 {
		return "", false
	}
	return string(payload), true
}

func decodeIssueTableVisibleIDs(payload string) ([]pgtype.UUID, bool) {
	var entry issueTableVisibilityCacheEntry
	if json.Unmarshal([]byte(payload), &entry) != nil || entry.IDs == nil {
		return nil, false
	}
	ids := make([]pgtype.UUID, 0, len(entry.IDs))
	for _, raw := range entry.IDs {
		id, err := util.ParseUUID(raw)
		if err != nil {
			return nil, false
		}
		ids = append(ids, id)
	}
	return ids, true
}

// applyIssueTableVisibilityCache swaps the statement-local CTE for the cached
// visible ids when they are available. The first caller in a cache window pays
// one visibility evaluation and fills the cache; sibling requests reuse it.
// Any cache failure leaves the original compiled SQL untouched.
func (h *Handler) applyIssueTableVisibilityCache(r *http.Request, q issueTableSQL, userID string) issueTableSQL {
	metrics := h.visibilityCacheMetrics()
	started := time.Now()
	resolved, result := h.resolveIssueTableVisibilityCache(r, q, userID)
	if metrics != nil {
		metrics.RecordLookup("visibility", "issue_visibility", result)
		metrics.ObserveVisibilityResolution(result, time.Since(started))
	}
	return resolved
}

func (h *Handler) visibilityCacheMetrics() *obsmetrics.ReadCacheMetrics {
	if h.FrequentReadCache == nil {
		return nil
	}
	return h.FrequentReadCache.Metrics
}

// resolveIssueTableVisibilityCache returns the cache outcome label alongside
// the compiled query: hit, miss (this caller ran the probe), shared (waited for
// another caller's probe) or bypass (cache not applicable or unavailable).
func (h *Handler) resolveIssueTableVisibilityCache(r *http.Request, q issueTableSQL, userID string) (issueTableSQL, string) {
	metrics := h.visibilityCacheMetrics()
	if h.FrequentReadCache == nil || q.visibilityCTEs == "" || userID == "" {
		return q, "bypass"
	}
	ctx := r.Context()
	workspace := util.UUIDToString(q.workspaceID)
	generation, err := h.FrequentReadCache.generation(ctx, workspace)
	if err != nil {
		if metrics != nil {
			metrics.RecordFallback("visibility", "issue_visibility", "generation_unavailable")
		}
		return q, "bypass"
	}
	key := issueTableVisibilityCacheKey(h.FrequentReadCache, generation, workspace, userID, q.fingerprint+"|"+issueTableVisibilityRolloutKey(h))
	if payload, err := h.FrequentReadCache.read(ctx, key); err == nil {
		if ids, ok := decodeIssueTableVisibleIDs(payload); ok {
			return issueTableSQLWithVisibleIDs(q, ids), "hit"
		}
	}
	// One table render fans the same visibility key out to many concurrent
	// requests. Without coalescing, every one of them would miss before the
	// first fills the cache and would rebuild the CTE in parallel. Singleflight
	// makes exactly one caller pay for the load; the rest wait for its ids.
	probeRan := false
	resultCh := h.FrequentReadCache.loads.DoChan(key+":ids", func() (any, error) {
		probeRan = true
		if payload, err := h.FrequentReadCache.read(ctx, key); err == nil {
			if ids, ok := decodeIssueTableVisibleIDs(payload); ok {
				return ids, nil
			}
		}
		probeStarted := time.Now()
		ids, ttl, ok := h.loadIssueTableVisibleIDs(r, q, userID)
		if !ok {
			if metrics != nil {
				metrics.ObserveLoad("visibility", "issue_visibility", "error", time.Since(probeStarted))
				metrics.RecordFallback("visibility", "issue_visibility", "load_error")
			}
			return nil, errIssueTableVisibilityCacheUnavailable
		}
		if metrics != nil {
			metrics.ObserveLoad("visibility", "issue_visibility", "success", time.Since(probeStarted))
		}
		if len(ids) <= issueTableVisibilityCacheMaxIDs && ttl > 0 {
			if payload, ok := encodeIssueTableVisibleIDs(ids); ok {
				// A generation bump during the load means these ids may already
				// describe a permission state that changed under this statement.
				if current, err := h.FrequentReadCache.generation(ctx, workspace); err == nil && current == generation {
					if err := h.FrequentReadCache.save(ctx, key, payload, ttl); err != nil {
						slog.Warn("issue table visibility cache save failed", append(logger.RequestAttrs(r), "error", err)...)
						if metrics != nil {
							metrics.RecordFallback("visibility", "issue_visibility", "store_error")
						}
					}
				} else if metrics != nil && err == nil {
					metrics.RecordFallback("visibility", "issue_visibility", "generation_changed")
				}
			}
		}
		return ids, nil
	})
	select {
	case <-ctx.Done():
		return q, "bypass"
	case loaded := <-resultCh:
		// DoChan sends only after the shared function returns, so this read is
		// ordered after the probeRan write for whichever caller ran the probe.
		outcome := "shared"
		if probeRan {
			outcome = "miss"
		}
		if loaded.Err != nil {
			return q, outcome
		}
		ids, ok := loaded.Val.([]pgtype.UUID)
		if !ok {
			return q, "bypass"
		}
		return issueTableSQLWithVisibleIDs(q, ids), outcome
	}
}

var errIssueTableVisibilityCacheUnavailable = errors.New("issue table visibility cache unavailable")

// issueTableSQLWithVisibleIDs replaces the compiled semijoin with the concrete
// visible id set. The replacement only touches the exact predicate compile
// appended; any unexpected shape falls back to the original query.
func issueTableSQLWithVisibleIDs(q issueTableSQL, ids []pgtype.UUID) issueTableSQL {
	const visibilityPredicate = "i.id IN (SELECT id FROM issue_auth_visible)"
	const visibleIDsSentinel = "__multica_visible_issue_ids__"
	if q.visibilityCTEs == "" || !strings.Contains(q.where, visibilityPredicate) {
		return q
	}
	where := strings.Replace(q.where, visibilityPredicate, "i.id = ANY("+visibleIDsSentinel+"::uuid[])", 1)

	// Dropping the visibility CTE also drops the arguments that existed only
	// for it (usually the viewer uuid, sometimes the cached organization id
	// array). Renumber the remaining placeholders densely; PostgreSQL rejects
	// a bind list whose parameters are missing from the statement.
	used := make(map[int]struct{})
	for _, match := range issueTablePlaceholderRe.FindAllStringSubmatch(where, -1) {
		index, err := strconv.Atoi(match[1])
		if err != nil || index < 1 || index > len(q.args) {
			return q
		}
		used[index] = struct{}{}
	}
	order := make([]int, 0, len(used))
	for index := range used {
		order = append(order, index)
	}
	sort.Ints(order)
	mapping := make(map[int]string, len(order))
	newArgs := make([]any, 0, len(order)+1)
	for position, oldIndex := range order {
		mapping[oldIndex] = "$" + strconv.Itoa(position+1)
		newArgs = append(newArgs, q.args[oldIndex-1])
	}
	where = issueTablePlaceholderRe.ReplaceAllStringFunc(where, func(match string) string {
		index, err := strconv.Atoi(strings.TrimPrefix(match, "$"))
		if err != nil {
			return match
		}
		return mapping[index]
	})
	newArgs = append(newArgs, ids)
	where = strings.Replace(where, visibleIDsSentinel, "$"+strconv.Itoa(len(newArgs)), 1)
	q.where = where
	q.args = newArgs
	q.visibilityCTEs = ""
	return q
}

var issueTablePlaceholderRe = regexp.MustCompile(`\$([0-9]+)`)

// loadIssueTableVisibleIDs evaluates the compiled visibility CTE once and caps
// its lifetime by the earliest timed grant, mirroring frequentReadExpiry. A
// savepoint lets a failed cache probe roll back on its own: PostgreSQL aborts
// an entire transaction after a statement error, and these callers run inside
// the repeatable-read table snapshot.
func (h *Handler) loadIssueTableVisibleIDs(r *http.Request, q issueTableSQL, userID string) ([]pgtype.UUID, time.Duration, bool) {
	ctx := r.Context()
	const savepoint = "issue_table_visibility_cache"
	if _, err := h.DB.Exec(ctx, "SAVEPOINT "+savepoint); err != nil {
		return nil, 0, false
	}
	loaded := false
	defer func() {
		if !loaded {
			_, _ = h.DB.Exec(context.Background(), "ROLLBACK TO SAVEPOINT "+savepoint)
		}
	}()
	rows, err := h.DB.Query(ctx, "WITH "+q.visibilityCTEs+" SELECT id FROM issue_auth_visible", q.args...)
	if err != nil {
		slog.Warn("issue table visibility cache probe failed", append(logger.RequestAttrs(r), "error", err)...)
		return nil, 0, false
	}
	ids := make([]pgtype.UUID, 0, 64)
	for rows.Next() {
		var id pgtype.UUID
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, 0, false
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, 0, false
	}
	rows.Close()

	started := time.Now()
	ttl := issueTableVisibilityCacheTTL()
	var expiry pgtype.Timestamptz
	if err := h.DB.QueryRow(ctx, `SELECT min(expires_at) FROM projectauth_grant_constraints
		WHERE workspace_id = $1 AND expires_at > $2`, q.workspaceID, started).Scan(&expiry); err != nil {
		slog.Warn("issue table visibility expiry lookup failed", append(logger.RequestAttrs(r), "error", err)...)
		return nil, 0, false
	}
	if expiry.Valid {
		ttl = min(ttl, time.Until(expiry.Time))
	}
	if _, err := h.DB.Exec(ctx, "RELEASE SAVEPOINT "+savepoint); err != nil {
		return nil, 0, false
	}
	loaded = true
	if ttl < 0 {
		ttl = 0
	}
	return ids, ttl, true
}

// Keep the rollout state in every value the cache is keyed on: a phase or
// owner-bypass switch must never let a snapshot computed under the previous
// rules survive in Redis.
func issueTableVisibilityRolloutKey(h *Handler) string {
	phase := projectauth.RolloutOff
	if h.ProjectAuth != nil {
		phase = h.ProjectAuth.RolloutPhase()
	}
	return string(phase) + "|" + strconv.FormatBool(projectauth.WorkspaceOwnerBypassEnabledFromEnvironment())
}
