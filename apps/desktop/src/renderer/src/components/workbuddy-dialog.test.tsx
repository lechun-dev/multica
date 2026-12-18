import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import { RESOURCES } from "@multica/views/locales";
import { useCreationRuntimeIssue, useLocalRuntimeIssue } from "@multica/views/platform";
import type { RuntimeDevice } from "@multica/core/types";
import { WorkBuddyAction, WorkBuddyProvider } from "./workbuddy-dialog";
import type { WorkBuddyAction as Action, WorkBuddyStatus } from "../../../shared/workbuddy";

const manage = vi.fn<(action: Action) => Promise<WorkBuddyStatus>>();
function LocalHealth({ runtime }: { runtime: RuntimeDevice }) {
  const issue = useLocalRuntimeIssue(runtime);
  return <div data-testid="health">{issue?.control ?? "online"}</div>;
}

const local = {
  id: "wb", daemon_id: "here", provider: "workbuddy", status: "online", runtime_mode: "local",
} as RuntimeDevice;

function Creation({ runtime }: { runtime: RuntimeDevice }) {
  const [selected, setSelected] = useState(runtime);
  const issue = useCreationRuntimeIssue(selected);
  return (
    <>
      <button onClick={() => setSelected(local)}>选 WorkBuddy</button>
      <button onClick={() => setSelected({ ...local, id: "other", provider: "codex" })}>选 Codex</button>
      <div data-testid="model">{issue?.control ?? "models"}</div>
      <button disabled={!!issue}>创建并打开</button>
    </>
  );
}

type DaemonEvent = { state: "running" | "stopped"; daemonId?: string };

function show(os = "macos", runtime?: RuntimeDevice, onStatusChange?: (listener: (event: DaemonEvent) => void) => () => void, creating = false) {
  vi.stubGlobal("desktopAPI", { appInfo: { os } });
  vi.stubGlobal("daemonAPI", {
    workBuddyDesktop: manage,
    onStatusChange,
    getStatus: async () => runtime ? { state: "running", daemonId: "here" } : { state: "stopped" },
  });
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <I18nProvider locale="zh-Hans" resources={RESOURCES}>
        <WorkBuddyProvider>
          <WorkBuddyAction />
          {runtime && (creating ? <Creation runtime={runtime} /> : <LocalHealth runtime={runtime} />)}
        </WorkBuddyProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
  return client;
}

afterEach(() => {
  vi.unstubAllGlobals();
  manage.mockReset();
});

describe("WorkBuddy CLI during agent creation", () => {
  const create = (runtime = local) => show("macos", runtime, undefined, true);

  it("prompts on selection, stays dismissed on focus and signs in directly below the model", async () => {
    manage.mockResolvedValue({ state: "cli_login", enabled: false, cliPath: "/opt/tools/workbuddy" });
    const client = create({ ...local, id: "other", provider: "dsh" });
    await waitFor(() => expect(manage).toHaveBeenCalledWith("status"));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByText("选 WorkBuddy"));
    const dialog = await screen.findByRole("dialog", { name: "WorkBuddy（应用内置 CLI）授权" });
    expect(dialog).toHaveTextContent("/opt/tools/workbuddy");
    expect(dialog).not.toHaveTextContent("桌面模式");
    expect(manage.mock.calls).toEqual([["status"]]);
    fireEvent.click(within(dialog).getByText("暂不授权"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("创建并打开")).toBeDisabled();
    act(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
    await waitFor(() => expect(manage).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("dialog")).toBeNull();
    const reset = vi.spyOn(client, "resetQueries");
    manage.mockResolvedValue({ state: "cli_detected", enabled: false, modelCount: 31 });
    fireEvent.click(within(screen.getByTestId("model")).getByText("去授权"));
    await waitFor(() => expect(screen.getByText("创建并打开")).toBeEnabled());
    expect(manage.mock.calls).toEqual([["status"], ["status"], ["cli-login"]]);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("去授权")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("prompts for a preselected runtime, waits on failure and closes on successful retry", async () => {
    manage.mockResolvedValueOnce({ state: "cli_unsaved", enabled: false })
      .mockResolvedValueOnce({ state: "cli_timeout", enabled: false })
      .mockResolvedValueOnce({ state: "cli_detected", enabled: false });
    create();
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByText("立即授权"));
    expect(await within(dialog).findByText(/授权等待超时/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByText("立即授权"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("model")).toHaveTextContent("models");
    expect(manage.mock.calls).toEqual([["status"], ["cli-login"], ["cli-login"]]);
  });

  it("retries browser launch, then rechecks missing models without another login", async () => {
    manage.mockResolvedValueOnce({ state: "cli_login", enabled: false })
      .mockResolvedValueOnce({ state: "cli_browser_failed", enabled: false })
      .mockResolvedValueOnce({ state: "cli_models_missing", enabled: false })
      .mockResolvedValueOnce({ state: "cli_detected", enabled: false, modelCount: 1 });
    create();
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByText("立即授权"));
    expect(await within(dialog).findByText(/无法打开 WorkBuddy 官方授权页/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByText("立即授权"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const model = within(screen.getByTestId("model"));
    expect(model.getByText(/已授权，但未能加载模型/)).toBeInTheDocument();
    expect(model.queryByRole("button", { name: /授权/ })).toBeNull();
    expect(screen.getByText("创建并打开")).toBeDisabled();
    fireEvent.click(model.getByText("重新检测"));
    await waitFor(() => expect(screen.getByText("创建并打开")).toBeEnabled());
    expect(manage.mock.calls).toEqual([["status"], ["cli-login"], ["cli-login"], ["status"]]);
  });

  it("keeps the browser flow alive on close and allows cancellation and retry under the model", async () => {
    let finish!: (status: WorkBuddyStatus) => void;
    const cancelled: WorkBuddyStatus = { state: "cli_cancelled", enabled: false };
    manage.mockResolvedValueOnce({ state: "cli_login", enabled: false })
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockImplementationOnce(async () => { finish(cancelled); return cancelled; })
      .mockResolvedValueOnce({ state: "cli_detected", enabled: false });
    create();
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByText("立即授权"));
    expect(await within(dialog).findByText("取消等待")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(manage.mock.calls).toEqual([["status"], ["cli-login"]]);
    const model = within(screen.getByTestId("model"));
    fireEvent.click(model.getByText("取消等待"));
    expect(await model.findByText(/已停止等待/)).toBeInTheDocument();
    expect(screen.getByText("创建并打开")).toBeDisabled();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(model.getByText("去授权"));
    await waitFor(() => expect(screen.getByText("创建并打开")).toBeEnabled());
    expect(manage.mock.calls).toEqual([["status"], ["cli-login"], ["cancel"], ["cli-login"]]);
  });

  it("allows Escape, clears the prompt on a provider switch and prompts again on re-selection", async () => {
    manage.mockResolvedValue({ state: "cli_login", enabled: false });
    create();
    fireEvent.keyDown(await screen.findByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByText("选 Codex"));
    expect(screen.getByText("创建并打开")).toBeEnabled();
    expect(screen.queryByText("去授权")).toBeNull();
    fireEvent.click(screen.getByText("选 WorkBuddy"));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(manage.mock.calls).toEqual([["status"]]);
  });

  it.each(["cli_detected", "ready", "cli_missing"] as const)("does not prompt for %s", async (state) => {
    manage.mockResolvedValue({ state, enabled: state === "ready" });
    create();
    await waitFor(() => expect(manage).toHaveBeenCalledWith("status"));
    if (state === "cli_missing") {
      expect(await screen.findByText(/未找到 WorkBuddy CLI/)).toBeInTheDocument();
      expect(screen.getByText("创建并打开")).toBeDisabled();
    } else {
      await waitFor(() => expect(screen.getByText("创建并打开")).toBeEnabled());
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("去授权")).toBeNull();
  });
});

describe("WorkBuddy desktop connection", () => {
  it.each([
    ["cli_login", "待授权", "去授权"],
    ["cli_unsaved", "凭据异常", "重新授权 CLI"],
  ] as const)("offers explicit sign-in from health for %s", async (state, label, action) => {
    manage.mockResolvedValueOnce({ state, enabled: false })
      .mockResolvedValueOnce({ state: "cli_detected", enabled: false, modelCount: 31 });
    const client = show("macos", local);
    const reset = vi.spyOn(client, "resetQueries");
    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(manage.mock.calls).toEqual([["status"]]);
    fireEvent.click(screen.getByRole("button", { name: action }));
    await waitFor(() => expect(screen.getByTestId("health")).toHaveTextContent("online"));
    expect(await screen.findByText(/检测到 31 个模型/)).toBeInTheDocument();
    expect(manage.mock.calls).toEqual([["status"], ["cli-login"]]);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["cli_missing", "未安装"],
    ["cli_error", "检查失败"],
    ["cli_models_missing", "已授权，但未能加载模型。"],
  ] as const)("does not send %s to browser sign-in", async (state, label) => {
    manage.mockResolvedValue({ state, enabled: false });
    show("macos", local);
    expect(await screen.findByText(label)).toBeInTheDocument();
    fireEvent.click(screen.getByText("查看设置"));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /授权/ })).toBeNull();
    expect(manage.mock.calls).toEqual([["status"]]);
  });

  it("rechecks an unavailable credential on focus and refreshes models on recovery", async () => {
    manage.mockResolvedValueOnce({ state: "cli_unsaved", enabled: false })
      .mockResolvedValueOnce({ state: "cli_detected", enabled: false, modelCount: 31 });
    const client = show("macos", local);
    const reset = vi.spyOn(client, "resetQueries");
    expect(await screen.findByText("凭据异常")).toBeInTheDocument();
    act(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
    await waitFor(() => expect(screen.getByTestId("health")).toHaveTextContent("online"));
    expect(manage.mock.calls).toEqual([["status"], ["status"]]);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("ignores a late login from a stopped daemon after restart", async () => {
    let notify!: (event: DaemonEvent) => void;
    let finish!: (status: WorkBuddyStatus) => void;
    manage.mockResolvedValueOnce({ state: "cli_login", enabled: false })
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ state: "cli_cancelled", enabled: false })
      .mockResolvedValue({ state: "cli_login", enabled: false });
    show("macos", local, (listener) => {
      notify = listener;
      return () => {};
    });
    fireEvent.click(await screen.findByRole("button", { name: "去授权" }));
    expect(await screen.findByText(/请在浏览器中完成/)).toBeInTheDocument();
    act(() => notify({ state: "stopped" }));
    expect(manage).toHaveBeenCalledWith("cancel");
    act(() => notify({ state: "running", daemonId: "here" }));
    await waitFor(() => expect(screen.getByTestId("health")).toHaveTextContent("待授权"));
    await act(async () => finish({ state: "cli_detected", enabled: false }));
    expect(screen.getByTestId("health")).toHaveTextContent("待授权");
    expect(screen.getByRole("button", { name: "授权 CLI" })).toBeEnabled();
  });

  it("reuses the local CLI without opening a dialog", async () => {
    manage.mockResolvedValue({ state: "cli_detected", enabled: false });
    show("macos", local);
    await waitFor(() => expect(manage).toHaveBeenCalledWith("status"));
    await waitFor(() => expect(screen.getByTestId("health")).toHaveTextContent("online"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(manage.mock.calls).toEqual([["status"]]);
  });

  it("does not offer login on a failed check", async () => {
    manage.mockRejectedValue(new Error("failed"));
    show("macos", local);
    expect(await screen.findByText("检查失败")).toBeInTheDocument();
    fireEvent.click(screen.getByText("查看设置"));
    expect(await screen.findByText(/无法检查连接/)).toBeInTheDocument();
    expect(manage.mock.calls).toEqual([["status"]]);
  });

  it.each([
    { daemon_id: "remote" }, { profile_id: "custom" }, { runtime_mode: "cloud" },
    { status: "offline" }, { provider: "dsh" }, { provider: "codex" },
  ] as const)("leaves other runtime health alone for %j", async (fields) => {
    manage.mockResolvedValue({ state: "cli_login", enabled: false });
    show("macos", { ...local, ...fields });
    await waitFor(() => expect(manage).toHaveBeenCalledWith("status"));
    fireEvent.click(screen.getByRole("button", { name: "WorkBuddy（应用内置 CLI）" }));
    expect(await screen.findByRole("button", { name: "授权 CLI" })).toBeInTheDocument();
    expect(screen.getByTestId("health")).toHaveTextContent("online");
  });

  it("requires explicit consent and refreshes only WorkBuddy catalogs", async () => {
    manage.mockResolvedValueOnce({ state: "cli", enabled: false })
      .mockResolvedValueOnce({ state: "ready", enabled: true });
    const client = show();
    for (const provider of ["codex", "dsh", "workbuddy"]) {
      await client.fetchQuery({
        queryKey: ["runtimes", "models", provider, "discovery"],
        meta: { runtimeProvider: provider },
        queryFn: async () => provider,
      });
    }
    expect(manage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "WorkBuddy（应用内置 CLI）" }));
    const connect = await screen.findByRole("button", { name: "切换到桌面模式" });
    expect(manage.mock.calls).toEqual([["status"]]);
    fireEvent.click(connect);
    expect(await screen.findByText(/已连接本机 WorkBuddy/)).toBeInTheDocument();
    expect(manage.mock.calls).toEqual([["status"], ["connect"]]);
    await waitFor(() => expect(client.getQueryData(["runtimes", "models", "workbuddy", "discovery"])).toBeUndefined());
    for (const provider of ["codex", "dsh"]) {
      expect(client.getQueryData(["runtimes", "models", provider, "discovery"])).toBe(provider);
    }
  });

  it("requires disconnecting before binding a different account", async () => {
    manage.mockResolvedValueOnce({ state: "account", enabled: true })
      .mockResolvedValueOnce({ state: "cli", enabled: false });
    show();
    fireEvent.click(screen.getByRole("button", { name: "WorkBuddy（应用内置 CLI）" }));
    const disconnect = await screen.findByRole("button", { name: "切回应用内置 CLI" });
    expect(screen.queryByRole("button", { name: "切换到桌面模式" })).toBeNull();
    fireEvent.click(disconnect);
    expect(await screen.findByText(/当前使用应用内置 CLI/)).toBeInTheDocument();
    expect(manage.mock.calls).toEqual([["status"], ["disconnect"]]);
  });

  it("reuses an existing credential without prompting for authorization", async () => {
    manage.mockResolvedValue({ state: "cli_detected", enabled: false, modelCount: 31 });
    show();
    fireEvent.click(screen.getByRole("button", { name: "WorkBuddy（应用内置 CLI）" }));
    expect(await screen.findByText(/已检测到 CLI 凭据/)).toBeInTheDocument();
    expect(screen.getByText(/检测到 31 个模型/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /应用内置 CLI\s*当前方式/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新授权 CLI" })).toBeEnabled();
    expect(manage.mock.calls).toEqual([["status"]]);
  });

  it("starts browser sign-in only on consent and reports an unsaved login", async () => {
    manage.mockResolvedValueOnce({ state: "cli_login", enabled: false })
      .mockResolvedValueOnce({ state: "cli_unsaved", enabled: false })
      .mockResolvedValueOnce({ state: "cli_detected", enabled: false });
    show();
    fireEvent.click(screen.getByRole("button", { name: "WorkBuddy（应用内置 CLI）" }));
    const login = await screen.findByRole("button", { name: "授权 CLI" });
    expect(manage.mock.calls).toEqual([["status"]]);
    fireEvent.click(login);
    expect(await screen.findByText(/CLI 无法恢复调用凭据/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "授权 CLI" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新授权 CLI" }));
    expect(await screen.findByText(/已检测到 CLI 凭据/)).toBeInTheDocument();
    expect(manage.mock.calls).toEqual([["status"], ["cli-login"], ["cli-login"]]);
  });

  it("keeps mode switching disabled until the login is cancelled", async () => {
    let finish!: (status: WorkBuddyStatus) => void;
    manage.mockResolvedValueOnce({ state: "cli_login", enabled: false })
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockImplementationOnce(async () => {
        const cancelled = { state: "cli_cancelled", enabled: false } as const;
        finish(cancelled);
        return cancelled;
      });
    show();
    fireEvent.click(screen.getByRole("button", { name: "WorkBuddy（应用内置 CLI）" }));
    fireEvent.click(await screen.findByRole("button", { name: "授权 CLI" }));
    expect(screen.getByRole("button", { name: "切换到桌面模式" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "取消等待" }));
    expect(await screen.findByText(/已停止等待/)).toBeInTheDocument();
    expect(manage.mock.calls).toEqual([["status"], ["cli-login"], ["cancel"]]);
  });

  it.each(["cli_timeout", "cli_failed", "cli_cancelled"] as const)("allows retry after %s", async (state) => {
    manage.mockResolvedValueOnce({ state, enabled: false })
      .mockResolvedValueOnce({ state: "cli_detected", enabled: false });
    show();
    fireEvent.click(screen.getByRole("button", { name: "WorkBuddy（应用内置 CLI）" }));
    fireEvent.click(await screen.findByRole("button", { name: "授权 CLI" }));
    expect(await screen.findByText(/已检测到 CLI 凭据/)).toBeInTheDocument();
    expect(manage.mock.calls).toEqual([["status"], ["cli-login"]]);
  });

  it("offers only CLI sign-in on Windows and refreshes local health after login", async () => {
    const cliPath = "D:\\Tools\\WorkBuddyAI-app.exe";
    manage.mockResolvedValueOnce({ state: "cli_login", enabled: false, cliPath })
      .mockResolvedValueOnce({ state: "cli_detected", enabled: false, modelCount: 31 });
    show("windows", local);
    expect(await screen.findByText("待授权")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "WorkBuddy（应用内置 CLI）" }));
    const login = await screen.findByRole("button", { name: "授权 CLI" });
    expect(screen.queryByText(/桌面模式/)).toBeNull();
    expect(manage.mock.calls).toEqual([["status"]]);
    expect(screen.getByText(cliPath)).toBeInTheDocument();
    fireEvent.click(login);
    expect(await screen.findByText(/检测到 31 个模型/)).toBeInTheDocument();
    expect(screen.getByTestId("health")).toHaveTextContent("online");
    expect(manage.mock.calls).toEqual([["status"], ["cli-login"]]);
  });

  it("explains a CLI communication failure on Windows without offering sign-in", async () => {
    manage.mockResolvedValue({ state: "cli_error", enabled: false });
    show("windows", local, undefined, true);
    expect(await screen.findByText(/无法与 WorkBuddy CLI 通信/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "WorkBuddy（应用内置 CLI）" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("无法与 WorkBuddy CLI 通信");
    expect(within(dialog).queryByText("授权 CLI")).toBeNull();
    expect(manage.mock.calls).toEqual([["status"]]);
  });

  it("prompts for a preselected Windows WorkBuddy runtime", async () => {
    manage.mockResolvedValue({ state: "cli_login", enabled: false });
    show("windows", local, undefined, true);
    expect(await screen.findByRole("dialog", { name: "WorkBuddy（应用内置 CLI）授权" })).toBeInTheDocument();
    expect(manage.mock.calls).toEqual([["status"]]);
  });

  it("hides the action on unsupported systems", () => {
    show("linux");
    expect(screen.queryByRole("button", { name: "WorkBuddy（应用内置 CLI）" })).toBeNull();
    expect(manage).not.toHaveBeenCalled();
  });
});
