import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import { RESOURCES } from "@multica/views/locales";
import { AiCreateAgentPage } from "@multica/views/agents/ai-create-agent-page";
import { WorkBuddyProvider } from "./workbuddy-dialog";

const local = {
  id: "wb", name: "WorkBuddy", daemon_id: "here", provider: "workbuddy",
  status: "online", runtime_mode: "local", owner_id: "me",
};
const codex = { ...local, id: "cx", name: "Codex", provider: "codex" };
const start = vi.fn();
const models = vi.fn(async (id: string) => ({
  id: "req", runtime_id: id, status: "completed", supported: true, models: [],
}));
let runtimes = [local];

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

it.each(["windows", "macos"])("gates the AI creation page on %s until the selected CLI is ready", async (os) => {
  const preselected = os === "windows";
  runtimes = preselected ? [local] : [codex, local];
  const manage = vi.fn(async (action: string) => ({
    state: action === "cli-login" ? "cli_detected" : "cli_login", enabled: false,
  }));
  vi.stubGlobal("desktopAPI", { appInfo: { os } });
  vi.stubGlobal("daemonAPI", {
    workBuddyDesktop: manage,
    getStatus: async () => ({ state: "running", daemonId: "here" }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider locale="zh-Hans" resources={RESOURCES}>
        <WorkBuddyProvider><AiCreateAgentPage /></WorkBuddyProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  if (!preselected) {
    const picker = await screen.findByRole("button", { name: /Codex/i });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("button", { name: /WorkBuddy/i }));
  }
  const dialog = await screen.findByRole("dialog", { name: "WorkBuddy（应用内置 CLI）授权" });
  expect(dialog).not.toHaveTextContent("桌面模式");
  fireEvent.click(within(dialog).getByText("暂不授权"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const begin = screen.getByText("开始对话");
  expect(begin).toBeDisabled();
  fireEvent.click(begin);
  expect(start).not.toHaveBeenCalled();
  expect(models).not.toHaveBeenCalledWith("wb");
  fireEvent.click(screen.getByText("去授权"));
  await waitFor(() => expect(begin).toBeEnabled());
  expect(screen.queryByText("去授权")).toBeNull();
  expect(manage).toHaveBeenCalledWith("cli-login");
  await waitFor(() => expect(models).toHaveBeenCalledWith("wb"));
  fireEvent.click(begin);
  expect(start).toHaveBeenCalledWith("wb", "");
});
