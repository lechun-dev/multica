package handler

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/projectauth"
)

// 2026-12-21 coder(lq): Proxy the authorized bytes; never redirect an integration bearer to object storage.
func (h *Handler) DownloadIssueFile(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "fileID"), "attachment id")
	if !ok {
		return
	}
	att, err := h.Queries.GetAttachment(r.Context(), db.GetAttachmentParams{ID: id, WorkspaceID: issue.WorkspaceID})
	if err != nil || !att.IssueID.Valid || att.IssueID != issue.ID || att.PendingComment || att.ChatSessionID.Valid {
		writeError(w, http.StatusNotFound, "attachment not found")
		return
	}
	if !h.requireAttachmentProjectPermission(w, r, uuidToString(issue.WorkspaceID), att.IssueID, att.CommentID, projectauth.View) {
		return
	}
	if h.Storage == nil {
		writeFeatureDisabled(w, "storage_not_configured", "storage not configured")
		return
	}
	h.proxyAttachmentDownload(w, r, att, h.Storage.KeyFromURL(att.Url), true)
}
