import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import { RESOURCES } from "@multica/views/locales";
import { AiCreateAgentPage } from "@multica/views/agents/ai-create-agent-page";
import { CodeBuddyProvider } from "./codebuddy-dialog";

const local = {
  id: "wb", name: "WorkBuddy", daemon_id: "here", provider: "workbuddy",
  status: "online", runtime_mode: "local", owner_id: "me",
};
const codex = { ...local, id: "cx", name: "Codex", provider: "codex" };
const start = vi.fn();
const models = vi.fn(async (id: string) => ({
  id: "req", runtime_id: id, status: "completed", supported: true, models: [],
}));
const runtimes = [local, codex];

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
vi.mock("@multica/core/auth", () => ({ useAuthStore: () => ({ id: "me" }) }));
vi.mock("@multica/core/paths", () => ({ useWorkspacePaths: () => ({ runtimes: () => "/runtimes" }) }));
vi.mock("@multica/core/api", async (original) => ({
  ...await original<typeof import("@multica/core/api")>(),
  api: {
    listRuntimes: async () => runtimes,
    listMembers: async () => [],
    listSkills: async () => [],
    listWorkspaceRuntimeModels: async () => [],
    listAgentBuilderSessions: async () => [],
    initiateListModels: (id: string) => models(id),
  },
}));
vi.mock("../../../../../../packages/views/navigation", () => ({
  AppLink: "a",
  useNavigation: () => ({ searchParams: new URLSearchParams() }),
  useBackOrReplace: () => vi.fn(),
}));
vi.mock("../../../../../../packages/views/agents/create/use-builder-session", () => ({
  useBuilderSession: () => ({ start }),
}));
vi.mock("../../../../../../packages/views/chat/components/chat-input", () => ({}));
vi.mock("../../../../../../packages/views/chat/components/chat-message-list", () => ({}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each(["windows", "macos"])("skips a previously registered bundled CLI on %s", async (os) => {
  const bundled = vi.fn();
  vi.stubGlobal("desktopAPI", { appInfo: { os } });
  vi.stubGlobal("daemonAPI", {
    workBuddyDesktop: bundled,
    codeBuddyCli: async () => ({ state: "cli_missing" }),
    getStatus: async () => ({ state: "running", daemonId: "here" }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider locale="zh-Hans" resources={RESOURCES}>
        <CodeBuddyProvider><AiCreateAgentPage /></CodeBuddyProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  const picker = await screen.findByRole("button", { name: /Codex/i });
  await waitFor(() => expect(picker).toBeEnabled());
  fireEvent.click(picker);
  const standalone = await screen.findByRole("button", { name: /WorkBuddy/i });
  expect(screen.queryByText(/应用内置 CLI/)).toBeNull();
  fireEvent.click(standalone);
  expect(await screen.findByRole("dialog", { name: "安装 WorkBuddy CLI" })).toBeTruthy();
  expect(bundled).not.toHaveBeenCalled();
  expect(models).not.toHaveBeenCalledWith("wb");
  expect(start).not.toHaveBeenCalled();
});
