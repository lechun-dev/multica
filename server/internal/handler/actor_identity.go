package handler

import (
	"context"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type agentDisplayIdentity struct {
	Name      string
	AvatarURL string
}

// 2026-12-10 coder(lq): Authorized issue, timeline and run responses share one
// scoped display lookup; a name never grants directory, profile or invoke access.
// Callers retain their own required vs best-effort enrichment error policy.
func (h *Handler) loadAgentDisplayIdentities(ctx context.Context, workspaceID pgtype.UUID, actorIDs []string) (map[string]agentDisplayIdentity, error) {
	identities := make(map[string]agentDisplayIdentity)
	seen := make(map[pgtype.UUID]struct{})
	ids := make([]pgtype.UUID, 0, len(actorIDs))
	for _, actorID := range actorIDs {
		id, err := util.ParseUUID(actorID)
		if err != nil {
			continue
		}
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		return identities, nil
	}
	rows, err := h.Queries.GetAgentsByIDsInWorkspace(ctx, db.GetAgentsByIDsInWorkspaceParams{WorkspaceID: workspaceID, Ids: ids})
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		identity := agentDisplayIdentity{Name: row.Name}
		if row.AvatarUrl.Valid {
			identity.AvatarURL = h.resolveAvatarURL(row.AvatarUrl.String)
		}
		identities[uuidToString(row.ID)] = identity
	}
	return identities, nil
}

func (h *Handler) hydrateTaskAgents(ctx context.Context, workspaceID pgtype.UUID, tasks []AgentTaskResponse) {
	ids := make([]string, 0, len(tasks))
	for _, task := range tasks {
		ids = append(ids, task.AgentID)
	}
	identities, err := h.loadAgentDisplayIdentities(ctx, workspaceID, ids)
	if err != nil {
		return
	}
	for i := range tasks {
		identity := identities[tasks[i].AgentID]
		tasks[i].AgentName = identity.Name
		tasks[i].AgentAvatarURL = identity.AvatarURL
	}
}
