import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import { RESOURCES } from "@multica/views/locales";
import {
  useCreationRuntimeIssue,
  useLocalRuntimeAccesses,
  useLocalRuntimeIssue,
} from "@multica/views/platform";
import type { RuntimeDevice } from "@multica/core/types";
import { CodeBuddyProvider } from "./codebuddy-dialog";
import { WorkBuddyProvider } from "./workbuddy-dialog";
import type { CodeBuddyInstallResult, CodeBuddyStatus } from "../../../shared/codebuddy";
import type { WorkBuddyStatus } from "../../../shared/workbuddy";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const codeBuddy = vi.fn(async (_action: string): Promise<CodeBuddyStatus> => ({ state: "cli_detected" }));
const install = vi.fn(async (): Promise<CodeBuddyInstallResult> => ({ ok: true }));
const workBuddy = vi.fn(async (_action: string): Promise<WorkBuddyStatus> => ({ state: "cli_detected", enabled: false }));

const codebuddyRuntime = {
  id: "cb", daemon_id: "here", provider: "codebuddy", status: "online", runtime_mode: "local",
} as RuntimeDevice;
const workbuddyRuntime = {
  ...codebuddyRuntime, id: "wb", provider: "workbuddy",
} as RuntimeDevice;

function Health({ runtime }: { runtime: RuntimeDevice }) {
  const issue = useLocalRuntimeIssue(runtime);
  return <div data-testid={runtime.provider}>{issue?.label ?? "online"}</div>;
}

function Creation() {
  const [selected, setSelected] = useState(codebuddyRuntime);
  const issue = useCreationRuntimeIssue(selected);
  return (
    <>
      <button onClick={() => setSelected({ ...codebuddyRuntime, id: "cx", provider: "codex" })}>选 Codex</button>
      <div data-testid="model">{issue?.control ?? "models"}</div>
      <button disabled={!!issue}>创建并打开</button>
    </>
  );
}

function LocalAccessProbe() {
  const accesses = useLocalRuntimeAccesses();
  return (
    <div>
      {accesses.map((access) => (
        <div key={access.provider}>
          {access.placeholder ? access.issue?.control : null}
        </div>
      ))}
    </div>
  );
}

function show(children: ReactNode, os = "windows") {
  vi.stubGlobal("desktopAPI", { appInfo: { os } });
  vi.stubGlobal("daemonAPI", {
    workBuddyDesktop: workBuddy,
    codeBuddyCli: codeBuddy,
    installCodeBuddy: install,
    getStatus: async () => ({ state: "running", daemonId: "here" }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider locale="zh-Hans" resources={RESOURCES}>{children}</I18nProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  codeBuddy.mockReset();
  install.mockReset();
  workBuddy.mockReset();
});

describe("CodeBuddy CLI during agent creation", () => {
  it("keeps WorkBuddy and CodeBuddy local checks separate when both providers are mounted", async () => {
    workBuddy.mockResolvedValue({ state: "cli_login", enabled: false });
    codeBuddy.mockResolvedValue({ state: "cli_missing" });
    show(
      <WorkBuddyProvider>
        <CodeBuddyProvider>
          <Health runtime={workbuddyRuntime} />
          <Health runtime={codebuddyRuntime} />
        </CodeBuddyProvider>
      </WorkBuddyProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("workbuddy")).toHaveTextContent("待授权"));
    expect(screen.getByTestId("codebuddy")).toHaveTextContent("未安装");
  });

  it("names the standalone runtime WorkBuddy and identifies the official sign-in page", async () => {
    codeBuddy.mockResolvedValue({ state: "cli_login" });
    show(<CodeBuddyProvider><Creation /></CodeBuddyProvider>);
    const dialog = await screen.findByRole("dialog", { name: "WorkBuddy CLI 授权" });
    expect(dialog).toHaveTextContent("腾讯 CodeBuddy CLI");
    expect(dialog).toHaveTextContent("官方授权页会显示 CodeBuddy");
    fireEvent.click(screen.getByRole("button", { name: "暂不授权" }));
    expect(await screen.findByRole("button", { name: "去授权" })).toBeInTheDocument();
    expect(codeBuddy).not.toHaveBeenCalledWith("cli-login");
  });

  it("does not prompt to sign in when the CodeBuddy CLI is missing", async () => {
    codeBuddy.mockResolvedValue({ state: "cli_missing" });
    show(
      <CodeBuddyProvider>
        <Creation />
      </CodeBuddyProvider>,
    );
    expect(await screen.findByText(/未找到 WorkBuddy CLI/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("创建并打开")).toBeDisabled();
    expect(screen.queryByText("去授权")).toBeNull();
  });

  it("allows creation once the CLI credentials are detected", async () => {
    codeBuddy.mockResolvedValue({ state: "cli_detected", modelCount: 12 });
    show(
      <CodeBuddyProvider>
        <Creation />
      </CodeBuddyProvider>,
    );
    await waitFor(() => expect(codeBuddy).toHaveBeenCalledWith("status"));
    await waitFor(() => expect(screen.getByText("创建并打开")).toBeEnabled());
    expect(screen.getByTestId("model")).toHaveTextContent("models");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("exposes an install action for a missing CLI and refreshes its state", async () => {
    let state: CodeBuddyStatus["state"] = "cli_missing";
    codeBuddy.mockImplementation(async () => ({ state }));
    install.mockImplementation(async () => {
      state = "cli_login";
      return { ok: true };
    });
    show(
      <CodeBuddyProvider>
        <LocalAccessProbe />
      </CodeBuddyProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /未安装/ }));
    await waitFor(() => expect(install).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("待授权")).toBeInTheDocument();
    expect(codeBuddy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
