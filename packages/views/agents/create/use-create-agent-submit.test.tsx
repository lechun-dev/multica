// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_AGENT_DRAFT } from "@multica/core/agents";
import { I18nProvider } from "@multica/core/i18n/react";
import type { Agent } from "@multica/core/types";
import { workspaceKeys } from "@multica/core/workspace/queries";
import enAgents from "../../locales/en/agents.json";
import enCommon from "../../locales/en/common.json";
import enBilling from "../../locales/en/billing.json";
import { ApiError } from "@multica/core/api";
import { workspaceFeatureKeys } from "@multica/core/billing";

const mockCreateAgent = vi.hoisted(() => vi.fn());
const mockReplace = vi.hoisted(() => vi.fn());

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/paths", () => ({
  useWorkspacePaths: () => ({
    agentDetail: (agentId: string) => `/acme/agents/${agentId}`,
    squadDetail: (squadId: string) => `/acme/squads/${squadId}`,
    newAgentDone: (agentId: string) => `/acme/agents/new/done/${agentId}`,
  }),
}));

vi.mock("../../navigation", () => ({
  useNavigation: () => ({ replace: mockReplace }),
}));

vi.mock("@multica/core/api", () => {
  class ApiError extends Error {
    status: number;
    body: unknown;
    constructor(message: string, status: number, _statusText?: string, body?: unknown) {
      super(message);
      this.status = status;
      this.body = body;
    }
  }
  return {
    api: {
      createAgent: mockCreateAgent,
      addSquadMember: vi.fn(),
    },
    ApiError,
  };
});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn() },
}));

import { useCreateAgentSubmit } from "./use-create-agent-submit";

const CREATED_AGENT: Agent = {
  id: "agent-new",
  workspace_id: "ws-1",
  runtime_id: "runtime-1",
  name: "Blank agent",
  description: "",
  instructions: "",
  avatar_url: null,
  runtime_mode: "local",
  runtime_config: {},
  custom_args: [],
  visibility: "workspace",
  permission_mode: "public_to",
  invocation_targets: [{ target_type: "workspace", target_id: null }],
  status: "idle",
  max_concurrent_tasks: 1,
  model: "",
  owner_id: "user-1",
  skills: [],
  created_at: "2026-08-15T00:00:00Z",
  updated_at: "2026-08-15T00:00:00Z",
  archived_at: null,
  archived_by: null,
};

function wrapper(queryClient: QueryClient) {
  return function TestWrapper({ children }: { children: ReactNode }) {
    return (
<I18nProvider locale="en" resources={{ en: { agents: enAgents, common: enCommon, billing: enBilling } }}>
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      </I18nProvider>
    );
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockCreateAgent.mockResolvedValue(CREATED_AGENT);
});

describe("useCreateAgentSubmit cache handoff", () => {
  it.each(["workspace", "members"] as const)("requires fresh acknowledgement before creating a %s-shared agent", async (permissionScope) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function CreateHarness() {
      const submit = useCreateAgentSubmit({
        draft: { ...EMPTY_AGENT_DRAFT, name: "Shared agent", runtimeId: "runtime-1", permissionScope, memberIds: new Set(["member-1"]) },
        runtimeId: "runtime-1",
        squadId: null,
      });
      return <>{submit.sharingConfirmation}<button disabled={submit.creating} onClick={() => void submit.create()}>Create</button></>;
    }
    render(<CreateHarness />, { wrapper: wrapper(queryClient) });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    const confirm = await screen.findByRole("button", { name: "Confirm sharing" });
    expect(confirm).toBeDisabled();
    expect(mockCreateAgent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox", { name: /I understand/ }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" })).toBeEnabled());
    expect(mockCreateAgent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("button", { name: "Confirm sharing" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /I understand/ }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm sharing" }));
    await waitFor(() => expect(mockCreateAgent).toHaveBeenCalledOnce());
    expect(mockCreateAgent.mock.calls[0]?.[0]).toMatchObject({
      permission_mode: "public_to",
      invocation_targets: permissionScope === "workspace" ? [{ target_type: "workspace" }] : [{ target_type: "member", target_id: "member-1" }],
    });
  });

  it("hydrates list and detail before navigating without awaiting reconciliation", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData<Agent[]>(workspaceKeys.agents("ws-1"), []);

    // A slow list reconciliation must not gate the detail route.
    vi.spyOn(queryClient, "invalidateQueries").mockReturnValue(
      new Promise<void>(() => {}),
    );
    let navigationSnapshot:
      | { path: string; list: Agent[] | undefined; detail: Agent | undefined }
      | undefined;
    mockReplace.mockImplementation((path: string) => {
      navigationSnapshot = {
        path,
        list: queryClient.getQueryData<Agent[]>(
          workspaceKeys.agents("ws-1"),
        ),
        detail: queryClient.getQueryData<Agent>(
          workspaceKeys.agent("ws-1", CREATED_AGENT.id),
        ),
      };
    });

    const { result } = renderHook(
      () =>
        useCreateAgentSubmit({
          draft: {
            ...EMPTY_AGENT_DRAFT,
            name: CREATED_AGENT.name,
            runtimeId: CREATED_AGENT.runtime_id,
          },
          runtimeId: CREATED_AGENT.runtime_id,
          squadId: null,
        }),
      { wrapper: wrapper(queryClient) },
    );

    await act(async () => {
      await result.current.create();
    });

    expect(navigationSnapshot).toEqual({
      path: "/acme/agents/new/done/agent-new",
      list: [CREATED_AGENT],
      detail: CREATED_AGENT,
    });
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: workspaceKeys.agents("ws-1"),
    });
  });
});

describe("useCreateAgentSubmit plan refusal", () => {
  it("shows the paid-feature message for feature_locked and refetches the plan", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    mockCreateAgent.mockRejectedValue(
      new ApiError("locked", 403, "Forbidden", { code: "feature_locked", feature: "agent_invocation_members" }),
    );
    const { result } = renderHook(
      () =>
        useCreateAgentSubmit({
          draft: { ...EMPTY_AGENT_DRAFT, name: "Shared", runtimeId: "runtime-1" },
          runtimeId: "runtime-1",
          squadId: null,
        }),
      { wrapper: wrapper(queryClient) },
    );
    await act(async () => {
      await result.current.create();
    });
    expect(result.current.formError).toBe(enBilling.paid_feature.locked_error);
    expect(result.current.nameError).toBeNull();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: workspaceFeatureKeys.all("ws-1") });
    expect(mockReplace).not.toHaveBeenCalled();
  });
});
