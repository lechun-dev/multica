package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/entitlement"
	"github.com/multica-ai/multica/server/internal/inbox"
	"github.com/multica-ai/multica/server/internal/logger"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/projectauth"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type InboxItemResponse struct {
	ID            string  `json:"id"`
	WorkspaceID   string  `json:"workspace_id"`
	RecipientType string  `json:"recipient_type"`
	RecipientID   string  `json:"recipient_id"`
	Type          string  `json:"type"`
	Severity      string  `json:"severity"`
	IssueID       *string `json:"issue_id"`
	// The issue's identifier (MUL-123), so a client links to the canonical
	// issue URL. Opening `/issues/<uuid>` instead rewrites the address once
	// the issue loads, and on web that mounts the whole page a second time.
	// Null when the item has no issue or the prefix could not be resolved.
	IssueIdentifier *string `json:"issue_identifier"`
	Title           string  `json:"title"`
	Body            *string `json:"body"`
	Read            bool    `json:"read"`
	Archived        bool    `json:"archived"`
	CreatedAt       string  `json:"created_at"`
	IssueStatus     *string `json:"issue_status"`
	IssuePriority   *string `json:"issue_priority"`
	// Issue fields the inbox filters match on. List rows always carry them
	// (an empty label list included), which is how a client tells a server
	// that supports those filters from an older one.
	IssueProjectID    *string         `json:"issue_project_id"`
	IssueAssigneeType *string         `json:"issue_assignee_type"`
	IssueAssigneeID   *string         `json:"issue_assignee_id"`
	IssueDueDate      *string         `json:"issue_due_date"`
	IssueLabelIDs     []string        `json:"issue_label_ids"`
	ActorType         *string         `json:"actor_type"`
	ActorID           *string         `json:"actor_id"`
	Details           json.RawMessage `json:"details"`
	// When the issue comes back from a snooze (MUL-9333). In the list it is
	// always past: the issue came back on its own at that time.
	SnoozedUntil *string `json:"snoozed_until,omitempty"`
	// When that snooze began; the issue's rows written after it arrived
	// while it was away.
	SnoozedAt *string `json:"snoozed_at,omitempty"`
}

func inboxToResponse(i db.InboxItem) InboxItemResponse {
	return InboxItemResponse{
		ID:            uuidToString(i.ID),
		WorkspaceID:   uuidToString(i.WorkspaceID),
		RecipientType: i.RecipientType,
		RecipientID:   uuidToString(i.RecipientID),
		Type:          i.Type,
		Severity:      i.Severity,
		IssueID:       uuidToPtr(i.IssueID),
		Title:         i.Title,
		Body:          textToPtr(i.Body),
		Read:          i.Read,
		Archived:      i.Archived,
		CreatedAt:     timestampToString(i.CreatedAt),
		ActorType:     textToPtr(i.ActorType),
		ActorID:       uuidToPtr(i.ActorID),
		Details:       json.RawMessage(i.Details),
		SnoozedUntil:  timestampToPtr(i.SnoozedUntil),
		SnoozedAt:     timestampToPtr(i.SnoozedAt),
	}
}

// inboxListBodyPreviewLimit caps, in characters, the body a comment
// notification carries in the inbox LIST responses. The ellipsis counts
// toward it.
//
// A comment notification stores the full comment it was raised for, and the
// list shipped that verbatim — a several-thousand-character agent reply went
// over the wire, through JSON parsing and into the client cache, only for
// every client to render it as a single truncated line. 200 leaves ample room
// for that one line at any width or script, while bounding what each row can
// cost.
const inboxListBodyPreviewLimit = 200

// inboxListBody returns the body a notification carries in the inbox list:
// comment notifications on an issue get a bounded preview, everything else is
// returned as stored. The database keeps the full text.
//
// Scoped to exactly the rows whose full body no client ever reads from the
// list. Opening an issue-backed notification renders the issue itself, and the
// comment it points at is found through `details.comment_id`, which is left
// intact — on every client already installed, so none needs to change. Other
// notification types are NOT shortened: issue-less notifications render their
// body in the detail pane straight from the list cache, and Quick Create
// failures refill the composer from `details` — cutting those would lose
// content, not just bytes.
//
// Truncation is by code point, so a multi-byte character is never split into
// invalid UTF-8. A grapheme cluster (an emoji sequence, a letter with a
// combining mark) can still be cut at the boundary; that lands ~200 characters
// in, far past the single line any client shows.
//
// One pass that stops at the limit, rather than counting or converting the
// whole string: the work per row stays bounded by the preview, not by however
// long the comment happens to be.
func inboxListBody(notifType string, issueID pgtype.UUID, body pgtype.Text) *string {
	full := textToPtr(body)
	if full == nil || notifType != "new_comment" || !issueID.Valid {
		return full
	}
	// `range` yields the byte offset where each character starts. `cut` ends
	// up where the ellipsis goes: after limit-1 characters.
	cut, seen := 0, 0
	for offset := range *full {
		if seen == inboxListBodyPreviewLimit-1 {
			cut = offset
		}
		if seen++; seen > inboxListBodyPreviewLimit {
			preview := (*full)[:cut] + "…"
			return &preview
		}
	}
	return full
}

// inboxIssueIdentifier formats an inbox row's issue identifier the way issue
// responses do. `prefix` is the workspace's effective issue prefix; empty when
// it could not be loaded, which leaves the client on the UUID link.
func inboxIssueIdentifier(prefix string, number pgtype.Int4) *string {
	if prefix == "" || !number.Valid {
		return nil
	}
	identifier := prefix + "-" + strconv.Itoa(int(number.Int32))
	return &identifier
}

// inboxRowToResponse maps a LIST row — the main inbox and, through
// archivedInboxRowToResponse, the archived view. Single-item responses go
// through inboxToResponse and keep the full body.
func inboxRowToResponse(r db.ListInboxItemsRow, issuePrefix string) InboxItemResponse {
	return InboxItemResponse{
		ID:                uuidToString(r.ID),
		WorkspaceID:       uuidToString(r.WorkspaceID),
		RecipientType:     r.RecipientType,
		RecipientID:       uuidToString(r.RecipientID),
		Type:              r.Type,
		Severity:          r.Severity,
		IssueID:           uuidToPtr(r.IssueID),
		IssueIdentifier:   inboxIssueIdentifier(issuePrefix, r.IssueNumber),
		Title:             r.Title,
		Body:              inboxListBody(r.Type, r.IssueID, r.Body),
		Read:              r.Read,
		Archived:          r.Archived,
		CreatedAt:         timestampToString(r.CreatedAt),
		IssueStatus:       textToPtr(r.IssueStatus),
		IssuePriority:     textToPtr(r.IssuePriority),
		IssueProjectID:    uuidToPtr(r.IssueProjectID),
		IssueAssigneeType: textToPtr(r.IssueAssigneeType),
		IssueAssigneeID:   uuidToPtr(r.IssueAssigneeID),
		IssueDueDate:      dateToPtr(r.IssueDueDate),
		IssueLabelIDs:     inboxLabelIDs(r.IssueLabelIds),
		ActorType:         textToPtr(r.ActorType),
		ActorID:           uuidToPtr(r.ActorID),
		Details:           json.RawMessage(r.Details),
		SnoozedUntil:      timestampToPtr(r.SnoozedUntil),
		SnoozedAt:         timestampToPtr(r.SnoozedAt),
	}
}

func inboxLabelIDs(ids []string) []string {
	if ids == nil {
		return []string{}
	}
	return ids
}

// ListArchivedInboxItemsRow carries the same columns as ListInboxItemsRow (both
// queries select `inbox_item.*` plus the joined issue projections), so the archived
// row converts to the active one and reuses its mapper. If either query's
// column list drifts, this conversion stops compiling — which is the point.
func archivedInboxRowToResponse(r db.ListArchivedInboxItemsRow, issuePrefix string) InboxItemResponse {
	return inboxRowToResponse(db.ListInboxItemsRow(r), issuePrefix)
}

func (h *Handler) enrichInboxResponse(r *http.Request, resp InboxItemResponse, issueID pgtype.UUID) InboxItemResponse {
	if !issueID.Valid {
		return resp
	}
	issue, err := h.Queries.GetIssue(r.Context(), issueID)
	if err == nil {
		// 2026-10-10 coder(lq): Owning a notification does not expose fresh
		// task metadata when its recipient cannot view the referenced task.
		if allowed, _ := h.issueProjectAllowed(r, issue, projectauth.View); !allowed {
			return resp
		}
		policy, windowEnabled := h.issueWindowPolicy(r.Context(), issue.WorkspaceID)
		if windowEnabled && policy.action == entitlement.ActionEnforce {
			visible, err := h.visibleIssueIDSet(r.Context(), issue.WorkspaceID, policy, []pgtype.UUID{issue.ID})
			if _, ok := visible[issue.ID]; err != nil || !ok {
				return resp
			}
		}
		resp.IssueIdentifier = inboxIssueIdentifier(h.getIssuePrefix(r.Context(), issue.WorkspaceID), pgtype.Int4{Int32: issue.Number, Valid: true})
		s := issue.Status
		resp.IssueStatus = &s
		p := issue.Priority
		resp.IssuePriority = &p
		resp.IssueProjectID = uuidToPtr(issue.ProjectID)
		resp.IssueAssigneeType = textToPtr(issue.AssigneeType)
		resp.IssueAssigneeID = uuidToPtr(issue.AssigneeID)
		resp.IssueDueDate = dateToPtr(issue.DueDate)
		labels, err := h.Queries.ListLabelsByIssue(r.Context(), db.ListLabelsByIssueParams{IssueID: issue.ID, WorkspaceID: issue.WorkspaceID})
		if err == nil {
			resp.IssueLabelIDs = make([]string, len(labels))
			for i, label := range labels {
				resp.IssueLabelIDs[i] = uuidToString(label.ID)
			}
		}
	}
	return resp
}

func (h *Handler) ListInbox(w http.ResponseWriter, r *http.Request) {
	r, cancel := h.inboxReadRequest(r)
	defer cancel()
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	workspaceID := ctxWorkspaceID(r.Context())
	includeWorkspaceOwned := r.URL.Query().Get("include_workspace_owned") != "false"
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}

	if !h.requireInboxOwnerAccess(w, r, userID, wsUUID) {
		return
	}

	// Notifications about private-project issues are not written for
	// outsiders (CreateInboxItem); this read filter also drops older rows once
	// the reader loses access.
	hidden, ok := h.requestInboxHiddenProjects(w, r, workspaceID)
	if !ok {
		return
	}
	items, err := runInboxRead(r.Context(), h, "list", func(ctx context.Context, q *db.Queries) ([]db.ListInboxItemsRow, error) {
		return q.ListInboxItems(ctx, db.ListInboxItemsParams{
			WorkspaceID:      wsUUID,
			RecipientType:    "member",
			RecipientID:      parseUUID(userID),
			HiddenProjectIds: hidden.Param(),
			RowLimit:         inbox.ActiveLimit,
		})
	})
	if err != nil {
		writeInboxReadError(w, err, "failed to list inbox")
		return
	}
	// A full page may mean an inbox the trimmer has not reached yet, such as
	// one that outgrew the limit before it existed and gets no new rows.
	if len(items) >= inbox.ActiveLimit {
		h.InboxTrimmer.Mark(inbox.Recipient{WorkspaceID: wsUUID, RecipientType: "member", RecipientID: parseUUID(userID)})
	}

	policy, windowEnabled := h.issueWindowPolicy(r.Context(), wsUUID)
	issueIDs := make([]pgtype.UUID, 0, len(items))
	for _, item := range items {
		if item.IssueID.Valid {
			issueIDs = append(issueIDs, item.IssueID)
		}
	}
	var visible map[pgtype.UUID]struct{}
	if h.ProjectAuth != nil && h.ProjectAuth.Enabled() {
		visible, err = h.visibleIssueIDsByProjectPermissionWithWorkspaceScope(r.Context(), wsUUID, parseUUID(userID), issueIDs, includeWorkspaceOwned)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to list inbox")
			return
		}
	}
	if windowEnabled && policy.action == entitlement.ActionEnforce {
		windowVisible, windowErr := h.visibleIssueIDSet(r.Context(), wsUUID, policy, issueIDs)
		if windowErr != nil {
			writeError(w, http.StatusInternalServerError, "failed to list inbox")
			return
		}
		if visible == nil {
			visible = windowVisible
		} else {
			for id := range visible {
				if _, ok := windowVisible[id]; !ok {
					delete(visible, id)
				}
			}
		}
	} else if windowEnabled {
		h.observeIssueWindow(r.Context(), wsUUID, policy, issueIDs, "inbox")
	}
	issuePrefix := h.getIssuePrefix(r.Context(), wsUUID)
	resp := make([]InboxItemResponse, 0, len(items))
	for _, item := range items {
		if h.ProjectAuth != nil && h.ProjectAuth.Enabled() && item.IssueID.Valid {
			if _, ok := visible[item.IssueID]; !ok {
				continue
			}
		} else if visible != nil && item.IssueID.Valid {
			if _, ok := visible[item.IssueID]; !ok {
				continue
			}
		}
		resp = append(resp, inboxRowToResponse(item, issuePrefix))
	}

	writeJSON(w, http.StatusOK, resp)
}

// inboxWriteResponse is the changed item plus how many notifications the change
// actually modified, its issue group included; repeating a change counts 0.
type inboxWriteResponse struct {
	InboxItemResponse
	Count int64 `json:"count"`
}

func changedCount(changed bool) int64 {
	if changed {
		return 1
	}
	return 0
}

// Task tokens identify the runtime owner, not necessarily the human who asked
// the agent to act. Reading or changing the owner's notifications requires
// that same human upstream; every inbox endpoint goes through this gate. Auth
// strips client identity headers and stamps the task/agent from the token.
func (h *Handler) requireInboxOwnerAccess(w http.ResponseWriter, r *http.Request, userID string, workspaceID pgtype.UUID) bool {
	ok, err := h.requestRepresentsUser(r, userID, workspaceID)
	if err != nil {
		slog.Warn("resolve inbox access failed", append(logger.RequestAttrs(r), "error", err)...)
		writeInboxReadError(w, err, "failed to resolve inbox access")
		return false
	}
	if !ok {
		writeError(w, http.StatusForbidden, "inbox access requires the runtime owner's verified human trigger")
		return false
	}
	return true
}

// logAgentInboxWrite records which agent changed which human's inbox, so a
// change made on the owner's behalf can be traced to the run that made it.
// Human writes need no extra record.
func logAgentInboxWrite(r *http.Request, action string, attrs ...any) {
	if r.Header.Get("X-Actor-Source") != "task_token" {
		return
	}
	attrs = append([]any{"action", action, "agent_id", r.Header.Get("X-Agent-ID"), "task_id", r.Header.Get("X-Task-ID")}, attrs...)
	slog.Info("inbox: agent write", append(logger.RequestAttrs(r), attrs...)...)
}

// ListArchivedInbox returns the recipient's archived notifications, backing the
// inbox's "Archived" sub-view. Kept as its own endpoint rather than a flag on
// ListInbox so installed clients keep their current contract, and so the
// unbounded archive never rides along with the main list.
//
// The query drops any issue that also has an active row, keeping this list and
// the main inbox mutually exclusive per issue group. It selects at most 200
// groups and returns only each group's newest row plus its optional comment
// anchor — see the query comment for both the bound and the grouping contract.
func (h *Handler) ListArchivedInbox(w http.ResponseWriter, r *http.Request) {
	r, cancel := h.inboxReadRequest(r)
	defer cancel()
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	workspaceID := ctxWorkspaceID(r.Context())
	includeWorkspaceOwned := r.URL.Query().Get("include_workspace_owned") != "false"
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}

	if !h.requireInboxOwnerAccess(w, r, userID, wsUUID) {
		return
	}

	hidden, ok := h.requestInboxHiddenProjects(w, r, workspaceID)
	if !ok {
		return
	}
	items, err := runInboxRead(r.Context(), h, "archived", func(ctx context.Context, q *db.Queries) ([]db.ListArchivedInboxItemsRow, error) {
		return q.ListArchivedInboxItems(ctx, db.ListArchivedInboxItemsParams{
			WorkspaceID:      wsUUID,
			RecipientType:    "member",
			RecipientID:      parseUUID(userID),
			HiddenProjectIds: hidden.Param(),
		})
	})
	if err != nil {
		writeInboxReadError(w, err, "failed to list archived inbox")
		return
	}

	issuePrefix := h.getIssuePrefix(r.Context(), wsUUID)
	policy, windowEnabled := h.issueWindowPolicy(r.Context(), wsUUID)
	issueIDs := make([]pgtype.UUID, 0, len(items))
	for _, item := range items {
		if item.IssueID.Valid {
			issueIDs = append(issueIDs, item.IssueID)
		}
	}
	var visible map[pgtype.UUID]struct{}
	if h.ProjectAuth != nil && h.ProjectAuth.Enabled() {
		visible, err = h.visibleIssueIDsByProjectPermissionWithWorkspaceScope(r.Context(), wsUUID, parseUUID(userID), issueIDs, includeWorkspaceOwned)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to list archived inbox")
			return
		}
	}
	if windowEnabled && policy.action == entitlement.ActionEnforce {
		windowVisible, windowErr := h.visibleIssueIDSet(r.Context(), wsUUID, policy, issueIDs)
		if windowErr != nil {
			writeError(w, http.StatusInternalServerError, "failed to list archived inbox")
			return
		}
		if visible == nil {
			visible = windowVisible
		} else {
			for id := range visible {
				if _, ok := windowVisible[id]; !ok {
					delete(visible, id)
				}
			}
		}
	} else if windowEnabled {
		h.observeIssueWindow(r.Context(), wsUUID, policy, issueIDs, "inbox")
	}
	resp := make([]InboxItemResponse, 0, len(items))
	for _, item := range items {
		if item.IssueID.Valid && visible != nil {
			if _, ok := visible[item.IssueID]; !ok {
				continue
			}
		}
		resp = append(resp, archivedInboxRowToResponse(item, issuePrefix))
	}

	writeJSON(w, http.StatusOK, resp)
}

// MarkInboxRead reads the item and, when it belongs to an issue, every other
// unread active item the caller has on that issue: selecting a row in the inbox
// opens the whole issue (MUL-8618, see the query comment).
func (h *Handler) MarkInboxRead(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	prev, ok := h.loadInboxItemForUser(w, r, id)
	if !ok {
		return
	}
	row, err := h.Queries.MarkInboxRead(r.Context(), prev.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to mark read")
		return
	}
	item := row.InboxItem
	count := row.SiblingsRead + changedCount(!prev.Read)

	logAgentInboxWrite(r, "read", "item_id", uuidToString(item.ID), "count", count)
	userID := requestUserID(r)
	workspaceID := uuidToString(item.WorkspaceID)
	h.publish(protocol.EventInboxRead, workspaceID, "member", userID, map[string]any{
		"item_id":      uuidToString(item.ID),
		"recipient_id": uuidToString(item.RecipientID),
	})

	resp := h.enrichInboxResponse(r, inboxToResponse(item), item.IssueID)
	writeJSON(w, http.StatusOK, inboxWriteResponse{resp, count})
}

// MarkInboxUnread flips a notification back to unread, the inverse of
// MarkInboxRead. It exists so a user can park something they opened but did not
// act on: the inbox auto-marks an item read the moment it is selected, which
// otherwise makes "opened" and "handled" the same signal.
//
// Scope is the single item, the newest one the row shows, unlike MarkInboxRead
// — see the query comment.
func (h *Handler) MarkInboxUnread(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	prev, ok := h.loadInboxItemForUser(w, r, id)
	if !ok {
		return
	}
	item, err := h.Queries.MarkInboxUnread(r.Context(), prev.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to mark unread")
		return
	}

	count := changedCount(prev.Read)
	logAgentInboxWrite(r, "unread", "item_id", uuidToString(item.ID), "count", count)
	userID := requestUserID(r)
	workspaceID := uuidToString(item.WorkspaceID)
	h.publish(protocol.EventInboxUnread, workspaceID, "member", userID, map[string]any{
		"item_id":      uuidToString(item.ID),
		"recipient_id": uuidToString(item.RecipientID),
	})

	resp := h.enrichInboxResponse(r, inboxToResponse(item), item.IssueID)
	writeJSON(w, http.StatusOK, inboxWriteResponse{resp, count})
}

// DeleteInboxItem is human-only: deletion cannot be undone, unlike every other
// inbox change, so agents acting for the owner may archive but not delete.
func (h *Handler) DeleteInboxItem(w http.ResponseWriter, r *http.Request) {
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "deleting notifications is only available to human actors")
		return
	}
	item, ok := h.loadInboxItemForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	if !h.requireIssueIDVisible(w, r, uuidToString(item.WorkspaceID), item.IssueID, http.StatusNotFound, "inbox item not found") {
		return
	}
	count, err := h.Queries.DeleteInboxGroup(r.Context(), db.DeleteInboxGroupParams{
		ID:          item.ID,
		WorkspaceID: item.WorkspaceID,
		RecipientID: item.RecipientID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to delete notification")
		return
	}
	h.publish(protocol.EventInboxDeleted, uuidToString(item.WorkspaceID), "member", requestUserID(r), map[string]any{
		"item_id":      uuidToString(item.ID),
		"recipient_id": uuidToString(item.RecipientID),
		"count":        count,
	})
	writeJSON(w, http.StatusOK, map[string]any{"count": count})
}

func (h *Handler) ArchiveInboxItem(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	prev, ok := h.loadInboxItemForUser(w, r, id)
	if !ok {
		return
	}
	item, err := h.Queries.ArchiveInboxItem(r.Context(), prev.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to archive")
		return
	}

	// 2026-10-20 coder(lq): Requests are independent actions; ordinary task
	// activity still dismisses its siblings together.
	count := changedCount(!prev.Archived)
	if item.IssueID.Valid && item.Type != "task_access_request" {
		siblings, _ := h.Queries.ArchiveInboxByIssue(r.Context(), db.ArchiveInboxByIssueParams{
			WorkspaceID:   item.WorkspaceID,
			RecipientType: item.RecipientType,
			RecipientID:   item.RecipientID,
			IssueID:       item.IssueID,
		})
		count += siblings
	}

	logAgentInboxWrite(r, "archive", "item_id", uuidToString(item.ID), "issue_id", uuidToPtr(item.IssueID), "count", count)
	userID := requestUserID(r)
	workspaceID := uuidToString(item.WorkspaceID)
	h.publish(protocol.EventInboxArchived, workspaceID, "member", userID, map[string]any{
		"item_id":      uuidToString(item.ID),
		"issue_id":     uuidToPtr(item.IssueID),
		"recipient_id": uuidToString(item.RecipientID),
	})

	resp := h.enrichInboxResponse(r, inboxToResponse(item), item.IssueID)
	writeJSON(w, http.StatusOK, inboxWriteResponse{resp, count})
}

// UnarchiveInboxItem restores an archived notification to the main inbox. It is
// the inverse of ArchiveInboxItem and mirrors its issue-level scope: archiving
// one item archives every sibling for the same issue, so restoring brings the
// whole group back.
//
// `read` is untouched on purpose. An item archived while unread comes back
// unread, which raises the unread badge again — the badge only ever counted
// non-archived items, so restoring one is a real addition, not a bug.
func (h *Handler) UnarchiveInboxItem(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	prev, ok := h.loadInboxItemForUser(w, r, id)
	if !ok {
		return
	}
	item, err := h.Queries.UnarchiveInboxItem(r.Context(), prev.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to unarchive")
		return
	}

	// 2026-10-20 coder(lq): Restore only the selected notification group.
	count := changedCount(prev.Archived)
	if item.IssueID.Valid && item.Type != "task_access_request" {
		siblings, _ := h.Queries.UnarchiveInboxByIssue(r.Context(), db.UnarchiveInboxByIssueParams{
			WorkspaceID:   item.WorkspaceID,
			RecipientType: item.RecipientType,
			RecipientID:   item.RecipientID,
			IssueID:       item.IssueID,
		})
		count += siblings
	}

	logAgentInboxWrite(r, "unarchive", "item_id", uuidToString(item.ID), "issue_id", uuidToPtr(item.IssueID), "count", count)
	userID := requestUserID(r)
	workspaceID := uuidToString(item.WorkspaceID)
	h.publish(protocol.EventInboxUnarchived, workspaceID, "member", userID, map[string]any{
		"item_id":      uuidToString(item.ID),
		"issue_id":     uuidToPtr(item.IssueID),
		"recipient_id": uuidToString(item.RecipientID),
	})

	resp := h.enrichInboxResponse(r, inboxToResponse(item), item.IssueID)
	writeJSON(w, http.StatusOK, inboxWriteResponse{resp, count})
}

func (h *Handler) CountUnreadInbox(w http.ResponseWriter, r *http.Request) {
	r, cancel := h.inboxReadRequest(r)
	defer cancel()
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	workspaceID := ctxWorkspaceID(r.Context())
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	if !h.requireInboxOwnerAccess(w, r, userID, wsUUID) {
		return
	}

	// The window/policy count paths run their own SQL, so they take the same
	// capacity permit as runInboxRead rather than bypassing it.
	release, err := h.inboxReadGuard().Acquire(r.Context(), "unread_count")
	if err != nil {
		writeInboxReadError(w, err, "failed to count unread inbox")
		return
	}
	defer release()

	var count int64
	includeWorkspaceOwned := r.URL.Query().Get("include_workspace_owned") != "false"
	policy, windowEnabled := h.issueWindowPolicy(r.Context(), wsUUID)
	if windowEnabled && policy.action == entitlement.ActionEnforce {
		count, err = h.countUnreadInboxWithinWindow(r.Context(), wsUUID, parseUUID(userID), policy, includeWorkspaceOwned)
	} else if h.ProjectAuth != nil && h.ProjectAuth.Enabled() {
		count, err = h.countUnreadInboxWithinProjectPermissions(r.Context(), wsUUID, parseUUID(userID), includeWorkspaceOwned)
	} else {
		// Project-private overlay still applies to the uncapped notification
		// count, so the badge cannot reveal hidden-project activity.
		hidden, ok := h.requestHiddenProjects(w, r, workspaceID)
		if !ok {
			return
		}
		count, err = h.Queries.CountUnreadInbox(r.Context(), db.CountUnreadInboxParams{
			WorkspaceID:      wsUUID,
			RecipientType:    "member",
			RecipientID:      parseUUID(userID),
			HiddenProjectIds: hidden.Param(),
		})
	}
	if err != nil {
		writeInboxReadError(w, err, "failed to count unread inbox")
		return
	}

	writeJSON(w, http.StatusOK, map[string]int64{"count": count})
}

// InboxWorkspaceUnreadResponse is one workspace's unread inbox count in the
// cross-workspace summary.
type InboxWorkspaceUnreadResponse struct {
	WorkspaceID string `json:"workspace_id"`
	Count       int64  `json:"count"`
}

// UnreadInboxSummary returns per-workspace unread inbox counts across every
// workspace the user belongs to. The sidebar uses it to light a dot on the
// workspace switcher when a workspace OTHER than the active one has unread
// items, without fetching each workspace's full inbox list. For a human
// credential it is account-level by nature: it ignores the active workspace
// and keys only on the authenticated user.
//
// A task credential is bound to one workspace. Its access is verified there,
// and the response is limited to that workspace's row, so an agent the owner
// triggered in one workspace never learns the owner's other workspace IDs or
// their unread counts.
func (h *Handler) UnreadInboxSummary(w http.ResponseWriter, r *http.Request) {
	r, cancel := h.inboxReadRequest(r)
	defer cancel()
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	var boundWorkspace pgtype.UUID
	// Machine credentials (task token or cloud PAT) are bound to one workspace
	// and must prove they act for the runtime owner's human trigger. A human
	// member gets the account-wide summary.
	if actorSource := r.Header.Get("X-Actor-Source"); actorSource == "task_token" || actorSource == "cloud_pat" {
		wsUUID, ok := parseUUIDOrBadRequest(w, ctxWorkspaceID(r.Context()), "workspace id")
		if !ok || !h.requireInboxOwnerAccess(w, r, userID, wsUUID) {
			return
		}
		boundWorkspace = wsUUID
	}

	includeWorkspaceOwned := r.URL.Query().Get("include_workspace_owned") != "false"
	value, err := h.inboxReadGuard().Summary(r.Context(), userID, func(ctx context.Context) (any, error) {
		return runInboxRead(ctx, h, "summary", func(ctx context.Context, q *db.Queries) ([]db.CountUnreadInboxByWorkspaceRow, error) {
			return q.CountUnreadInboxByWorkspace(ctx, parseUUID(userID))
		})
	})
	if err != nil {
		writeInboxReadError(w, err, "failed to summarize unread inbox")
		return
	}

	// The guard coalesces concurrent summary requests per user, so the value
	// here may come from a query another caller started: the owner's own
	// client or a task bound to a different workspace. It is always the
	// account-wide summary; a task credential takes only its bound
	// workspace's row from it, into a new slice, so the shared value stays
	// whole for every other caller of the same coalesced query.
	rows := value.([]db.CountUnreadInboxByWorkspaceRow)

	projectCounts := map[pgtype.UUID]int64(nil)
	if h.ProjectAuth != nil && h.ProjectAuth.Enabled() {
		projectCounts, err = h.unreadInboxCountsWithinProjectPermissions(r.Context(), parseUUID(userID), includeWorkspaceOwned)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to summarize unread inbox")
			return
		}
	}

	type workspacePolicy struct {
		policy      issueWindowPolicy
		legacyCount int64
	}
	// A task credential only ever sees its bound workspace's row.
	if boundWorkspace.Valid {
		// Copy: the guard shares this slice between coalesced callers, so an
		// in-place filter would truncate the account-wide result for everyone
		// else (including the owner request that started the query).
		filtered := make([]db.CountUnreadInboxByWorkspaceRow, 0, len(rows))
		for _, row := range rows {
			if row.WorkspaceID == boundWorkspace {
				filtered = append(filtered, row)
			}
		}
		rows = filtered
	}
	policies := make(map[pgtype.UUID]workspacePolicy, len(rows))
	workspaceIDs := make([]pgtype.UUID, 0, len(rows))
	limits := make([]int64, 0, len(rows))
	for _, row := range rows {
		if policy, enabled := h.issueWindowPolicy(r.Context(), row.WorkspaceID); enabled {
			policies[row.WorkspaceID] = workspacePolicy{policy: policy, legacyCount: row.Count}
			workspaceIDs = append(workspaceIDs, row.WorkspaceID)
			limits = append(limits, policy.limit)
		}
	}
	windowedCounts := map[pgtype.UUID]int64{}
	if len(workspaceIDs) > 0 {
		windowedCounts, err = h.unreadInboxCountsWithinWindows(r.Context(), parseUUID(userID), workspaceIDs, limits, includeWorkspaceOwned)
		if err != nil {
			failClosed := false
			for _, item := range policies {
				if item.policy.action == entitlement.ActionEnforce {
					failClosed = true
				} else {
					h.recordIssueWindow(item.policy.action, "inbox_summary", "error")
				}
			}
			if failClosed {
				writeError(w, http.StatusInternalServerError, "failed to summarize unread inbox")
				return
			}
			slog.Warn("observe unread inbox summary window failed", "error", err)
		}
	}

	resp := make([]InboxWorkspaceUnreadResponse, 0, len(rows))
	for _, row := range rows {
		count := row.Count
		if projectCounts != nil {
			count = projectCounts[row.WorkspaceID]
		}
		if item, enabled := policies[row.WorkspaceID]; enabled && err == nil {
			windowed := windowedCounts[row.WorkspaceID]
			if item.policy.action == entitlement.ActionEnforce {
				count = windowed
			} else if windowed == item.legacyCount {
				h.recordIssueWindow(item.policy.action, "inbox_summary", "allowed")
			} else {
				h.recordIssueWindow(item.policy.action, "inbox_summary", "would_block")
			}
		}
		if count == 0 {
			continue
		}
		resp = append(resp, InboxWorkspaceUnreadResponse{
			WorkspaceID: uuidToString(row.WorkspaceID),
			Count:       count,
		})
	}

	writeJSON(w, http.StatusOK, resp)
}

func (h *Handler) countUnreadInboxWithinWindow(ctx context.Context, workspaceID, recipientID pgtype.UUID, policy issueWindowPolicy, includeWorkspaceOwned bool) (int64, error) {
	query := unreadInboxCountSQL(true, h.ProjectAuth != nil && h.ProjectAuth.Enabled(), includeWorkspaceOwned)
	var count int64
	err := h.DB.QueryRow(ctx, query, workspaceID, recipientID, policy.limit).Scan(&count)
	return count, err
}

func (h *Handler) countUnreadInboxWithinProjectPermissions(ctx context.Context, workspaceID, recipientID pgtype.UUID, includeWorkspaceOwned bool) (int64, error) {
	var count int64
	err := h.DB.QueryRow(ctx, unreadInboxCountSQL(false, true, includeWorkspaceOwned), workspaceID, recipientID).Scan(&count)
	return count, err
}

// unreadInboxCountsWithinWindows preserves CountUnreadInboxByWorkspace's
// DISTINCT ON semantics while applying every enabled workspace policy in one
// database round trip. Observe callers use the result only for telemetry; the
// legacy response remains untouched.
func (h *Handler) unreadInboxCountsWithinWindows(ctx context.Context, recipientID pgtype.UUID, workspaceIDs []pgtype.UUID, limits []int64, includeWorkspaceOwned bool) (map[pgtype.UUID]int64, error) {
	query := unreadInboxWindowSummarySQL(h.ProjectAuth != nil && h.ProjectAuth.Enabled(), includeWorkspaceOwned)

	rows, err := h.DB.Query(ctx, query, workspaceIDs, limits, recipientID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	counts := make(map[pgtype.UUID]int64, len(workspaceIDs))
	for rows.Next() {
		var workspaceID pgtype.UUID
		var count int64
		if err := rows.Scan(&workspaceID, &count); err != nil {
			return nil, err
		}
		counts[workspaceID] = count
	}
	return counts, rows.Err()
}

// 2026-08-27 coder(lq): Cross-workspace unread summaries must apply the same
// project scope as the active-workspace inbox, otherwise the workspace switcher
// can reveal hidden-project activity through its badge.
func (h *Handler) unreadInboxCountsWithinProjectPermissions(ctx context.Context, recipientID pgtype.UUID, includeWorkspaceOwned bool) (map[pgtype.UUID]int64, error) {
	// 2026-10-09 coder(lq): Deduplicate recipient notifications before ACL
	// evaluation, then authorize only unread task IDs once per workspace.
	visibilityCTEs := issueVisibilityCandidateCTEDefs("policy.workspace_id", "$1", includeWorkspaceOwned,
		"i.id IN (SELECT n.issue_id FROM newest n WHERE n.workspace_id = policy.workspace_id AND n.read = false)")
	query := fmt.Sprintf(`WITH newest AS MATERIALIZED (
		SELECT DISTINCT ON (i.workspace_id, CASE WHEN i.type = 'task_access_request' THEN i.id ELSE COALESCE(i.issue_id, i.id) END)
			i.workspace_id, i.issue_id, i.read
		FROM inbox_item i
		JOIN member m ON m.workspace_id = i.workspace_id AND m.user_id = i.recipient_id
		WHERE i.recipient_type = 'member' AND i.recipient_id = $1
		  AND i.archived = false AND %s
		ORDER BY i.workspace_id, CASE WHEN i.type = 'task_access_request' THEN i.id ELSE COALESCE(i.issue_id, i.id) END, i.created_at DESC
	), visible AS MATERIALIZED (
		SELECT policy.workspace_id, permitted.id
		FROM (SELECT DISTINCT workspace_id FROM newest WHERE read = false AND issue_id IS NOT NULL) policy
		CROSS JOIN LATERAL (WITH %s SELECT id FROM issue_auth_visible) permitted
	)
	SELECT n.workspace_id, count(*)::bigint AS count FROM newest n
	WHERE n.read = false AND (n.issue_id IS NULL OR EXISTS (
		SELECT 1 FROM visible v WHERE v.workspace_id = n.workspace_id AND v.id = n.issue_id
	)) GROUP BY n.workspace_id`, inboxIssueNotArchivedPredicate("i"), visibilityCTEs)
	rows, err := h.DB.Query(ctx, query, recipientID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	counts := make(map[pgtype.UUID]int64)
	for rows.Next() {
		var workspaceID pgtype.UUID
		var count int64
		if err := rows.Scan(&workspaceID, &count); err != nil {
			return nil, err
		}
		counts[workspaceID] = count
	}
	return counts, rows.Err()
}

func (h *Handler) MarkAllInboxRead(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	workspaceID := ctxWorkspaceID(r.Context())
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	if !h.requireInboxOwnerAccess(w, r, userID, wsUUID) {
		return
	}

	count, err := h.Queries.MarkAllInboxRead(r.Context(), db.MarkAllInboxReadParams{
		WorkspaceID: wsUUID,
		RecipientID: parseUUID(userID),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to mark all inbox read")
		return
	}

	slog.Info("inbox: mark all read", append(logger.RequestAttrs(r), "user_id", userID, "count", count)...)
	logAgentInboxWrite(r, "mark_all_read", "count", count)
	h.publish(protocol.EventInboxBatchRead, workspaceID, "member", userID, map[string]any{
		"recipient_id": userID,
		"count":        count,
	})

	writeJSON(w, http.StatusOK, map[string]any{"count": count})
}

// MarkIssueInboxRead marks every unread active notification the caller has on
// one issue read (see MarkInboxReadByIssue). The client calls it while the
// issue is on screen outside the inbox, so reading an issue anywhere also
// reads it in the inbox (MUL-8588). The update
// is scoped to the caller's own rows, so an issue id from another workspace
// matches nothing.
func (h *Handler) MarkIssueInboxRead(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	workspaceID := ctxWorkspaceID(r.Context())
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	issueUUID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "issueId"), "issue id")
	if !ok {
		return
	}
	if !h.requireInboxOwnerAccess(w, r, userID, wsUUID) {
		return
	}
	// Notifications about an issue in a private project the caller can no
	// longer see stay hidden (MUL-8472): the issue answers like a missing one,
	// which has nothing to mark.
	hidden, err := h.issueInHiddenProject(r, workspaceID, issueUUID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to resolve project access")
		return
	}
	if hidden {
		writeJSON(w, http.StatusOK, map[string]any{"count": 0})
		return
	}

	count, err := h.Queries.MarkInboxReadByIssue(r.Context(), db.MarkInboxReadByIssueParams{
		WorkspaceID: wsUUID,
		RecipientID: parseUUID(userID),
		IssueID:     issueUUID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to mark issue inbox read")
		return
	}
	logAgentInboxWrite(r, "read_issue", "issue_id", uuidToString(issueUUID), "count", count)

	// Opening an issue with nothing unread is the common case. It changes no
	// row, so it must not make every open client refetch its inbox.
	if count > 0 {
		h.publish(protocol.EventInboxBatchRead, workspaceID, "member", userID, map[string]any{
			"recipient_id": userID,
			"count":        count,
			"issue_id":     uuidToString(issueUUID),
		})
	}

	writeJSON(w, http.StatusOK, map[string]any{"count": count})
}

func (h *Handler) ArchiveAllInbox(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	workspaceID := ctxWorkspaceID(r.Context())
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	if !h.requireInboxOwnerAccess(w, r, userID, wsUUID) {
		return
	}

	count, err := h.Queries.ArchiveAllInbox(r.Context(), db.ArchiveAllInboxParams{
		WorkspaceID: wsUUID,
		RecipientID: parseUUID(userID),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to archive all inbox")
		return
	}

	slog.Info("inbox: archive all", append(logger.RequestAttrs(r), "user_id", userID, "count", count)...)
	logAgentInboxWrite(r, "archive_all", "count", count)
	h.publish(protocol.EventInboxBatchArchived, workspaceID, "member", userID, map[string]any{
		"recipient_id": userID,
		"count":        count,
	})

	writeJSON(w, http.StatusOK, map[string]any{"count": count})
}

func (h *Handler) ArchiveAllReadInbox(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	workspaceID := ctxWorkspaceID(r.Context())
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	if !h.requireInboxOwnerAccess(w, r, userID, wsUUID) {
		return
	}

	count, err := h.Queries.ArchiveAllReadInbox(r.Context(), db.ArchiveAllReadInboxParams{
		WorkspaceID: wsUUID,
		RecipientID: parseUUID(userID),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to archive all read inbox")
		return
	}

	slog.Info("inbox: archive all read", append(logger.RequestAttrs(r), "user_id", userID, "count", count)...)
	logAgentInboxWrite(r, "archive_all_read", "count", count)
	h.publish(protocol.EventInboxBatchArchived, workspaceID, "member", userID, map[string]any{
		"recipient_id": userID,
		"count":        count,
	})

	writeJSON(w, http.StatusOK, map[string]any{"count": count})
}

func (h *Handler) ArchiveCompletedInbox(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	workspaceID := ctxWorkspaceID(r.Context())
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	if !h.requireInboxOwnerAccess(w, r, userID, wsUUID) {
		return
	}

	terminalStatusKeys, err := h.terminalIssueStatusKeys(r.Context(), wsUUID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to resolve status categories")
		return
	}
	count, err := h.Queries.ArchiveCompletedInbox(r.Context(), db.ArchiveCompletedInboxParams{
		WorkspaceID:        wsUUID,
		RecipientID:        parseUUID(userID),
		TerminalStatusKeys: terminalStatusKeys,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to archive completed inbox")
		return
	}

	slog.Info("inbox: archive completed", append(logger.RequestAttrs(r), "user_id", userID, "count", count)...)
	logAgentInboxWrite(r, "archive_completed", "count", count)
	h.publish(protocol.EventInboxBatchArchived, workspaceID, "member", userID, map[string]any{
		"recipient_id": userID,
		"count":        count,
	})

	writeJSON(w, http.StatusOK, map[string]any{"count": count})
}
