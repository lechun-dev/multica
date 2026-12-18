// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, WebContents } from "electron";
import { autoUpdater } from "electron-updater";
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
  userDataPath: "",
}));

vi.mock("electron-updater", () => {
  const autoUpdater = {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    channel: undefined as string | undefined,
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
  },
  BrowserWindow: class BrowserWindow {},
  ipcMain: {
    handle: ctx.ipcHandle,
  },
}));

import {
  configureDesktopUpdateChannel,
  configureMacX64UpdateChannel,
  formatUpdaterError,
  setupAutoUpdater,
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
  it.each([
    ["official", "win32", "x64", null],
    ["official", "win32", "arm64", "latest-arm64"],
    ["official", "darwin", "x64", "latest-x64"],
    ["official", "darwin", "arm64", null],
    ["official", "linux", "x64", null],
    ["official", "linux", "arm64", null],
    ["lechun", "win32", "x64", "latest-lechun"],
    ["lechun", "win32", "arm64", "latest-lechun-arm64"],
    ["lechun", "darwin", "x64", "latest-lechun-x64"],
    ["lechun", "darwin", "arm64", "latest-lechun"],
    ["lechun", "linux", "x64", "latest-lechun"],
    ["lechun", "linux", "arm64", "latest-lechun"],
  ] as const)("keeps %s %s %s on its feed without allowing downgrades", (variant, platform, arch, expected) => {
    let channel: string | null = null;
    const updater = {
      allowDowngrade: false,
      get channel(): string | null { return channel; },
      set channel(value: string | null) {
        channel = value;
        this.allowDowngrade = true; // electron-updater's channel setter
      },
    };
    configureDesktopUpdateChannel(updater, variant, platform, arch);
    expect(updater.channel).toBe(expected);
    expect(updater.allowDowngrade).toBe(false);
  });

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
    setupAutoUpdater(() => null, { serverUrl: "https://api.multica.ai" });

    await expect(invokeIpc("updater:get-preferences")).resolves.toEqual({
      automaticUpdates: true,
      updatesAvailable: true,
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(ctx.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("keeps the Lechun build on its own update feed", async () => {
    setupAutoUpdater(() => null, {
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
    setupAutoUpdater(() => null, { serverUrl: "https://api.multica.ai" });

    // Let the async preference load settle before advancing timers; otherwise
    // the in-flight readFile can resolve after afterEach() removes the temp
    // dir, default back to enabled=true, and fire a background check into the
    // next test's freshly-cleared mock (flake on slow CI).
    await invokeIpc("updater:get-preferences");

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 5_000);

    expect(ctx.checkForUpdates).not.toHaveBeenCalled();
  });

  it("persists the automatic update preference and stops future background checks", async () => {
    setupAutoUpdater(() => null, { serverUrl: "https://api.multica.ai" });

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

  it("keeps GitHub headers and URLs out of manual check results", async () => {
    setupAutoUpdater(() => null, { serverUrl: "https://mission.lechun.cc" });
    ctx.checkForUpdates.mockRejectedValueOnce(
      new Error("Cannot find latest.yml (https://github.com/example): HttpError: 404 Headers: {}"),
    );
    await expect(invokeIpc("updater:check")).resolves.toEqual({
      ok: false,
      error: "Update files are temporarily unavailable. Please try again later.",
    });
  });

  it("still allows an explicit manual check when automatic updates are disabled", async () => {
    writeFileSync(
      updaterPreferencesPath(ctx.userDataPath),
      JSON.stringify({ automaticUpdates: false }),
    );
    setupAutoUpdater(() => null, { serverUrl: "https://api.multica.ai" });

    await expect(invokeIpc("updater:check")).resolves.toMatchObject({
      ok: true,
    });

    expect(ctx.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("enables the configured updater for a private deployment", async () => {
    setupAutoUpdater(() => null, {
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
    setupAutoUpdater(() => win, { serverUrl: "https://api.multica.ai" });

    emitUpdater("download-progress", { percent: 42 });

    expect(send).toHaveBeenCalledWith("updater:download-progress", {
      percent: 42,
    });
  });

  it("reports a successful update installation through IPC", async () => {
    setupAutoUpdater(() => null, { serverUrl: "https://api.multica.ai" });

    await expect(invokeIpc("updater:install")).resolves.toEqual({
      success: true,
    });
    expect(ctx.quitAndInstall).toHaveBeenCalledWith(false, true);
  });

  it("returns update installation failures through IPC", async () => {
    ctx.quitAndInstall.mockImplementationOnce(() => {
      throw new Error("installer is unavailable");
    });
    setupAutoUpdater(() => null, { serverUrl: "https://api.multica.ai" });

    await expect(invokeIpc("updater:install")).resolves.toEqual({
      success: false,
      error: "installer is unavailable",
    });
  });

  it("forwards asynchronous updater errors to a live renderer", () => {
    const { win, send } = makeWindow();
    setupAutoUpdater(() => win, { serverUrl: "https://api.multica.ai" });

    emitUpdater("error", new Error("downloaded package is missing"));

    expect(send).toHaveBeenCalledWith("updater:update-error", {
      message: "downloaded package is missing",
    });
  });

  it("skips update progress when the BrowserWindow has already been destroyed", () => {
    setupAutoUpdater(() => makeDestroyedWindow(), {
      serverUrl: "https://api.multica.ai",
    });

    expect(() => emitUpdater("download-progress", { percent: 42 })).not.toThrow();
  });

  it("skips update progress when the BrowserWindow webContents has already been destroyed", () => {
    const { win, send } = makeWindowWithDestroyedWebContents();
    setupAutoUpdater(() => win, { serverUrl: "https://api.multica.ai" });

    expect(() => emitUpdater("download-progress", { percent: 42 })).not.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it("skips update progress when webContents.send loses a destroy race", () => {
    const { win, send } = makeWindowWithThrowingSend(
      new TypeError("Object has been destroyed"),
    );
    setupAutoUpdater(() => win, { serverUrl: "https://api.multica.ai" });

    expect(() => emitUpdater("download-progress", { percent: 42 })).not.toThrow();
    expect(send).toHaveBeenCalledWith("updater:download-progress", {
      percent: 42,
    });
  });

  it("rethrows non-destroy errors from webContents.send", () => {
    const { win } = makeWindowWithThrowingSend(new Error("boom"));
    setupAutoUpdater(() => win, { serverUrl: "https://api.multica.ai" });

    expect(() => emitUpdater("download-progress", { percent: 42 })).toThrow(
      "boom",
    );
  });
});
