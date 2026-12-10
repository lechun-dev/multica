import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../api";
import type { Agent, Squad, Workspace } from "../types";

export const workspaceKeys = {
  all: (wsId: string) => ["workspaces", wsId] as const,
  list: () => ["workspaces", "list"] as const,
  members: (wsId: string) => ["workspaces", wsId, "members"] as const,
  invitations: (wsId: string) => ["workspaces", wsId, "invitations"] as const,
  shareLinks: (wsId: string) => ["workspaces", wsId, "share-links"] as const,
  myInvitations: () => ["invitations", "mine"] as const,
  agents: (wsId: string) => ["workspaces", wsId, "agents"] as const,
  agent: (wsId: string, agentId: string) =>
    ["workspaces", wsId, "agents", "detail", agentId] as const,
  agentProfiles: (wsId: string, viewerId?: string) =>
    ["workspaces", wsId, "agents", "profile", viewerId] as const,
  squads: (wsId: string) => ["workspaces", wsId, "squads"] as const,
  // Per-squad member status. Lives under the workspace key tree so
  // workspace switches naturally drop the cache, and so a broad
  // `["workspaces", wsId, "squads"]` invalidation covers it.
  squadMemberStatus: (wsId: string, squadId: string) =>
    ["workspaces", wsId, "squads", squadId, "members-status"] as const,
  skills: (wsId: string) => ["workspaces", wsId, "skills"] as const,
  assigneeFrequency: (wsId: string) => ["workspaces", wsId, "assignee-frequency"] as const,
  mcpServers: (wsId: string) => ["workspaces", wsId, "mcp-servers"] as const,
};

export function workspaceListOptions() {
  return queryOptions({
    queryKey: workspaceKeys.list(),
    queryFn: () => api.listWorkspaces(),
  });
}

/** Resolves the workspace whose slug matches, from the cached workspace list. */
export function workspaceBySlugOptions(slug: string) {
  return queryOptions({
    ...workspaceListOptions(),
    select: (list: Workspace[]) => list.find((w) => w.slug === slug) ?? null,
  });
}

export function memberListOptions(wsId: string) {
  return queryOptions({
    queryKey: workspaceKeys.members(wsId),
    queryFn: () => api.listMembers(wsId),
  });
}

const agentAvailabilityRecheckMs = 5 * 60_000;

export function agentListOptions(wsId: string) {
  return queryOptions({
    queryKey: workspaceKeys.agents(wsId),
    queryFn: () =>
      api.listAgents({ workspace_id: wsId, include_archived: true }),
    staleTime: agentAvailabilityRecheckMs,
    refetchOnWindowFocus: true,
    // 2026-12-10 coder(lq): Only unstable projections age without a WS event.
    // Recheck after the server's five-minute grace window without exposing a
    // private runtime's heartbeat. Anchor to the read so new observers cannot
    // postpone it; online/offline directories rely on events and reconnects.
    refetchInterval: (query) => {
      if (
        query.state.status !== "success" ||
        query.state.fetchStatus !== "idle" ||
        !query.state.data?.some(
          (agent) => !agent.archived_at && agent.runtime_availability === "unstable",
        )
      ) {
        return false;
      }
      return Math.max(
        1,
        query.state.dataUpdatedAt + agentAvailabilityRecheckMs - Date.now(),
      );
    },
  });
}

export function agentDetailOptions(wsId: string, agentId: string) {
  return queryOptions({
    queryKey: workspaceKeys.agent(wsId, agentId),
    queryFn: () => api.getAgent(agentId),
    enabled: !!wsId && !!agentId,
    retry: false,
  });
}

// Only a server-authorized response can populate the profile for this viewer.
export function agentProfileOptions(wsId: string, agentId: string, viewerId?: string) {
  return queryOptions({
    queryKey: [...workspaceKeys.agentProfiles(wsId, viewerId), agentId] as const,
    queryFn: async (): Promise<Agent> => {
      try {
        const agent = await api.getAgent(agentId);
        if (agent.id === agentId && agent.workspace_id === wsId && agent.owner_id === viewerId) {
          return agent;
        }
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 403) throw error;
      }
      // The catalog endpoint verifies the exact workspace Owner role. Do not
      // trust the invocation directory or cached membership for authorization.
      const detail = await api.getOwnerAgentDetail(wsId, agentId);
      if (!detail?.profile || detail.profile.id !== agentId || detail.profile.workspace_id !== wsId ||
          detail.id !== agentId || detail.owner_id !== detail.profile.owner_id ||
          detail.profile.owner_id === viewerId) {
        throw new Error("Agent profile could not be loaded");
      }
      return detail.profile;
    },
    enabled: !!wsId && !!agentId && !!viewerId,
    refetchOnMount: "always",
    retry: false,
  });
}

/** Owner-facing display metadata only. Keep out of the shared Agent cache. */
export function ownerAgentCatalogOptions(wsId: string, ownerId: string | undefined) {
  return queryOptions({
    queryKey: [...workspaceKeys.agents(wsId), "owner-catalog", ownerId] as const,
    queryFn: () => api.listOwnerAgentCatalog(wsId),
    enabled: !!wsId && !!ownerId,
    retry: false,
    // Private task lifecycle events may not reach the workspace Owner.
    // Refresh while this display query is in use, independently of the picker.
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
}

/**
 * Makes an authoritative agent response immediately visible to both agent
 * detail and list consumers. A cold list stays cold so one agent is never
 * mistaken for the complete workspace list.
 */
export function cacheAgentResponse(
  queryClient: QueryClient,
  wsId: string,
  agent: Agent,
  options: { insertIntoList?: boolean } = {},
) {
  queryClient.setQueryData(workspaceKeys.agent(wsId, agent.id), agent);
  queryClient.setQueryData<Agent[]>(workspaceKeys.agents(wsId), (current) => {
    if (!current) return current;
    const existingIndex = current.findIndex((item) => item.id === agent.id);
    if (existingIndex === -1) {
      return options.insertIntoList === false ? current : [...current, agent];
    }
    return current.map((item, index) =>
      index === existingIndex ? agent : item,
    );
  });
}

export function squadListOptions(wsId: string) {
  return queryOptions<Squad[]>({
    queryKey: workspaceKeys.squads(wsId),
    queryFn: () => api.listSquads(),
    enabled: !!wsId,
  });
}

// Per-squad members status snapshot. The freshness signal is the WS task /
// agent / runtime invalidation wired in use-realtime-sync (which broadly
// invalidates `["workspaces", wsId, "squads"]`); the staleTime is a
// tab-focus safety net.
export function squadMemberStatusOptions(wsId: string, squadId: string) {
  return queryOptions({
    queryKey: workspaceKeys.squadMemberStatus(wsId, squadId),
    queryFn: () => api.getSquadMemberStatus(squadId),
    enabled: !!wsId && !!squadId,
    staleTime: 30 * 1000,
    refetchOnWindowFocus: true,
  });
}

export function skillListOptions(wsId: string) {
  return queryOptions({
    queryKey: workspaceKeys.skills(wsId),
    queryFn: () => api.listSkills(),
  });
}

export function skillDetailOptions(wsId: string, skillId: string) {
  return queryOptions({
    queryKey: [...workspaceKeys.skills(wsId), skillId] as const,
    queryFn: () => api.getSkill(skillId),
    enabled: !!skillId,
  });
}

/**
 * Builds a `Map<skillId, Agent[]>` from the cached agent list. The server
 * already returns each agent with its full skill list inline, so no extra
 * request is needed — "which agents use skill X" is pure client-side fold.
 *
 * Exposed as a plain helper rather than a `queryOptions` with `select` so
 * the Map's identity is stable across unrelated agent-cache rerenders —
 * callers wrap this in `useMemo(..., [agents])` and only re-fold when the
 * agent array identity actually changes. Previously this was `{ select }`,
 * which returned a new Map every subscription tick and triggered cascading
 * re-renders on every `agent:updated` WS event.
 */
export function selectSkillAssignments(
  agents: Agent[] | undefined,
): Map<string, Agent[]> {
  const map = new Map<string, Agent[]>();
  if (!agents) return map;
  for (const a of agents) {
    if (a.archived_at) continue;
    for (const s of a.skills ?? []) {
      const existing = map.get(s.id);
      if (existing) existing.push(a);
      else map.set(s.id, [a]);
    }
  }
  return map;
}

export function invitationListOptions(wsId: string) {
  return queryOptions({
    queryKey: workspaceKeys.invitations(wsId),
    queryFn: () => api.listWorkspaceInvitations(wsId),
  });
}

export function shareLinkListOptions(wsId: string, enabled = true) {
  return queryOptions({
    queryKey: workspaceKeys.shareLinks(wsId),
    queryFn: () => api.listShareLinks(wsId),
    enabled: enabled && !!wsId,
  });
}

export function myInvitationListOptions() {
  return queryOptions({
    queryKey: workspaceKeys.myInvitations(),
    queryFn: () => api.listMyInvitations(),
  });
}

export function assigneeFrequencyOptions(wsId: string) {
  return queryOptions({
    queryKey: workspaceKeys.assigneeFrequency(wsId),
    queryFn: () => api.getAssigneeFrequency(),
  });
}

/**
 * The workspace's MCP server library. Fetched for plain members too — the
 * payload is names and transports only, and an agent owner needs to see what
 * is available to assign.
 */
export function workspaceMcpServersOptions(wsId: string) {
  return queryOptions({
    queryKey: workspaceKeys.mcpServers(wsId),
    queryFn: () => api.listWorkspaceMcpServers(wsId),
    enabled: wsId !== "",
  });
}

/** The workspace MCP servers assigned to one agent, with their toggles. */
export function agentMcpServersOptions(agentId: string) {
  return queryOptions({
    queryKey: ["agents", agentId, "mcp-servers"] as const,
    queryFn: () => api.listAgentMcpServers(agentId),
    enabled: agentId !== "",
  });
}

// Handover changes assignments and authorization projections together. Keys in
// these families carry workspace identity at position 1.
export async function invalidateMemberHandover(qc: QueryClient, workspaceId: string) {
  const families = new Set(["inbox", "issues", "projects", "dashboard", "project-members", "project-access-grants", "project-permissions", "issue-access-control", "issue-effective-access", "issue-access-requests", "effective-access-report"]);
  await Promise.all([
    qc.invalidateQueries({ queryKey: workspaceKeys.members(workspaceId) }),
    qc.invalidateQueries({ queryKey: workspaceKeys.assigneeFrequency(workspaceId) }),
    qc.invalidateQueries({ predicate: (query) => query.queryKey[1] === workspaceId && families.has(String(query.queryKey[0])) }),
  ]);
}
