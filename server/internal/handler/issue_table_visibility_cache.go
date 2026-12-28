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

// applyIssueTableVisibilityCache swaps the statement-local CTE for the
// workspace-wide visible issue ids when a snapshot is available. The first
// caller in a cache window pays one visibility evaluation; list, table and
// child-progress requests then reuse the same ids.
func (h *Handler) applyIssueTableVisibilityCache(r *http.Request, q issueTableSQL, userID string, includeWorkspaceOwned bool) issueTableSQL {
	ids, ok := h.issueVisibilitySnapshot(r, q.workspaceID, userID, includeWorkspaceOwned)
	if !ok {
		return q
	}
	return issueTableSQLWithVisibleIDs(q, ids)
}

func (h *Handler) visibilityCacheMetrics() *obsmetrics.ReadCacheMetrics {
	if h.FrequentReadCache == nil {
		return nil
	}
	return h.FrequentReadCache.Metrics
}

// issueVisibilitySnapshot returns the viewer's workspace-wide visible issue id
// snapshot, independent of any list/table filter. Sharing one snapshot across
// callers means a distinct filter no longer causes another visibility probe.
func (h *Handler) issueVisibilitySnapshot(r *http.Request, workspaceID pgtype.UUID, userID string, includeWorkspaceOwned bool) ([]pgtype.UUID, bool) {
	metrics := h.visibilityCacheMetrics()
	started := time.Now()
	ids, result, ok := h.resolveIssueVisibilitySnapshot(r, workspaceID, userID, includeWorkspaceOwned)
	if metrics != nil {
		metrics.RecordLookup("visibility", "issue_visibility", result)
		metrics.ObserveVisibilityResolution(result, time.Since(started))
	}
	return ids, ok
}

// resolveIssueVisibilitySnapshot returns the cache outcome label alongside the
// ids: hit, miss (this caller ran the probe), shared (waited for another
// caller's probe) or bypass (cache not applicable or unavailable).
func (h *Handler) resolveIssueVisibilitySnapshot(r *http.Request, workspaceID pgtype.UUID, userID string, includeWorkspaceOwned bool) ([]pgtype.UUID, string, bool) {
	metrics := h.visibilityCacheMetrics()
	if h.FrequentReadCache == nil || userID == "" {
		return nil, "bypass", false
	}
	ctx := r.Context()
	workspace := util.UUIDToString(workspaceID)
	generation, err := h.FrequentReadCache.generation(ctx, workspace)
	if err != nil {
		if metrics != nil {
			metrics.RecordFallback("visibility", "issue_visibility", "generation_unavailable")
		}
		return nil, "bypass", false
	}
	// The owner toggle changes the visible id set, so it must be part of the
	// key just like the rollout state. Unlike the old per-filter cache there is
	// deliberately no query fingerprint in the key.
	fingerprint := "base:" + strconv.FormatBool(includeWorkspaceOwned) + "|" + issueTableVisibilityRolloutKey(h)
	key := issueTableVisibilityCacheKey(h.FrequentReadCache, generation, workspace, userID, fingerprint)
	if payload, err := h.FrequentReadCache.read(ctx, key); err == nil {
		if ids, ok := decodeIssueTableVisibleIDs(payload); ok {
			return ids, "hit", true
		}
	}
	// One render fans the same snapshot out to many concurrent requests. A
	// failed visibility probe must not let every waiting request repeat it.
	probeRan := false
	resultCh := h.FrequentReadCache.loads.DoChan(key+":ids", func() (any, error) {
		probeRan = true
		if payload, err := h.FrequentReadCache.read(ctx, key); err == nil {
			if ids, ok := decodeIssueTableVisibleIDs(payload); ok {
				return ids, nil
			}
		}
		probeStarted := time.Now()
		ids, ttl, ok := h.loadIssueVisibilitySnapshotIDs(r, workspaceID, userID, includeWorkspaceOwned)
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
						slog.Warn("issue visibility cache save failed", append(logger.RequestAttrs(r), "error", err)...)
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
		return nil, "bypass", false
	case loaded := <-resultCh:
		// DoChan sends only after the shared function returns, so this read is
		// ordered after the probeRan write for whichever caller ran the probe.
		outcome := "shared"
		if probeRan {
			outcome = "miss"
		}
		if loaded.Err != nil {
			return nil, outcome, false
		}
		ids, ok := loaded.Val.([]pgtype.UUID)
		if !ok {
			return nil, "bypass", false
		}
		return ids, outcome, true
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

// baseIssueVisibilityCTE evaluates the same visibility rules with no candidate
// filter. The candidateWhere == "TRUE" path skips the direct-parent widening
// because every issue is already a candidate, so this is a complete snapshot.
func baseIssueVisibilityCTE(includeWorkspaceOwned bool) string {
	return issueVisibilityDefs("$1", "$2", includeWorkspaceOwned, "TRUE", userOrganizationIDsSQL("$1", "$2"), listCandidateIDs)
}

// loadIssueVisibilitySnapshotIDs evaluates the full workspace snapshot once and
// caps its lifetime by the earliest timed grant, mirroring frequentReadExpiry.
// A savepoint lets a failed probe roll back on its own when the caller already
// holds a repeatable-read transaction. List/child-progress call this before
// opening their read transaction, where SAVEPOINT is unavailable; in that case
// PostgreSQL is in autocommit mode and a failed statement cannot poison work.
func (h *Handler) loadIssueVisibilitySnapshotIDs(r *http.Request, workspaceID pgtype.UUID, userID string, includeWorkspaceOwned bool) ([]pgtype.UUID, time.Duration, bool) {
	ctx := r.Context()
	const savepoint = "issue_visibility_snapshot"
	usesSavepoint := false
	if _, err := h.DB.Exec(ctx, "SAVEPOINT "+savepoint); err == nil {
		usesSavepoint = true
	}
	loaded := false
	defer func() {
		if usesSavepoint && !loaded {
			_, _ = h.DB.Exec(context.Background(), "ROLLBACK TO SAVEPOINT "+savepoint)
		}
	}()
	rows, err := h.DB.Query(ctx, "WITH "+baseIssueVisibilityCTE(includeWorkspaceOwned)+" SELECT id FROM issue_auth_visible", workspaceID, parseUUID(userID))
	if err != nil {
		slog.Warn("issue visibility snapshot probe failed", append(logger.RequestAttrs(r), "error", err)...)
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
		WHERE workspace_id = $1 AND expires_at > $2`, workspaceID, started).Scan(&expiry); err != nil {
		slog.Warn("issue visibility snapshot expiry lookup failed", append(logger.RequestAttrs(r), "error", err)...)
		return nil, 0, false
	}
	if expiry.Valid {
		ttl = min(ttl, time.Until(expiry.Time))
	}
	if usesSavepoint {
		if _, err := h.DB.Exec(ctx, "RELEASE SAVEPOINT "+savepoint); err != nil {
			return nil, 0, false
		}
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
