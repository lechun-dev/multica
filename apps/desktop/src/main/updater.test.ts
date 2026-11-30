// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, WebContents } from "electron";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Handler = (...args: unknown[]) => void;
type IpcHandler = (...args: unknown[]) => unknown;

const ctx = vi.hoisted(() => ({
  handlers: new Map<string, Handler[]>(),
  ipcHandlers: new Map<string, IpcHandler>(),
  ipcHandle: vi.fn(),
  checkForUpdates: vi.fn(async () => ({
    updateInfo: { version: "0.3.18" },
    isUpdateAvailable: false,
  })),
  downloadUpdate: vi.fn(),
  quitAndInstall: vi.fn(),
  getVersion: vi.fn(() => "0.3.17"),
  appHandlers: new Map<string, Handler[]>(),
  appQuit: vi.fn(),
  userDataPath: "",
}));

vi.mock("electron-updater", () => {
  let channel: string | undefined;
  const autoUpdater = {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    get channel() { return channel; },
    set channel(value: string | undefined) {
      channel = value;
      this.allowDowngrade = true;
    },
    allowDowngrade: false,
    on: vi.fn((event: string, handler: Handler) => {
      const handlers = ctx.handlers.get(event) ?? [];
      handlers.push(handler);
      ctx.handlers.set(event, handlers);
      return autoUpdater;
    }),
    checkForUpdates: ctx.checkForUpdates,
    downloadUpdate: ctx.downloadUpdate,
    quitAndInstall: ctx.quitAndInstall,
  };
  return { autoUpdater };
});

vi.mock("electron", () => ({
  app: {
    getVersion: ctx.getVersion,
    getPath: vi.fn(() => ctx.userDataPath),
    on: vi.fn((event: string, handler: Handler) => {
      const handlers = ctx.appHandlers.get(event) ?? [];
      handlers.push(handler);
      ctx.appHandlers.set(event, handlers);
    }),
    quit: ctx.appQuit,
  },
  BrowserWindow: class BrowserWindow {},
  ipcMain: {
    handle: ctx.ipcHandle,
  },
}));

import { autoUpdater } from "electron-updater";
import {
  configureDesktopUpdateChannel,
  configureMacX64UpdateChannel,
  formatUpdaterError,
  createElectronBusyInstallPrompt,
  setupAutoUpdater,
  type UpdaterDaemonGate,
} from "./updater";
import { updaterPreferencesPath } from "./updater-preferences";

describe("updater error formatting", () => {
  it("turns transient private-release 404s into a short retryable message", () => {
    expect(
      formatUpdaterError(
        new Error(
          'Cannot find latest-lechun-mac.yml in the latest release artifacts (https://github.com/lechun-dev/multica/releases/download/v0.4.66/latest-lechun-mac.yml): HttpError: 404 Headers: {"x-github-request-id":"redacted"}',
        ),
      ),
    ).toBe("Update files are temporarily unavailable. Please try again later.");
  });

  it("turns network failures into an actionable retry message", () => {
    expect(formatUpdaterError(new Error("Update download timed out"))).toBe(
      "Unable to reach the update server. We’ll retry automatically.",
    );
  });

  it("hides Chromium network error codes from users", () => {
    expect(formatUpdaterError(new Error("net::ERR_INTERNET_DISCONNECTED"))).toBe(
      "Unable to reach the update server. We’ll retry automatically.",
    );
    expect(formatUpdaterError(new Error("net::ERR_CONNECTION_RESET"))).toBe(
      "Unable to reach the update server. We’ll retry automatically.",
    );
  });

  it("keeps short non-provider errors intact", () => {
    expect(formatUpdaterError(new Error("downloaded package is missing"))).toBe(
      "downloaded package is missing",
    );
  });

  it("truncates unexpectedly verbose errors", () => {
    const result = formatUpdaterError(new Error("x".repeat(500)));
    expect(result).toHaveLength(240);
    expect(result.endsWith("…")).toBe(true);
  });
});

it("disables downgrades after selecting the Windows arm64 channel", async () => {
  vi.stubGlobal("process", { ...process, platform: "win32", arch: "arm64" });
  vi.resetModules();
  try {
    await import("./updater");
    expect(autoUpdater.channel).toBe("latest-arm64");
    expect(autoUpdater.allowDowngrade).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});

describe("macOS x64 update channel", () => {
  it("does not touch established architecture paths", () => {
    for (const [platform, arch] of [
      ["darwin", "arm64"],
      ["win32", "x64"],
      ["win32", "arm64"],
      ["linux", "arm64"],
    ] as const) {
      const updater = { channel: null, allowDowngrade: true };

      configureMacX64UpdateChannel(updater, platform, arch);

      expect(updater).toEqual({ channel: null, allowDowngrade: true });
    }
  });

  it("does not enable downgrades when selecting an architecture feed", () => {
    const updater = { channel: null, allowDowngrade: true };

    configureMacX64UpdateChannel(updater, "darwin", "x64");

    expect(updater).toEqual({
      channel: "latest-lechun-x64",
      allowDowngrade: false,
    });
  });
});

describe("desktop update channel", () => {
  it("keeps Preview clients on the Preview feed", () => {
    const updater = { channel: null, allowDowngrade: false };

    configureDesktopUpdateChannel(
      updater,
      "lechun-preview",
      "darwin",
      "arm64",
    );

    expect(updater).toEqual({
      channel: "latest-lechun-preview",
      allowDowngrade: false,
    });
  });

  it("keeps stable clients on the stable feed", () => {
    const updater = { channel: null, allowDowngrade: false };

    configureDesktopUpdateChannel(updater, "lechun", "win32", "x64");

    expect(updater.channel).toBe("latest-lechun");
  });
});

function emitUpdater(event: string, ...args: unknown[]) {
  for (const handler of ctx.handlers.get(event) ?? []) {
    handler(...args);
  }
}

async function invokeIpc(channel: string, ...args: unknown[]) {
  const handler = ctx.ipcHandlers.get(channel);
  if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
  return handler({}, ...args);
}

function makeWindow() {
  const send = vi.fn();
  return {
    win: {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send,
      },
    } as unknown as BrowserWindow,
    send,
  };
}

function makeDestroyedWindow() {
  return {
    isDestroyed: () => true,
    get webContents(): WebContents {
      throw new TypeError("Object has been destroyed");
    },
  } as unknown as BrowserWindow;
}

function makeWindowWithDestroyedWebContents() {
  const send = vi.fn(() => {
    throw new TypeError("Object has been destroyed");
  });
  return {
    win: {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => true,
        send,
      },
    } as unknown as BrowserWindow,
    send,
  };
}

function makeWindowWithThrowingSend(error: Error) {
  const send = vi.fn(() => {
    throw error;
  });
  return {
    win: {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send,
      },
    } as unknown as BrowserWindow,
    send,
  };
}

describe("setupAutoUpdater", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    ctx.userDataPath = mkdtempSync(join(tmpdir(), "multica-updater-test-"));
    ctx.handlers.clear();
    ctx.ipcHandlers.clear();
    ctx.ipcHandle.mockClear();
    ctx.ipcHandle.mockImplementation((channel: string, handler: IpcHandler) => {
      ctx.ipcHandlers.set(channel, handler);
    });
    ctx.checkForUpdates.mockClear();
    ctx.downloadUpdate.mockClear();
    ctx.quitAndInstall.mockClear();
    ctx.getVersion.mockClear();
    autoUpdater.channel = null;
    autoUpdater.allowDowngrade = false;
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    rmSync(ctx.userDataPath, { recursive: true, force: true });
  });

  it("enables automatic background updates by default", async () => {
    setupAutoUpdater(() => [], { serverUrl: "https://api.multica.ai" });

    await expect(invokeIpc("updater:get-preferences")).resolves.toEqual({
      automaticUpdates: true,
      updatesAvailable: true,
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(ctx.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("keeps the Lechun build on its own update feed", async () => {
    setupAutoUpdater(() => [], {
      serverUrl: "https://api.multica.ai",
      channel: "latest-lechun",
    });

    await expect(invokeIpc("updater:get-preferences")).resolves.toEqual({
      automaticUpdates: true,
      updatesAvailable: true,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ctx.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(autoUpdater.channel).toBe("latest-lechun");
    expect(autoUpdater.allowDowngrade).toBe(false);
  });

  it("skips startup and periodic checks when automatic updates are disabled", async () => {
    writeFileSync(
      updaterPreferencesPath(ctx.userDataPath),
      JSON.stringify({ automaticUpdates: false }),
    );
    setupAutoUpdater(() => [], { serverUrl: "https://api.multica.ai" });

    // Let the async preference load settle before advancing timers; otherwise
    // the in-flight readFile can resolve after afterEach() removes the temp
    // dir, default back to enabled=true, and fire a background check into the
    // next test's freshly-cleared mock (flake on slow CI).
    await invokeIpc("updater:get-preferences");

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 5_000);

    expect(ctx.checkForUpdates).not.toHaveBeenCalled();
  });

  it("persists the automatic update preference and stops future background checks", async () => {
    setupAutoUpdater(() => [], { serverUrl: "https://api.multica.ai" });

    await expect(
      invokeIpc("updater:set-automatic-updates", false),
    ).resolves.toEqual({ automaticUpdates: false, updatesAvailable: true });
    expect(
      JSON.parse(
        readFileSync(updaterPreferencesPath(ctx.userDataPath), "utf-8"),
      ),
    ).toEqual({ automaticUpdates: false });

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 5_000);
    expect(ctx.checkForUpdates).not.toHaveBeenCalled();
  });

  it("still allows an explicit manual check when automatic updates are disabled", async () => {
    writeFileSync(
      updaterPreferencesPath(ctx.userDataPath),
      JSON.stringify({ automaticUpdates: false }),
    );
    setupAutoUpdater(() => [], { serverUrl: "https://api.multica.ai" });

    await expect(invokeIpc("updater:check")).resolves.toMatchObject({
      ok: true,
    });

    expect(ctx.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("enables the configured updater for a private deployment", async () => {
    setupAutoUpdater(() => [], {
      serverUrl: "https://multica.example.internal",
    });

    await expect(invokeIpc("updater:get-preferences")).resolves.toEqual({
      automaticUpdates: true,
      updatesAvailable: true,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ctx.checkForUpdates).toHaveBeenCalledTimes(1);
    await expect(invokeIpc("updater:check")).resolves.toMatchObject({ ok: true });
  });

  it("forwards update progress to a live renderer", () => {
    const { win, send } = makeWindow();
    setupAutoUpdater(() => [win], { serverUrl: "https://api.multica.ai" });

    emitUpdater("download-progress", { percent: 42 });

    expect(send).toHaveBeenCalledWith("updater:download-progress", {
      percent: 42,
    });
  });

  it("reports a successful update installation through IPC", async () => {
    setupAutoUpdater(() => [], { serverUrl: "https://api.multica.ai" });

    await expect(invokeIpc("updater:install")).resolves.toEqual({
      success: true,
    });
    expect(ctx.quitAndInstall).toHaveBeenCalledWith(false, true);
  });

  it("returns update installation failures through IPC", async () => {
    ctx.quitAndInstall.mockImplementationOnce(() => {
      throw new Error("installer is unavailable");
    });
    setupAutoUpdater(() => [], { serverUrl: "https://api.multica.ai" });

    await expect(invokeIpc("updater:install")).resolves.toEqual({
      success: false,
      error: "installer is unavailable",
    });
  });

  it("forwards asynchronous updater errors to a live renderer", () => {
    const { win, send } = makeWindow();
    setupAutoUpdater(() => [win], { serverUrl: "https://api.multica.ai" });

    emitUpdater("error", new Error("downloaded package is missing"));

    expect(send).toHaveBeenCalledWith("updater:update-error", {
      message: "downloaded package is missing",
    });
  });

  it("returns a safe reason instead of the raw check failure", async () => {
    const { win, send } = makeWindow();
    setupAutoUpdater(() => [win]);
    const error = Object.assign(new Error("private headers and stack"), { code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" });
    ctx.checkForUpdates.mockRejectedValueOnce(error);
    await expect(invokeIpc("updater:check")).resolves.toEqual({
      ok: false,
      reason: "unavailable",
      error: "Unable to check for updates. Please try again later.",
    });
    emitUpdater("error", error);
    // No download is active, so the download-state channel stays silent: the
    // settings page keeps rendering localized copy instead of provider text.
    expect(send).not.toHaveBeenCalledWith(
      "updater:download-state",
      expect.objectContaining({ status: "error" }),
    );
    await invokeIpc("updater:get-preferences");
  });

  it("broadcasts a download failure once and exposes a recoverable state", async () => {
    const { win, send } = makeWindow();
    setupAutoUpdater(() => [win]);
    let rejectDownload!: (error: Error) => void;
    const downloadPromise = new Promise<unknown>((_resolve, reject) => { rejectDownload = reject; });
    ctx.checkForUpdates.mockImplementationOnce(async () => {
      emitUpdater("update-available", { version: "0.3.18" });
      return { updateInfo: { version: "0.3.18" }, isUpdateAvailable: true, downloadPromise };
    });
    await invokeIpc("updater:check");
    const error = Object.assign(new Error("secret download response"), { code: "ECONNRESET" });
    emitUpdater("error", error);
    rejectDownload(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.calls.filter(([channel, state]) => channel === "updater:download-state" && state.status === "error")).toEqual([
      ["updater:download-state", { status: "error", reason: "network" }],
    ]);
    await expect(invokeIpc("updater:get-download-state")).resolves.toEqual({ status: "error", reason: "network" });
    emitUpdater("update-available", { version: "0.3.18" });
    emitUpdater("update-downloaded", { version: "0.3.18" });
    await expect(invokeIpc("updater:get-download-state")).resolves.toEqual({ status: "downloaded", version: "0.3.18" });
  });

  it("handles a rejected download promise even without an updater error event", async () => {
    const { win, send } = makeWindow();
    setupAutoUpdater(() => [win]);
    ctx.checkForUpdates.mockImplementationOnce(async () => {
      emitUpdater("update-available", { version: "0.3.18" });
      return {
        updateInfo: { version: "0.3.18" }, isUpdateAvailable: true,
        downloadPromise: Promise.reject(new Error("download failed")),
      };
    });
    await invokeIpc("updater:check");
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledWith("updater:download-state", { status: "error", reason: "unknown" });
  });

  it("coalesces concurrent manual checks", async () => {
    setupAutoUpdater(() => []);
    let resolve!: (value: { updateInfo: { version: string }; isUpdateAvailable: boolean }) => void;
    ctx.checkForUpdates.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const first = invokeIpc("updater:check");
    const second = invokeIpc("updater:check");
    expect(ctx.checkForUpdates).toHaveBeenCalledTimes(1);
    resolve({ updateInfo: { version: "0.3.18" }, isUpdateAvailable: false });
    await Promise.all([first, second]);
    await invokeIpc("updater:get-preferences");
  });

  it("skips update progress when the BrowserWindow has already been destroyed", () => {
    setupAutoUpdater(() => [makeDestroyedWindow()], {
      serverUrl: "https://api.multica.ai",
    });

    expect(() => emitUpdater("download-progress", { percent: 42 })).not.toThrow();
  });

  it("skips update progress when the BrowserWindow webContents has already been destroyed", () => {
    const { win, send } = makeWindowWithDestroyedWebContents();
    setupAutoUpdater(() => [win], { serverUrl: "https://api.multica.ai" });

    expect(() => emitUpdater("download-progress", { percent: 42 })).not.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it("skips update progress when webContents.send loses a destroy race", () => {
    const { win, send } = makeWindowWithThrowingSend(
      new TypeError("Object has been destroyed"),
    );
    setupAutoUpdater(() => [win], { serverUrl: "https://api.multica.ai" });

    expect(() => emitUpdater("download-progress", { percent: 42 })).not.toThrow();
    expect(send).toHaveBeenCalledWith("updater:download-progress", {
      percent: 42,
    });
  });

  it("rethrows non-destroy errors from webContents.send", () => {
    const { win } = makeWindowWithThrowingSend(new Error("boom"));
    setupAutoUpdater(() => [win], { serverUrl: "https://api.multica.ai" });

    expect(() => emitUpdater("download-progress", { percent: 42 })).toThrow(
      "boom",
    );
  });
});

describe("Windows update installation", () => {
  function makeGate() {
    return {
      prepare: vi.fn<UpdaterDaemonGate["prepare"]>().mockResolvedValue({ kind: "ready" }),
      resumeAfterAbortedInstall: vi.fn(),
      confirmInstallWhileBusy: vi.fn(async () => false),
    } satisfies UpdaterDaemonGate;
  }

  function emitApp(eventName: string) {
    const event = { preventDefault: vi.fn() };
    for (const handler of ctx.appHandlers.get(eventName) ?? []) handler(event);
    return event;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    ctx.userDataPath = mkdtempSync(join(tmpdir(), "multica-updater-gate-"));
    ctx.handlers.clear();
    ctx.ipcHandlers.clear();
    ctx.appHandlers.clear();
    ctx.appQuit.mockClear();
    ctx.quitAndInstall.mockClear();
    ctx.ipcHandle.mockImplementation((channel: string, handler: IpcHandler) => {
      ctx.ipcHandlers.set(channel, handler);
    });
    autoUpdater.autoInstallOnAppQuit = true;
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    rmSync(ctx.userDataPath, { recursive: true, force: true });
  });

  it("keeps macOS and Linux on the existing install path", async () => {
    for (const platform of ["darwin", "linux"] as const) {
      const gate = makeGate();
      setupAutoUpdater(() => [], { daemonGate: gate, platform });
      await invokeIpc("updater:install");
      expect(gate.prepare).not.toHaveBeenCalled();
    }
    expect(ctx.quitAndInstall).toHaveBeenCalledTimes(2);
    expect(ctx.appHandlers.get("before-quit")).toBeUndefined();
  });

  it.each(["ready", "timeout", "error"])("installs after preparation returns %s", async (result) => {
    const gate = makeGate();
    if (result === "error") gate.prepare.mockRejectedValue(new Error("probe failed"));
    else gate.prepare.mockResolvedValue({ kind: result as "ready" | "timeout" });
    setupAutoUpdater(() => [], { daemonGate: gate, platform: "win32" });
    await invokeIpc("updater:install");
    expect(ctx.quitAndInstall).toHaveBeenCalledExactlyOnceWith(false, true);
  });

  it.each([false, true])("asks before interrupting busy tasks (confirmed=%s)", async (confirmed) => {
    const gate = makeGate();
    gate.prepare.mockResolvedValueOnce({ kind: "busy", activeTasks: 2 });
    gate.confirmInstallWhileBusy.mockResolvedValue(confirmed);
    setupAutoUpdater(() => [], { daemonGate: gate, platform: "win32" });
    await invokeIpc("updater:install");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gate.confirmInstallWhileBusy).toHaveBeenCalledWith(2);
    expect(gate.prepare).toHaveBeenCalledTimes(confirmed ? 2 : 1);
    expect(ctx.quitAndInstall).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    if (confirmed) {
      expect(gate.prepare).toHaveBeenLastCalledWith({ interruptActiveTasks: true });
    } else {
      expect(gate.resumeAfterAbortedInstall).toHaveBeenCalledTimes(1);
    }
  });

  it("lets quit wait for a manual confirmation without opening another preparation", async () => {
    const gate = makeGate();
    gate.prepare.mockResolvedValueOnce({ kind: "busy", activeTasks: 1 });
    let confirm!: (choice: boolean) => void;
    gate.confirmInstallWhileBusy.mockImplementation(() => new Promise((resolve) => { confirm = resolve; }));
    setupAutoUpdater(() => [], { daemonGate: gate, platform: "win32" });
    emitUpdater("update-downloaded", { version: "0.7.1" });
    const manual = invokeIpc("updater:install");
    await vi.advanceTimersByTimeAsync(0);
    expect(emitApp("before-quit").preventDefault).toHaveBeenCalled();
    confirm(false);
    await manual;
    expect(gate.prepare).toHaveBeenCalledTimes(1);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(ctx.appQuit).toHaveBeenCalledTimes(1);
    expect(ctx.quitAndInstall).not.toHaveBeenCalled();
  });

  it.each(["ready", "busy", "timeout", "error"] as const)("handles ordinary quit with a %s daemon", async (kind) => {
    const gate = makeGate();
    if (kind === "error") gate.prepare.mockRejectedValue(new Error("probe failed"));
    else gate.prepare.mockResolvedValue(kind === "busy" ? { kind, activeTasks: 1 } : { kind });
    setupAutoUpdater(() => [], { daemonGate: gate, platform: "win32" });
    expect(emitApp("before-quit").preventDefault).not.toHaveBeenCalled();
    emitUpdater("update-downloaded", { version: "0.7.1" });
    expect(emitApp("before-quit").preventDefault).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(gate.confirmInstallWhileBusy).not.toHaveBeenCalled();
    expect(autoUpdater.autoInstallOnAppQuit).toBe(kind !== "busy");
    expect(ctx.appQuit).toHaveBeenCalledTimes(1);
    expect(ctx.quitAndInstall).not.toHaveBeenCalled();
    expect(emitApp("before-quit").preventDefault).not.toHaveBeenCalled();
  });

  it.each([false, true])("recovers a failed install unless the app has reached will-quit (%s)", async (quitting) => {
    const gate = makeGate();
    setupAutoUpdater(() => [], { daemonGate: gate, platform: "win32" });
    await invokeIpc("updater:install");
    if (quitting) emitApp("will-quit");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(gate.resumeAfterAbortedInstall).toHaveBeenCalledTimes(quitting ? 0 : 1);
    if (!quitting) {
      await invokeIpc("updater:install");
      expect(ctx.quitAndInstall).toHaveBeenCalledTimes(2);
    }
  });
});

describe("createElectronBusyInstallPrompt", () => {
  it.each([0, 1, 2])("offers only immediate installation or cancellation (response=%s)", async (response) => {
    const showMessageBox = vi.fn(async () => ({ response }));
    await expect(createElectronBusyInstallPrompt(showMessageBox)(2)).resolves.toBe(response === 0);
    expect(showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      buttons: ["Install now", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: "2 runs are active on this device.",
    }));
  });

  it("localizes the busy-install dialog for non-English OS locales", async () => {
    const showMessageBox = vi.fn(async () => ({ response: 1 }));
    await expect(
      createElectronBusyInstallPrompt(showMessageBox, () => "zh-CN")(2),
    ).resolves.toBe(false);
    expect(showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      title: "安装更新",
      buttons: ["立即安装", "取消"],
      message: "此设备上有 2 次运行尚未结束。",
    }));
  });
});
