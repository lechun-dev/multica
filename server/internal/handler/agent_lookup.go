package handler

import (
	"net/http"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// agentLookupResponse is the deliberately small projection used by CLI
// assignee/actor name resolution. It never carries prompt, runtime
// configuration, skills, availability or invocation targets.
type agentLookupResponse struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ListAgentLookup answers GET /api/agents/lookup.
//
// 2026-12-23 coder(lq): The CLI resolves agent names on every invocation and
// only reads id/name from the response. The full ListAgents projection reads
// every agent's prompt, runtime config and credentials and then loads
// availability, skills and invocation targets just so those callers can throw
// the result away. This endpoint keeps the same visibility filter (private
// agents stay hidden) but selects and serializes only four columns.
func (h *Handler) ListAgentLookup(w http.ResponseWriter, r *http.Request) {
	workspaceID := h.resolveWorkspaceID(r)
	member, ok := h.workspaceMember(w, r, workspaceID)
	if !ok {
		return
	}
	rows, err := h.Queries.ListAgentLookups(r.Context(), db.ListAgentLookupsParams{
		WorkspaceID:     parseUUID(workspaceID),
		IncludeArchived: r.URL.Query().Get("include_archived") == "true",
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list agents")
		return
	}
	// Visibility uses the same helpers as ListAgents: owner, public_to
	// invocation targets and the effective human originator of delegated
	// calls. The lookup selects only the fields those helpers read.
	agents := make([]db.Agent, len(rows))
	for index, row := range rows {
		agents[index] = db.Agent{
			ID:             row.ID,
			Name:           row.Name,
			OwnerID:        row.OwnerID,
			PermissionMode: row.PermissionMode,
		}
	}
	viewType, viewID := h.agentAccessPrincipal(r, workspaceID)
	targetsByAgent, ok := h.loadInvocationTargetsByAgent(r.Context(), agents)
	if !ok {
		writeError(w, http.StatusInternalServerError, "failed to load agent invocation targets")
		return
	}
	visible := make([]agentLookupResponse, 0, len(rows))
	for index, row := range rows {
		id := uuidToString(row.ID)
		if !actorAllowedToViewAgent(agents[index], targetsByAgent[id], viewType, viewID, member.Role) {
			continue
		}
		visible = append(visible, agentLookupResponse{ID: id, Name: row.Name})
	}
	writeJSON(w, http.StatusOK, visible)
}
