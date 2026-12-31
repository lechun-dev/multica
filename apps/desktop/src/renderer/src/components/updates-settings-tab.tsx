import { useCallback, useEffect, useState } from "react";
import { AlertCircle, ArrowDownToLine, Check, Loader2 } from "lucide-react";
import { Button } from "@multica/ui/components/ui/button";
import { Switch } from "@multica/ui/components/ui/switch";
import { useT } from "@multica/views/i18n";
import { openExternal } from "@multica/views/platform";
import { SettingsCard, SettingsRow, SettingsTab } from "@multica/views/settings";
import { toast } from "sonner";
import { DESKTOP_PRODUCT_NAME } from "../desktop-brand";
import { changelogUrl } from "../changelog-url";

type CheckState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "up-to-date" }
  | { status: "available"; latestVersion: string }
  | { status: "downloaded"; version: string }
  | { status: "error"; message: string };

export function UpdatesSettingsTab() {
  const { t } = useT("settings");
  const [state, setState] = useState<CheckState>({ status: "idle" });
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null);
  const [automaticUpdates, setAutomaticUpdates] = useState(true);
  const [updatesAvailable, setUpdatesAvailable] = useState(true);
  const [preferencesReady, setPreferencesReady] = useState(false);
  const [savingPreference, setSavingPreference] = useState(false);
  const currentVersion = window.desktopAPI.appInfo.version;

  useEffect(() => {
    let mounted = true;
    void window.updater
      .getPreferences()
      .then((preferences) => {
        if (mounted) {
          setAutomaticUpdates(preferences.automaticUpdates);
          const available = preferences.updatesAvailable !== false;
          setUpdatesAvailable(available);
          if (!available) {
            setState({
              status: "error",
              message:
                `Updates are managed by your private ${DESKTOP_PRODUCT_NAME} deployment administrator.`,
            });
          }
        }
      })
      .catch(() => {
        // The main process falls back to enabled when preferences cannot be
        // read. Keep the same safe default if IPC itself becomes unavailable.
      })
      .finally(() => {
        if (mounted) setPreferencesReady(true);
      });

    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    const cleanupAvailable = window.updater.onUpdateAvailable((info) => {
      setDownloadProgress(0);
      setState({ status: "available", latestVersion: info.version });
    });
    const cleanupProgress = window.updater.onDownloadProgress((progress) => {
      setDownloadProgress(Math.max(0, Math.min(100, progress.percent)));
    });
    const cleanupDownloaded = window.updater.onUpdateDownloaded((info) => {
      setDownloadProgress(100);
      setState({ status: "downloaded", version: info.version });
    });
    const cleanupError = window.updater.onUpdateError((error) => {
      setDownloadProgress(null);
      setState({ status: "error", message: error.message });
    });

    return () => {
      cleanupAvailable();
      cleanupProgress();
      cleanupDownloaded();
      cleanupError();
    };
  }, []);

  const handleAutomaticUpdatesChange = useCallback(
    async (enabled: boolean) => {
      setSavingPreference(true);
      try {
        const preferences = await window.updater.setAutomaticUpdates(enabled);
        setAutomaticUpdates(preferences.automaticUpdates);
        toast.success(t(($) => $.auto_save.toast_saved), {
          id: "settings-auto-save",
        });
      } catch {
        toast.error(t(($) => $.desktop.updates.automatic_updates_save_failed));
      } finally {
        setSavingPreference(false);
      }
    },
    [t],
  );

  const handleCheck = useCallback(async () => {
    setState({ status: "checking" });
    setDownloadProgress(null);
    const result = await window.updater.checkForUpdates();
    if (!result.ok) {
      setState({ status: "error", message: result.error });
      return;
    }
    if (result.amsStatus) {
      setState(result.amsStatus === "deferred"
        ? { status: "idle" }
        : { status: "downloaded", version: result.latestVersion });
      return;
    }
    setState(
      result.available
        ? { status: "available", latestVersion: result.latestVersion }
        : { status: "up-to-date" },
    );
    if (!result.available) setDownloadProgress(null);
  }, []);

  return (
    <SettingsTab
      title={t(($) => $.desktop.updates.title)}
    >
      <SettingsCard>
        <SettingsRow label={t(($) => $.desktop.updates.current_version)}>
          <span className="font-mono text-caption text-muted-foreground">
            v{currentVersion}
            {/-(beta|rc)\.\d+$/.test(currentVersion) && " · " + t(($) => $.desktop.updates.prerelease)}
          </span>
        </SettingsRow>

        <SettingsRow
          label={t(($) => $.desktop.updates.changelog_title)}
          description={t(($) => $.desktop.updates.changelog_description)}
        >
          <Button
            variant="outline"
            size="sm"
            onClick={() => openExternal(changelogUrl(currentVersion))}
          >
            {t(($) => $.desktop.updates.view_changelog)}
          </Button>
        </SettingsRow>

        <SettingsRow
          label={t(($) => $.desktop.updates.automatic_updates_title)}
          description={t(($) => $.desktop.updates.automatic_updates_description)}
        >
          <Switch
            checked={automaticUpdates}
            onCheckedChange={handleAutomaticUpdatesChange}
            disabled={!updatesAvailable || !preferencesReady || savingPreference}
            aria-label={t(($) => $.desktop.updates.automatic_updates_title)}
          />
        </SettingsRow>

        <SettingsRow
          label={t(($) => $.desktop.updates.check_section_title)}
          align="start"
          description={
            <>
              <p>{t(($) => $.desktop.updates.check_section_description)}</p>
              {state.status === "up-to-date" && (
                <p className="mt-2 inline-flex items-center gap-1.5">
                  <Check className="size-3.5 text-success" />
                  {t(($) => $.desktop.updates.up_to_date)}
                </p>
              )}
              {state.status === "available" && (
                <p className="mt-2 inline-flex items-center gap-1.5">
                  <ArrowDownToLine className="size-3.5 text-primary" />
                  {t(($) => $.desktop.updates.downloading, {
                    version: state.latestVersion,
                  })}
                  {downloadProgress !== null && (
                    <span className="tabular-nums">({Math.round(downloadProgress)}%)</span>
                  )}
                </p>
              )}
              {state.status === "downloaded" && (
                <p className="mt-2 inline-flex items-center gap-1.5">
                  <Check className="size-3.5 text-success" />
                  {t(($) => $.desktop.updates.downloaded, {
                    version: state.version,
                  })}
                </p>
              )}
              {state.status === "error" && (
                <p className="mt-2 inline-flex items-center gap-1.5 text-destructive">
                  <AlertCircle className="size-3.5" />
                  {state.message}
                </p>
              )}
            </>
          }
        >
          <Button
            variant="outline"
            size="sm"
            onClick={handleCheck}
            disabled={!updatesAvailable || state.status === "checking"}
          >
            {state.status === "checking" ? (
              <>
                <Loader2 className="size-3.5 animate-spin" />
                {t(($) => $.desktop.updates.checking)}
              </>
            ) : (
              t(($) => $.desktop.updates.check_now)
            )}
          </Button>
        </SettingsRow>
      </SettingsCard>
    </SettingsTab>
  );
}
