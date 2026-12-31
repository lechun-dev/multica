import { configureAms, amsUrl } from "./ams-provider";
import { autoUpdater, type UpdateDownloadedEvent } from "electron-updater";
import { createAmsCheck, verifyMacIdentity, type AmsCheckResult } from "./ams-consent";
import { app, dialog, net, session, type BrowserWindow, ipcMain } from "electron";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import type {
  InstallUpdateResult,
  ManualUpdateCheckResult,
  UpdaterPreferences,
} from "../shared/updater-types";
import {
  DEFAULT_UPDATER_PREFERENCES,
  loadUpdaterPreferences,
  saveUpdaterPreferences,
  updaterPreferencesPath,
} from "./updater-preferences";
import {
  installMacUpdate,
  isPreparedMacUpdateReusable,
  prepareMacUpdate,
  resolveMacUpdateUrl,
  selectMacUpdateFile,
  type DownloadedMacUpdate,
  type MacUpdateInfo,
} from "./macos-custom-updater";
import {
  resolveDesktopIdentity,
  resolveDesktopUpdateChannel,
  type DesktopVariant,
} from "../shared/desktop-identity";

// Silent background updates: electron-updater downloads on its own as soon
// as `update-available` fires; we only surface UI when the package is fully
// downloaded and ready to install on next quit.
// macOS uses a local replacement flow below because Squirrel.Mac rejects
// ad-hoc signed private builds before they can be installed.
const useMacCustomUpdater = process.platform === "darwin" && app.isPackaged === true;
autoUpdater.autoDownload = !useMacCustomUpdater;
autoUpdater.autoInstallOnAppQuit = !useMacCustomUpdater;

const DESKTOP_VARIANT: DesktopVariant = resolveDesktopIdentity({
  isDev: false,
  variant: (import.meta.env as ImportMetaEnv & {
    readonly VITE_MULTICA_DESKTOP_VARIANT?: string;
  }).VITE_MULTICA_DESKTOP_VARIANT,
}).variant;

interface ChannelConfigurableUpdater {
  channel: string | null;
  allowDowngrade: boolean;
}

/**
 * 2026-09-10 coder(lq): Select the feed from the packaged identity so stable,
 * Preview, official, and architecture-specific releases cannot cross-update.
 */
export function configureDesktopUpdateChannel(
  updater: ChannelConfigurableUpdater,
  variant: DesktopVariant = DESKTOP_VARIANT,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): void {
  let channel = resolveDesktopUpdateChannel({ variant, platform, arch });
  // Preserve the official distribution's existing architecture feeds.
  if (!channel && platform === "win32" && arch === "arm64") channel = "latest-arm64";
  if (!channel && platform === "darwin" && arch === "x64") channel = "latest-x64";
  if (!channel) return;

  updater.channel = channel;
  // Assigning AppUpdater.channel automatically enables downgrades.
  updater.allowDowngrade = false;
}

export function configureMacX64UpdateChannel(
  updater: ChannelConfigurableUpdater,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): void {
  if (platform !== "darwin" || arch !== "x64") return;

  // AppUpdater.channel enables allowDowngrade as a side effect. This channel
  // isolates a CPU architecture, not a release train, so preserve normal
  // monotonic version behavior after selecting the architecture feed.
  updater.channel = "latest-lechun-x64";
  updater.allowDowngrade = false;
}

// electron-builder does not architecture-suffix macOS update metadata.
// package.mjs publishes macOS x64 as `latest-lechun-x64-mac.yml`; the established
// arm64 feed and runtime path remain unchanged.
configureDesktopUpdateChannel(autoUpdater);

const STARTUP_CHECK_DELAY_MS = 5_000;
const PERIODIC_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const ELECTRON_UPDATE_SESSION = "electron-updater";

const MAX_UPDATE_ERROR_LENGTH = 240;

/**
 * 2026-08-29 coder(lq): Keep provider internals out of the user-facing
 * notification. GitHub's private-release errors can include long URLs,
 * headers, and stack traces; they are useful in the main-process log but are
 * too noisy (and potentially sensitive) for the renderer.
 */
export function formatUpdaterError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw.replace(/\s+/g, " ").trim();
  if (!message) return "Unknown update error";

  if (
    /(?:HTTP|status(?: code)?)[ :]*404|cannot find .*latest[^ ]*\.yml|authentication token/i.test(
      message,
    )
  ) {
    return "Update files are temporarily unavailable. Please try again later.";
  }

  if (
    /(?:HTTP|status(?: code)?)[ :]*(?:401|403)|timed out|timeout|econnreset|enotfound|network|ERR_(?:INTERNET_DISCONNECTED|CONNECTION_RESET|CONNECTION_TIMED_OUT|NAME_NOT_RESOLVED)|offline/i.test(
      message,
    )
  ) {
    return "Unable to reach the update server. We’ll retry automatically.";
  }

  if (message.length > MAX_UPDATE_ERROR_LENGTH) {
    return `${message.slice(0, MAX_UPDATE_ERROR_LENGTH - 1)}…`;
  }
  return message;
}

type RendererChannel =
  | "updater:update-available"
  | "updater:download-progress"
  | "updater:update-downloaded"
  | "updater:update-error";

function isDestroyedObjectError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("Object has been destroyed");
}

function sendToLiveRenderer(
  win: BrowserWindow | null,
  channel: RendererChannel,
  payload: unknown,
): void {
  if (!win || win.isDestroyed()) return;

  try {
    const { webContents } = win;
    if (webContents.isDestroyed()) return;
    webContents.send(channel, payload);
  } catch (err) {
    if (isDestroyedObjectError(err)) return;
    throw err;
  }
}

/** 2026-08-29 coder(lq): Use electron-updater's network stack for the custom
 * macOS archive download so system proxy/VPN settings are honored consistently
 * with metadata requests. */
function requestMacUpdateWithElectron(url: URL): Promise<IncomingMessage> {
  return new Promise((resolveRequest, reject) => {
    let settled = false;
    let redirectCount = 0;
    const request = net.request({
      url: url.toString(),
      method: "GET",
      redirect: "manual",
      session: session.fromPartition(ELECTRON_UPDATE_SESSION, { cache: false }),
    });
    const resolveOnce = (response: IncomingMessage) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectionTimeout);
      resolveRequest(response);
    };
    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectionTimeout);
      reject(error);
    };
    request.on("redirect", (_statusCode, _method, _redirectUrl) => {
      if (redirectCount >= 5) {
        rejectOnce(new Error("Too many redirects while downloading update"));
        request.abort();
        return;
      }
      redirectCount += 1;
      // 2026-08-29 coder(lq): Electron cancels a manual redirect unless
      // followRedirect() is called synchronously from this event. Calling it
      // from the response handler races Chromium's cancellation and surfaces
      // "Redirect was cancelled" to the update UI.
      request.followRedirect();
    });
    const connectionTimeout = setTimeout(() => {
      rejectOnce(new Error("Update download timed out"));
      request.abort();
    }, 60 * 1000);
    request.on("response", (response) => {
      clearTimeout(connectionTimeout);
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        response.on("data", () => undefined);
        rejectOnce(new Error(`Update download failed with HTTP ${status}`));
        return;
      }
      // 2026-08-29 coder(lq): Electron's response is Node stream-compatible,
      // although Electron does not expose the Node declaration directly.
      resolveOnce(response as unknown as IncomingMessage);
    });
    request.on("error", (error) => {
      rejectOnce(error);
    });
    request.end();
  });
}

// Single-flight guard around checkForUpdates(). With autoDownload=true the
// startup, periodic, and manual triggers can all kick off downloads, and
// overlapping calls have caused duplicate download warnings in the past
// (see electronjs.org/docs/latest/api/auto-updater). Coalesce concurrent
// callers onto the same in-flight promise.
let inFlightCheck: Promise<unknown> | null = null;
function checkForUpdatesOnce(): Promise<unknown> {
  if (inFlightCheck) return inFlightCheck;
  const p = autoUpdater
    .checkForUpdates()
    .then((result) => {
      // checkForUpdates resolves as soon as metadata is fetched; the actual
      // download (when autoDownload=true) is exposed on result.downloadPromise.
      // Without a handler a download failure becomes an unhandled rejection
      // in the main process — Node may terminate it on future versions.
      void (result as { downloadPromise?: Promise<unknown> } | null)?.downloadPromise?.catch(
        (err) => {
          console.error("Failed to download update:", err);
        },
      );
      return result;
    })
    .finally(() => {
      if (inFlightCheck === p) inFlightCheck = null;
    });
  inFlightCheck = p;
  return p;
}

export function setupAutoUpdater(
  getMainWindow: () => BrowserWindow | null,
  options: {
    serverUrl?: string;
    /** Kept for backwards compatibility with older callers. */
    enabled?: boolean;
    /** Optional per-build channel, used by the Lechun distribution. */
    channel?: string;
    /** Display name used in user-facing update errors. */
    productName?: string;
  } = {},
): void {
  const privateDeploymentUpdateMessage = `Updates are managed by your private ${options.productName ?? "deployment"} deployment administrator.`;
  // 2026-08-27 coder(lq): Desktop releases are published to the configured
  // public GitHub repository, so private deployments can safely use the same
  // updater without embedding credentials or falling back to upstream.
  const updatesAvailable = options.enabled !== false;
  if (options.channel) {
    // Setting a custom channel also enables allowDowngrade in
    // electron-updater. That side effect is useful when switching between
    // prerelease channels, but not for the official/Lechun distribution
    // split: a newer package must never be replaced by an older one merely
    // because the channel changed.
    autoUpdater.channel = options.channel;
    autoUpdater.allowDowngrade = false;
  }
  const ams = configureAms(autoUpdater);
  const preferencesFilePath = updaterPreferencesPath(app.getPath("userData"));
  const macUpdateCacheDirectory = join(app.getPath("userData"), "updates", "macos");
  let macUpdateInfo: MacUpdateInfo | null = null;
  let downloadedMacUpdate: DownloadedMacUpdate | null = null;
  let macDownloadPromise: Promise<DownloadedMacUpdate> | null = null;
  const showProgress = (percent: number) => {
    const win = getMainWindow();
    if (ams && win && !win.isDestroyed()) win.setProgressBar(percent / 100);
    sendToLiveRenderer(win, "updater:download-progress", { percent });
  };
  // 2026-08-29 coder(lq): Coalesce event-driven and manual downloads so two
  // renderer actions cannot overwrite the same verified update archive.
  const downloadMacUpdateOnce = (info: MacUpdateInfo): Promise<DownloadedMacUpdate> => {
    if (macDownloadPromise) return macDownloadPromise;
    const promise = (async () => {
      // 2026-09-11 coder(lq): A periodic or manual check may rediscover the
      // same release after it is ready. Reuse that staged app instead of
      // deleting its extraction directory and downloading it again.
      const preparedUpdate = downloadedMacUpdate;
      if (
        !ams && preparedUpdate &&
        (await isPreparedMacUpdateReusable(preparedUpdate, info.version))
      ) {
        return preparedUpdate;
      }
      const file = selectMacUpdateFile(info, process.arch);
      const resolvedFile = {
        ...file,
        url: amsUrl(info) ?? resolveMacUpdateUrl(file.url, info.tag),
      };
      sendToLiveRenderer(getMainWindow(), "updater:download-progress", { percent: 0 });
      const update = await prepareMacUpdate(
        resolvedFile,
        macUpdateCacheDirectory,
        info.version,
        process.arch,
        showProgress,
        requestMacUpdateWithElectron,
      );
      update.releaseNotes = info.releaseNotes;
      downloadedMacUpdate = update;
      return update;
    })();
    macDownloadPromise = promise;
    void promise
      .finally(() => {
        if (macDownloadPromise === promise) macDownloadPromise = null;
      })
      .catch(() => undefined);
    return promise;
  };
  const amsFailure = () => app.getLocale().startsWith("zh")
    ? "无法完成更新，请重新检查版本和网络连接。"
    : "Update failed. Check your connection and check for updates again.";
  const amsFlow = ams ? createAmsCheck({
    current: autoUpdater.currentVersion.version,
    reminderPath: join(app.getPath("userData"), "ams-update-reminder.json"),
    check: () => checkForUpdatesOnce() as Promise<AmsCheckResult>,
    onApprovalFailure: () => {
      sendToLiveRenderer(getMainWindow(), "updater:update-error", { message: amsFailure() });
      dialog.showErrorBox(app.getName(), amsFailure());
    },
    ask: async (info) => {
      const zh = app.getLocale().startsWith("zh");
      const size = ((info.files[0].size ?? 0) / 1048576).toFixed(1);
      const notes = typeof info.releaseNotes === "string" ? info.releaseNotes : "";
      const choice = await dialog.showMessageBox({
        type: "info",
        message: zh ? "发现新版本" : "Update available",
        detail: [
          (zh ? "当前版本 v" : "Installed v") + autoUpdater.currentVersion.version,
          (zh ? "最新版本 v" : "Available v") + info.version + " · " + size + " MiB",
          notes,
        ].join("\n"),
        buttons: zh ? ["立即下载", "稍后提醒"] : ["Download now", "Remind me later"],
        defaultId: 1, cancelId: 1, noLink: true,
      });
      return choice.response === 0;
    },
    download: async (info) => {
      const payload = { version: info.version, releaseNotes: info.releaseNotes, ams: true };
      sendToLiveRenderer(getMainWindow(), "updater:update-available", payload);
      try {
        if (useMacCustomUpdater) {
          await downloadMacUpdateOnce(info);
          sendToLiveRenderer(getMainWindow(), "updater:update-downloaded", payload);
        } else {
          await autoUpdater.downloadUpdate();
        }
      } finally {
        const win = getMainWindow();
        if (win && !win.isDestroyed()) win.setProgressBar(-1);
      }
    },
  }) : null;
  let automaticUpdatesEnabled =
    updatesAvailable && DEFAULT_UPDATER_PREFERENCES.automaticUpdates;
  let startupCheckElapsed = false;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let periodicTimer: ReturnType<typeof setInterval> | null = null;
  const preferencesReady = loadUpdaterPreferences(preferencesFilePath).then(
    (preferences) => {
      automaticUpdatesEnabled =
        updatesAvailable && preferences.automaticUpdates;
      return preferences;
    },
  );

  const runAutomaticCheck = (errorMessage: string): void => {
    void preferencesReady
      .then(() => {
        if (!updatesAvailable || !automaticUpdatesEnabled) return;
        if (amsFlow) return amsFlow.check(false);
        return checkForUpdatesOnce();
      })
      .catch((err) => {
        if (!ams) console.error(errorMessage, err);
      });
  };

  // Arm the startup + periodic background checks. Idempotent: an already-armed
  // timer is left in place so re-enabling never stacks duplicate schedules.
  const scheduleBackgroundChecks = (): void => {
    if (startupTimer === null && !startupCheckElapsed) {
      // Initial check shortly after startup so we don't block boot.
      startupTimer = setTimeout(() => {
        startupTimer = null;
        startupCheckElapsed = true;
        runAutomaticCheck("Failed to check for updates:");
      }, STARTUP_CHECK_DELAY_MS);
    }
    if (periodicTimer === null) {
      // Background poll so long-running sessions still pick up new releases
      // without requiring the user to restart the app.
      periodicTimer = setInterval(() => {
        runAutomaticCheck("Periodic update check failed:");
      }, PERIODIC_CHECK_INTERVAL_MS);
    }
  };

  // Tear down the scheduled checks outright when automatic updates are turned
  // off. Relying only on an in-callback preference guard leaves the timers
  // running and lets a tick that races the preference flip still fire a check;
  // clearing them makes "disabled" mean no future background work, full stop.
  const cancelBackgroundChecks = (): void => {
    if (startupTimer !== null) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (periodicTimer !== null) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
  };

  autoUpdater.on("update-available", (info) => {
    if (ams) return;
    // Forwarded for renderer-side state tracking only; the notification UI
    // does not render an "available" affordance with autoDownload=true.
    sendToLiveRenderer(getMainWindow(), "updater:update-available", {
      version: info.version,
      releaseNotes: info.releaseNotes,
    });
    if (useMacCustomUpdater) {
      macUpdateInfo = info;
      void (async () => {
        await downloadMacUpdateOnce(info);
        sendToLiveRenderer(getMainWindow(), "updater:update-downloaded", {
          version: info.version,
          releaseNotes: info.releaseNotes,
        });
      })().catch((err) => {
        console.error("Failed to download macOS update:", err);
        sendToLiveRenderer(getMainWindow(), "updater:update-error", {
          message: formatUpdaterError(err),
        });
      });
    }
  });

  autoUpdater.on("update-not-available", () => {
    if (ams) return;
    if (useMacCustomUpdater) {
      macUpdateInfo = null;
      downloadedMacUpdate = null;
    }
  });

  autoUpdater.on("download-progress", (progress) => {
    showProgress(progress.percent);
  });

  autoUpdater.on("update-downloaded", (info: UpdateDownloadedEvent) => {
    sendToLiveRenderer(getMainWindow(), "updater:update-downloaded", {
      ...(ams ? { ams: true } : {}),
      version: info.version,
      releaseNotes: info.releaseNotes,
    });
  });

  autoUpdater.on("error", (err) => {
    if (ams) return;
    console.error("Auto-updater error:", err);
    sendToLiveRenderer(getMainWindow(), "updater:update-error", {
      message: formatUpdaterError(err),
    });
  });

  // Retained for IPC back-compat with older renderer bundles. On macOS this
  // also provides an explicit retry for the custom download path.
  ipcMain.handle("updater:download", async () => {
    if (ams) throw Error("Check for updates and confirm the download first");
    if (!useMacCustomUpdater) return autoUpdater.downloadUpdate();
    if (!macUpdateInfo) throw new Error("No macOS update is available to download");
    const update = await downloadMacUpdateOnce(macUpdateInfo);
    sendToLiveRenderer(getMainWindow(), "updater:update-downloaded", {
      version: macUpdateInfo.version,
      releaseNotes: macUpdateInfo.releaseNotes,
    });
    return [update.archivePath];
  });

  ipcMain.handle("updater:install", async (): Promise<InstallUpdateResult> => {
    try {
      if (amsFlow) await amsFlow.beforeInstall();
      if (useMacCustomUpdater) {
        if (!downloadedMacUpdate) {
          throw new Error("The macOS update has not finished downloading");
        }
        const executablePath = process.execPath;
        const bundleMarker = ".app/";
        const bundleIndex = executablePath.indexOf(bundleMarker);
        if (bundleIndex < 0) throw new Error("Unable to locate the current macOS app bundle");
        const currentAppPath = executablePath.slice(0, bundleIndex + ".app".length);
        if (ams) await verifyMacIdentity(currentAppPath, downloadedMacUpdate.appPath);
        await installMacUpdate(
          downloadedMacUpdate,
          currentAppPath,
          process.pid,
          macUpdateCacheDirectory,
        );
        app.quit();
        return { success: true };
      }
      autoUpdater.quitAndInstall(false, true);
      return { success: true };
    } catch (err) {
      if (amsFlow) {
        amsFlow.resetInstall();
        return { success: false, error: amsFailure() };
      }
      const message = formatUpdaterError(err);
      // 2026-08-28 coder(lq): Return installation failures to the renderer so
      // the update prompt does not silently ignore a failed restart.
      console.error("Failed to install update:", err);
      return { success: false, error: message };
    }
  });

  ipcMain.handle(
    "updater:get-preferences",
    async (): Promise<UpdaterPreferences> => {
      await preferencesReady;
      return { automaticUpdates: automaticUpdatesEnabled, updatesAvailable };
    },
  );

  ipcMain.handle(
    "updater:set-automatic-updates",
    async (_event, enabled: unknown): Promise<UpdaterPreferences> => {
      if (typeof enabled !== "boolean") {
        throw new TypeError("automaticUpdates must be a boolean");
      }

      await preferencesReady;
      if (!updatesAvailable && enabled) {
        throw new Error(privateDeploymentUpdateMessage);
      }
      const wasEnabled = automaticUpdatesEnabled;
      const preferences = { automaticUpdates: enabled };
      await saveUpdaterPreferences(preferencesFilePath, preferences);
      automaticUpdatesEnabled = enabled;

      if (!enabled) {
        cancelBackgroundChecks();
      } else if (!wasEnabled) {
        // If the startup check has already passed while the preference was off,
        // enabling it should take effect now instead of waiting up to one hour.
        if (startupCheckElapsed) {
          runAutomaticCheck("Failed to check for updates:");
        }
        scheduleBackgroundChecks();
      }

      return { ...preferences, updatesAvailable };
    },
  );

  ipcMain.handle("updater:check", async (): Promise<ManualUpdateCheckResult> => {
    if (!updatesAvailable) {
      return { ok: false, error: privateDeploymentUpdateMessage };
    }
    try {
      if (amsFlow) {
        const result = await amsFlow.check(true);
        if (result.ok && result.amsStatus === "downloaded") {
          sendToLiveRenderer(getMainWindow(), "updater:update-downloaded", {
            version: result.latestVersion, ams: true,
          });
        }
        return result;
      }
      const result = (await checkForUpdatesOnce()) as
        | { updateInfo: { version: string }; isUpdateAvailable?: boolean }
        | null;
      const currentVersion = app.getVersion();
      // Trust electron-updater's own decision rather than re-deriving it from
      // a version-string compare. The two diverge for pre-release channels,
      // staged rollouts, downgrades, and minimum-system-version gates — in
      // those cases updateInfo.version differs from app.getVersion() but no
      // `update-available` event fires, so showing "available" here would
      // promise a download prompt that never appears.
      return {
        ok: true,
        currentVersion,
        latestVersion: result?.updateInfo.version ?? currentVersion,
        available: result?.isUpdateAvailable ?? false,
      };
    } catch (err) {
      if (ams) return { ok: false, error: amsFailure() };
      console.error("Failed to check for updates:", err);
      return { ok: false, error: formatUpdaterError(err) };
    }
  });

  // Initial check shortly after startup so we don't block boot, plus a
  // background poll for long-running sessions. Both are torn down when the
  // user disables automatic updates and re-armed when they turn them back on.
  if (updatesAvailable) scheduleBackgroundChecks();
}
