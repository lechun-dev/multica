import { autoUpdater, type UpdateDownloadedEvent } from "electron-updater";
import {
  app,
  net,
  session,
  type BrowserWindow,
  type MessageBoxOptions,
  ipcMain,
} from "electron";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import type {
  InstallUpdateResult,
  ManualUpdateCheckResult,
  UpdaterDownloadState,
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
import type { DaemonInstallPrep } from "./update-install-gate";
import { classifyUpdaterError } from "./updater-errors";
import { type DialogLocale, resolveDialogLocale } from "./dialog-locale";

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
  const channel = resolveDesktopUpdateChannel({ variant, platform, arch });
  if (channel) {
    updater.channel = channel;
    if (platform === "darwin" && arch === "x64") {
      updater.allowDowngrade = false;
    }
    return;
  }

  // Preserve the official distribution's existing architecture feeds.
  // Selecting a channel enables downgrades as a side effect; the feed isolates
  // an architecture, not a release train, so versions stay monotonic.
  if (platform === "win32" && arch === "arm64") {
    updater.channel = "latest-arm64";
    updater.allowDowngrade = false;
  }
  if (platform === "darwin" && arch === "x64") {
    updater.channel = "latest-x64";
    updater.allowDowngrade = false;
  }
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
// quitAndInstall only quits once the installer has been spawned. If the app is
// still running this long afterwards, the install bailed and the daemon we
// stopped for it must be brought back.
const INSTALL_QUIT_WATCHDOG_MS = 10_000;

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

// Injected so the updater does not own the daemon manager's state.
export interface UpdaterDaemonGate {
  prepare: (options: {
    interruptActiveTasks: boolean;
  }) => Promise<DaemonInstallPrep>;
  resumeAfterAbortedInstall: () => void;
  confirmInstallWhileBusy: (activeTasks: number) => Promise<boolean>;
}

export interface SetupAutoUpdaterOptions {
  serverUrl?: string;
  /** Kept for backwards compatibility with older callers. */
  enabled?: boolean;
  /** Optional per-build channel, used by the Lechun distribution. */
  channel?: string;
  /** Display name used in user-facing update errors. */
  productName?: string;
  daemonGate?: UpdaterDaemonGate;
  platform?: NodeJS.Platform;
}

const BUSY_INSTALL_COPY: Record<
  DialogLocale,
  {
    title: string;
    installNow: string;
    cancel: string;
    message: (count: number) => string;
    detail: string;
  }
> = {
  en: {
    title: "Install update",
    installNow: "Install now",
    cancel: "Cancel",
    message: (count) =>
      `${count} ${count === 1 ? "run is" : "runs are"} active on this device.`,
    detail: "Installing now stops the daemon and interrupts active runs.",
  },
  "zh-Hans": {
    title: "安装更新",
    installNow: "立即安装",
    cancel: "取消",
    message: (count) => `此设备上有 ${count} 次运行尚未结束。`,
    detail: "立即安装会停止守护进程并中断这些运行。",
  },
  "zh-Hant": {
    title: "安裝更新",
    installNow: "立即安裝",
    cancel: "取消",
    message: (count) => `此裝置上有 ${count} 次執行尚未結束。`,
    detail: "立即安裝會停止守護進程並中斷這些執行。",
  },
  ja: {
    title: "アップデートをインストール",
    installNow: "今すぐインストール",
    cancel: "キャンセル",
    message: (count) => `このデバイスで ${count} 件の実行が進行中です。`,
    detail: "今すぐインストールするとデーモンが停止し、実行中の処理が中断されます。",
  },
  ko: {
    title: "업데이트 설치",
    installNow: "지금 설치",
    cancel: "취소",
    message: (count) => `이 기기에서 ${count}개의 실행이 진행 중입니다.`,
    detail: "지금 설치하면 데몬이 중지되고 진행 중인 실행이 중단됩니다.",
  },
  fr: {
    title: "Installer la mise à jour",
    installNow: "Installer maintenant",
    cancel: "Annuler",
    message: (count) =>
      count === 1
        ? "1 exécution est en cours sur cet appareil."
        : `${count} exécutions sont en cours sur cet appareil.`,
    detail: "L'installation immédiate arrête le démon et interrompt les exécutions en cours.",
  },
  es: {
    title: "Instalar actualización",
    installNow: "Instalar ahora",
    cancel: "Cancelar",
    message: (count) =>
      count === 1
        ? "Hay 1 ejecución activa en este dispositivo."
        : `Hay ${count} ejecuciones activas en este dispositivo.`,
    detail: "Instalar ahora detiene el daemon e interrumpe las ejecuciones activas.",
  },
  ru: {
    title: "Установить обновление",
    installNow: "Установить сейчас",
    cancel: "Отмена",
    message: (count) => `На этом устройстве активно запусков: ${count}.`,
    detail: "Установка сейчас остановит демон и прервёт активные запуски.",
  },
};

export function createElectronBusyInstallPrompt(
  showMessageBox: (
    options: MessageBoxOptions,
  ) => Promise<{ response: number }>,
  getPreferredLanguage: () => string = () => "en",
): (activeTasks: number) => Promise<boolean> {
  return async (activeTasks) => {
    const copy = BUSY_INSTALL_COPY[resolveDialogLocale(getPreferredLanguage())];
    const { response } = await showMessageBox({
      type: "question",
      buttons: [copy.installNow, copy.cancel],
      defaultId: 1,
      cancelId: 1,
      title: copy.title,
      message: copy.message(activeTasks),
      detail: copy.detail,
    });
    return response === 0;
  };
}

type RendererChannel =
  | "updater:update-available"
  | "updater:download-progress"
  | "updater:download-state"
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
export function setupAutoUpdater(
  getMainWindows: () => readonly BrowserWindow[],
  options: SetupAutoUpdaterOptions = {},
): void {
  // Every main window mounts the update banner, so each one hears progress.
  const broadcast = (channel: RendererChannel, payload: unknown) => {
    for (const win of getMainWindows()) sendToLiveRenderer(win, channel, payload);
  };
  let downloadState: UpdaterDownloadState = { status: "idle" };
  const setDownloadState = (state: UpdaterDownloadState) => {
    downloadState = state;
    broadcast("updater:download-state", state);
  };
  const reportDownloadFailure = (err: unknown) => {
    if (downloadState.status === "downloading") {
      setDownloadState({ status: "error", reason: classifyUpdaterError(err) });
    }
  };
  // Startup, periodic, and manual checks share one in-flight metadata request.
  let inFlightCheck: ReturnType<typeof autoUpdater.checkForUpdates> | null = null;
  function checkForUpdatesOnce(): ReturnType<typeof autoUpdater.checkForUpdates> {
    if (inFlightCheck) return inFlightCheck;
    const pending = autoUpdater.checkForUpdates().then((result) => {
      // Metadata resolves before the automatic download. Handle rejection even
      // when a provider does not emit an error event for that failure.
      void result?.downloadPromise?.catch((err) => {
        console.error("Failed to download update:", err);
        reportDownloadFailure(err);
      });
      return result;
    }).finally(() => {
      if (inFlightCheck === pending) inFlightCheck = null;
    });
    inFlightCheck = pending;
    return pending;
  }
  const platform = options.platform ?? process.platform;
  // Only Windows locks a running executable against replacement; macOS and
  // Linux keep their existing update path untouched.
  const daemonGate = platform === "win32" ? (options.daemonGate ?? null) : null;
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
  const preferencesFilePath = updaterPreferencesPath(app.getPath("userData"));
  const macUpdateCacheDirectory = join(app.getPath("userData"), "updates", "macos");
  let macUpdateInfo: MacUpdateInfo | null = null;
  let downloadedMacUpdate: DownloadedMacUpdate | null = null;
  let macDownloadPromise: Promise<DownloadedMacUpdate> | null = null;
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
        preparedUpdate &&
        (await isPreparedMacUpdateReusable(preparedUpdate, info.version))
      ) {
        return preparedUpdate;
      }
      const file = selectMacUpdateFile(info, process.arch);
      const resolvedFile = {
        ...file,
        url: resolveMacUpdateUrl(file.url, info.tag),
      };
      broadcast("updater:download-progress", { percent: 0 });
      const update = await prepareMacUpdate(
        resolvedFile,
        macUpdateCacheDirectory,
        info.version,
        process.arch,
        (percent) =>
          broadcast("updater:download-progress", {
            percent,
          }),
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
        return checkForUpdatesOnce();
      })
      .catch((err) => {
        console.error(errorMessage, err);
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

  let updateReadyToInstall = false;
  let installFlow: Promise<boolean> | null = null;
  let quitRequested = false;
  let finishing = false;
  let appQuitting = false;

  const finish = (install: boolean, manual: boolean): void => {
    finishing = true;
    const previousAutoInstall = autoUpdater.autoInstallOnAppQuit;
    if (!install) autoUpdater.autoInstallOnAppQuit = false;
    setTimeout(() => {
      if (appQuitting) return;
      finishing = false;
      quitRequested = false;
      autoUpdater.autoInstallOnAppQuit = previousAutoInstall;
      daemonGate?.resumeAfterAbortedInstall();
    }, INSTALL_QUIT_WATCHDOG_MS);
    if (install && manual) autoUpdater.quitAndInstall(false, true);
    else app.quit();
  };

  // All entry points join this promise. Once stopping starts, nobody cancels
  // or replaces its PID wait, and no other flow can resume the daemon.
  const installWithDaemonGate = (manual: boolean): Promise<boolean> => {
    if (installFlow) return installFlow;
    if (finishing || !daemonGate) return Promise.resolve(false);
    installFlow = (async () => {
      let install = true;
      try {
        const prep = await daemonGate.prepare({ interruptActiveTasks: false });
        if (prep.kind === "busy") {
          install = manual && await daemonGate.confirmInstallWhileBusy(prep.activeTasks);
          if (install) await daemonGate.prepare({ interruptActiveTasks: true });
        }
      } catch (err) {
        // Preserve the existing installer fallback if preparation fails.
        console.error("[updater] daemon preparation failed; installing anyway:", err);
      }
      if (install) finish(true, manual);
      else {
        daemonGate.resumeAfterAbortedInstall();
        if (quitRequested) finish(false, false);
      }
      return install;
    })().finally(() => { installFlow = null; });
    return installFlow;
  };

  if (daemonGate) {
    app.on("will-quit", () => { appQuitting = true; });
    app.on("before-quit", (event) => {
      if (finishing || !updateReadyToInstall || !autoUpdater.autoInstallOnAppQuit) return;
      event.preventDefault();
      quitRequested = true;
      void installWithDaemonGate(false).catch((err) => {
        console.error("[updater] quit-time installation failed:", err);
      });
    });
  }

  autoUpdater.on("update-available", (info) => {
    setDownloadState({ status: "downloading", version: info.version });
    // Forwarded for renderer-side state tracking only; the notification UI
    // does not render an "available" affordance with autoDownload=true.
    broadcast("updater:update-available", {
      version: info.version,
      releaseNotes: info.releaseNotes,
    });
    if (useMacCustomUpdater) {
      macUpdateInfo = info;
      void (async () => {
        await downloadMacUpdateOnce(info);
        setDownloadState({ status: "downloaded", version: info.version });
        broadcast("updater:update-downloaded", {
          version: info.version,
          releaseNotes: info.releaseNotes,
        });
      })().catch((err) => {
        console.error("Failed to download macOS update:", err);
        reportDownloadFailure(err);
        broadcast("updater:update-error", {
          message: formatUpdaterError(err),
        });
      });
    }
  });

  autoUpdater.on("update-not-available", () => {
    if (useMacCustomUpdater) {
      macUpdateInfo = null;
      downloadedMacUpdate = null;
    }
  });

  autoUpdater.on("download-progress", (progress) => {
    broadcast("updater:download-progress", {
      percent: progress.percent,
    });
  });

  autoUpdater.on("update-downloaded", (info: UpdateDownloadedEvent) => {
    updateReadyToInstall = true;
    setDownloadState({ status: "downloaded", version: info.version });
    broadcast("updater:update-downloaded", {
      version: info.version,
      releaseNotes: info.releaseNotes,
    });
  });

  autoUpdater.on("error", (err) => {
    console.error("Auto-updater error:", err);
    reportDownloadFailure(err);
    broadcast("updater:update-error", {
      message: formatUpdaterError(err),
    });
  });

  ipcMain.handle("updater:get-download-state", (): UpdaterDownloadState => downloadState);

  // Retained for IPC back-compat with older renderer bundles. On macOS this
  // also provides an explicit retry for the custom download path.
  ipcMain.handle("updater:download", async () => {
    if (!useMacCustomUpdater) return autoUpdater.downloadUpdate();
    if (!macUpdateInfo) throw new Error("No macOS update is available to download");
    const update = await downloadMacUpdateOnce(macUpdateInfo);
    setDownloadState({ status: "downloaded", version: macUpdateInfo.version });
    broadcast("updater:update-downloaded", {
      version: macUpdateInfo.version,
      releaseNotes: macUpdateInfo.releaseNotes,
    });
    return [update.archivePath];
  });

  ipcMain.handle("updater:install", async (): Promise<InstallUpdateResult> => {
    try {
      if (useMacCustomUpdater) {
        if (!downloadedMacUpdate) {
          throw new Error("The macOS update has not finished downloading");
        }
        const executablePath = process.execPath;
        const bundleMarker = ".app/";
        const bundleIndex = executablePath.indexOf(bundleMarker);
        if (bundleIndex < 0) throw new Error("Unable to locate the current macOS app bundle");
        const currentAppPath = executablePath.slice(0, bundleIndex + ".app".length);
        await installMacUpdate(
          downloadedMacUpdate,
          currentAppPath,
          process.pid,
          macUpdateCacheDirectory,
        );
        app.quit();
        return { success: true };
      }
      if (daemonGate) {
        const installed = await installWithDaemonGate(true);
        return installed
          ? { success: true }
          : { success: false, error: "Update installation was cancelled." };
      }
      autoUpdater.quitAndInstall(false, true);
      return { success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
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
      return { ok: false, error: privateDeploymentUpdateMessage, reason: "unavailable" };
    }
    try {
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
        downloadState,
      };
    } catch (err) {
      console.error("Manual update check failed:", err);
      return {
        ok: false,
        error: "Unable to check for updates. Please try again later.",
        reason: classifyUpdaterError(err),
      };
    }
  });

  // Initial check shortly after startup so we don't block boot, plus a
  // background poll for long-running sessions. Both are torn down when the
  // user disables automatic updates and re-armed when they turn them back on.
  if (updatesAvailable) scheduleBackgroundChecks();
}
