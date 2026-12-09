package handler

import (
	"context"

	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// 2026-10-09 coder(lq): Queued does not prove saturation. Batch-load the same active states counted by claim admission; failed lookups remain neutral and never break the issue page.
func (h *Handler) hydrateTaskQueueReasons(ctx context.Context, tasks []AgentTaskResponse) {
	// 2026-12-09 coder(lq): Batch only agents represented by queued responses;
	// capacity still counts all their admitted work, not just visible page rows.
	candidates := make(map[string]map[string]struct{})
	for _, task := range tasks {
		if task.Status == "queued" {
			if candidates[task.WorkspaceID] == nil {
				candidates[task.WorkspaceID] = make(map[string]struct{})
			}
			candidates[task.WorkspaceID][task.AgentID] = struct{}{}
		}
	}
	workspaces := make(map[string]map[string]string)
	for workspaceID, candidates := range candidates {
		agentIDs := make([]pgtype.UUID, 0, len(candidates))
		for id := range candidates {
			agentIDs = append(agentIDs, parseUUID(id))
		}
		reasons := make(map[string]string, len(candidates))
		rows, err := h.Queries.ListAgentTaskCapacity(ctx, db.ListAgentTaskCapacityParams{
			WorkspaceID: parseUUID(workspaceID), AgentIds: agentIDs,
		})
		if err == nil {
			for _, row := range rows {
				reasons[uuidToString(row.AgentID)] = taskQueueReason(row.ActiveTaskCount, row.MaxConcurrentTasks)
			}
		}
		workspaces[workspaceID] = reasons
	}
	for i := range tasks {
		task := &tasks[i]
		if task.Status != "queued" {
			continue
		}
		task.QueueReason = workspaces[task.WorkspaceID][task.AgentID]
		if task.QueueReason == "" {
			task.QueueReason = "awaiting_claim"
		}
	}
}
