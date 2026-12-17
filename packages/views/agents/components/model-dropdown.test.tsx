// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { I18nProvider } from "@multica/core/i18n/react";
import type { RuntimeModelsResult, WorkspaceRuntimeModel } from "@multica/core/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import enAgents from "../../locales/en/agents.json";
import enCommon from "../../locales/en/common.json";
import enIssues from "../../locales/en/issues.json";
import { ModelDropdown } from "./model-dropdown";

const TEST_RESOURCES = {
  en: { common: enCommon, agents: enAgents, issues: enIssues },
};

const CODEX_MODELS: RuntimeModelsResult = {
  models: [
    {
      id: "gpt-5.6-sol",
      label: "GPT-5.6 Sol",
      provider: "openai",
      default: true,
    },
    { id: "gpt-5.6-terra", label: "GPT-5.6 Terra", provider: "openai" },
    { id: "gpt-5.6-luna", label: "GPT-5.6 Luna", provider: "openai" },
  ],
  supported: true,
};

// Discovery outcome for the next render. resolveRuntimeModels rejects with the
// daemon's reported error text, so a failure is modelled as a throwing queryFn.
let discovery: () => Promise<RuntimeModelsResult> = async () => CODEX_MODELS;

let configuredModels: WorkspaceRuntimeModel[] = [];
let configurationFails = false;
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@multica/core/api")>(),
  api: {
    listWorkspaceRuntimeModels: async () => {
      if (configurationFails) throw new Error("configuration unavailable");
      return configuredModels;
    },
    initiateListModels: async () => ({ id: "req", runtime_id: "rt-codex", status: "completed", ...await discovery() }),
  },
}));

function renderDropdown(runtimeOnline = true, runtimeProvider = "codex", accessIssue?: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onChange = vi.fn();
  const dropdown = (issue?: string) => (
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      <QueryClientProvider client={queryClient}>
        <ModelDropdown
          accessIssue={issue ? { label: "Authorization required", control: issue } : undefined}
          runtimeId="rt-codex"
          runtimeProvider={runtimeProvider}
          runtimeOnline={runtimeOnline}
          value=""
          onChange={onChange}
        />
      </QueryClientProvider>
    </I18nProvider>
  );
  const view = render(dropdown(accessIssue));
  return { ...view, onChange, clearIssue: () => view.rerender(dropdown()) };
}

function openDropdown(container: HTMLElement) {
  const trigger = container.querySelector<HTMLButtonElement>(
    '[data-slot="popover-trigger"]',
  );
  if (!trigger) throw new Error("model dropdown trigger not rendered");
  fireEvent.click(trigger);
}

const systemModel: WorkspaceRuntimeModel = {
  id: "config", workspace_id: "ws", runtime_provider: "codex", model_id: "system-model",
  display_name: "System model", model_provider: "gateway", description: "", thinking_levels: [],
  default_thinking_level: "", service_tiers: [], supports_explicit_standard_service_tier: false,
  enabled: true, sort_order: 0, created_at: "", updated_at: "",
};

describe("ModelDropdown", () => {
  it("waits for local sign-in and then automatically loads the WorkBuddy catalog", async () => {
    discovery = vi.fn(async () => ({
      models: [{ id: "wb-fast", label: "Fast", provider: "workbuddy" }],
      supported: true,
    }));
    const { container, clearIssue, onChange } = renderDropdown(true, "workbuddy", "Sign in");
    const trigger = screen.getByRole("button", { name: "Authorization required" });
    expect(trigger).toBeDisabled();
    expect(trigger.compareDocumentPosition(screen.getByText("Sign in")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelector('[data-slot="popover-content"]')).toBeNull();
    expect(discovery).not.toHaveBeenCalled();
    clearIssue();
    expect(screen.queryByText("Sign in")).toBeNull();
    expect(trigger).toBeEnabled();
    expect(discovery).toHaveBeenCalledTimes(1);
    openDropdown(container);
    fireEvent.click(await screen.findByText("Fast"));
    expect(onChange).toHaveBeenCalledWith("wb-fast");
  });

  it("labels connected desktop models and omits the independent CLI hint", async () => {
    configuredModels = [systemModel];
    discovery = async () => ({
      models: [{ id: "desktop-id", label: "Desktop model", provider: "workbuddy-desktop" }],
      supported: true,
    });
    const { container, onChange } = renderDropdown(true, "workbuddy");
    openDropdown(container);
    expect(await screen.findByText(enAgents.pickers.model_source_desktop)).toBeTruthy();
    expect(screen.queryByText(enAgents.pickers.workbuddy_hint)).toBeNull();
    expect(screen.queryByText("System model")).toBeNull();
    fireEvent.click(screen.getByText("Desktop model"));
    expect(onChange).toHaveBeenCalledWith("desktop-id");
  });

  it("shows WorkBuddy package models and only matching configuration", async () => {
    configuredModels = [
      systemModel,
      { ...systemModel, runtime_provider: "workbuddy", model_id: "wb", display_name: "WorkBuddy extra" },
    ];
    discovery = async () => ({
      models: [{ id: "fast-model", label: "Fast", provider: "workbuddy", default: true }],
      supported: true,
    });
    const { container, onChange } = renderDropdown(true, "workbuddy");
    expect(screen.getByText(enAgents.pickers.workbuddy_default)).toBeTruthy();
    openDropdown(container);
    expect(await screen.findByText("WorkBuddy extra")).toBeTruthy();
    expect(await screen.findByText(enAgents.pickers.model_source_builtin)).toBeTruthy();
    expect(screen.getByText(enAgents.pickers.workbuddy_hint)).toBeTruthy();
    expect(screen.queryByText("System model")).toBeNull();
    fireEvent.click(screen.getByText("Fast"));
    expect(onChange).toHaveBeenCalledWith("fast-model");
  });

  it.each(["pending", "failed", "empty", "offline"])("keeps configured models selectable when discovery is %s", async (state) => {
    configuredModels = [systemModel, { ...systemModel, model_id: "disabled-model", display_name: "Disabled model", enabled: false }];
    discovery = state === "pending" ? () => new Promise(() => {}) : state === "failed" ? async () => { throw new Error("CLI failed"); } : async () => ({ models: [], supported: true });
    const { container, onChange } = renderDropdown(state !== "offline");
    openDropdown(container);
    expect(await screen.findByText(enAgents.pickers.model_source_configured)).toBeTruthy();
    fireEvent.click(await screen.findByText("System model"));
    expect(onChange).toHaveBeenCalledWith("system-model");
    expect(screen.queryByText("Disabled model")).toBeNull();
  });
  afterEach(() => {
    cleanup();
    discovery = async () => CODEX_MODELS;
    configuredModels = [];
    configurationFails = false;
  });

  it("offers the gpt-5.6 Codex models and submits their canonical IDs", async () => {
    const { container, onChange } = renderDropdown();
    openDropdown(container);

    expect(await screen.findByText("GPT-5.6 Sol")).toBeTruthy();
    expect(screen.getByText("GPT-5.6 Terra")).toBeTruthy();
    expect(screen.getByText("GPT-5.6 Luna")).toBeTruthy();
    expect(screen.getByText("gpt-5.6-sol")).toBeTruthy();
    expect(screen.getByText("gpt-5.6-terra")).toBeTruthy();
    expect(screen.getByText("gpt-5.6-luna")).toBeTruthy();

    fireEvent.click(screen.getByText("GPT-5.6 Terra"));
    expect(onChange).toHaveBeenCalledWith("gpt-5.6-terra");
  });

  it("keeps CLI models usable and reports a configuration load failure", async () => {
    configurationFails = true;
    const { container, onChange } = renderDropdown();
    openDropdown(container);
    expect(await screen.findByText(enAgents.pickers.model_configuration_failed)).toBeTruthy();
    expect(screen.getAllByText(enAgents.pickers.model_source_cli).length).toBeGreaterThan(0);
    fireEvent.click(await screen.findByText("GPT-5.6 Sol"));
    expect(onChange).toHaveBeenCalledWith("gpt-5.6-sol");
  });

  // MUL-6606: a runtime that could not enumerate its models used to report an
  // empty catalog with no error, which rendered as an authoritative empty
  // dropdown. The reason has to reach the user, because for hermes it names the
  // exact command that fixes the problem.
  it("shows the runtime's own reason when discovery fails", async () => {
    const reason =
      "ACP model discovery session/new failed: No LLM provider configured. " +
      "Run `hermes model` to select a provider.";
    discovery = async () => {
      throw new Error(reason);
    };

    const { container } = renderDropdown();
    openDropdown(container);

    expect(await screen.findByText(reason)).toBeTruthy();
    // And the picker says so up front, rather than looking like an empty catalog.
    expect(screen.getByText(enAgents.model_dropdown.discovery_failed)).toBeTruthy();
    expect(
      screen.queryByText(enAgents.pickers.model_empty_with_dot),
    ).toBeNull();
  });

  // A reason with no way forward is a dead end: manual entry is the documented
  // fallback for a failed discovery, so it must survive one.
  it("still accepts a manually typed model ID after a failed discovery", async () => {
    discovery = async () => {
      throw new Error("discovery blew up");
    };

    const { container, onChange } = renderDropdown();
    openDropdown(container);

    await screen.findByText("discovery blew up");
    // The popover renders through a portal, so reach it via screen, not container.
    const input = screen.getByPlaceholderText(
      enAgents.pickers.model_search_placeholder,
    );
    fireEvent.change(input, { target: { value: "vertex/gemini-3.1-pro" } });

    fireEvent.click(await screen.findByText(/vertex\/gemini-3\.1-pro/));
    expect(onChange).toHaveBeenCalledWith("vertex/gemini-3.1-pro");
  });
});
