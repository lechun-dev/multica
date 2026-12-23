import { useEffect, useState } from "react";
import { RefreshCw, X } from "lucide-react";
import { openExternal } from "@multica/views/platform";
import { DESKTOP_PRODUCT_NAME } from "../desktop-brand";
import { changelogUrl } from "../changelog-url";

// GitHub updates remain silent. AMS downloads follow explicit consent.
type UpdateState =
  | { status: "idle" }
  | { status: "downloading"; version: string; percent: number }
  | { status: "ready"; version: string; ams?: boolean };

export function UpdateNotification() {
  const [state, setState] = useState<UpdateState>({ status: "idle" });
  const [dismissed, setDismissed] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  useEffect(() => {
    const available = window.updater.onUpdateAvailable?.((info) => {
      if (!info.ams) return;
      setDismissed(false);
      setState({ status: "downloading", version: info.version, percent: 0 });
    });
    const progress = window.updater.onDownloadProgress?.(({ percent }) => {
      setState(old => old.status === "downloading"
        ? { ...old, percent: Math.min(100, Math.max(0, Math.round(percent))) }
        : old);
    });
    const cleanup = window.updater.onUpdateDownloaded((info) => {
      setState({ status: "ready", version: info.version, ams: info.ams });
      setDismissed(false);
      setInstalling(false);
      setInstallError(null);
    });
    const cleanupError = window.updater.onUpdateError((error) => {
      // 2026-09-02 coder(lq): Background update errors are logged and retried
      // by the main process; keep the desktop UI quiet unless the user starts
      // an install and that explicit action fails below.
      void error;
      setState(old => old.status === "downloading" ? { status: "idle" } : old);
    });
    return () => {
      available?.();
      progress?.();
      cleanup();
      cleanupError();
    };
  }, []);

  if (state.status === "idle") return null;
  if (dismissed) return null;

  return (
    <div className="fixed bottom-4 right-4 z-50 w-80 rounded-lg border border-border bg-background p-4 shadow-lg animate-in slide-in-from-bottom-2 fade-in duration-300">
      <button
        type="button"
        onClick={() => setDismissed(true)}
        className="absolute top-2 right-2 rounded-md p-1 text-muted-foreground hover:text-foreground transition-colors"
      >
        <X className="size-3.5" />
      </button>

      <div className="flex items-start gap-3">
        <div className="mt-0.5 rounded-md bg-success/10 p-1.5">
          <RefreshCw className="size-4 text-success" />
        </div>
        <div className="flex-1 min-w-0">
          {state.status === "downloading" ? (
            <div role="status">
              <p>Downloading v{state.version} · {state.percent}%</p>
              <progress aria-label="Download progress" max={100} value={state.percent} />
            </div>
          ) : <>
            <p className="text-body font-medium">{DESKTOP_PRODUCT_NAME} Update ready</p>
            <p className="text-caption text-muted-foreground mt-0.5">
              {state.ams ? `Restart now to install v${state.version}.` : `v${state.version} will be applied on next launch.`}
            </p>
          </>}
          {state.status === "ready" && installError && (
            <p role="alert" className="text-caption text-destructive mt-1">
              Update failed: {installError}
            </p>
          )}
          {state.status === "ready" && (
            <div className="mt-2 flex items-center gap-1.5">
              <button
                type="button"
                disabled={installing}
                onClick={async () => {
                  setInstalling(true);
                  setInstallError(null);
                  try {
                    const result = await window.updater.installUpdate();
                    if (result && !result.success) {
                      setInstalling(false);
                      setInstallError(result.error);
                    }
                  } catch (error) {
                    setInstalling(false);
                    setInstallError(
                      error instanceof Error ? error.message : String(error),
                    );
                  }
                }}
                className="inline-flex items-center rounded-md bg-primary px-3 py-1.5 text-caption font-medium text-primary-foreground hover:bg-primary/90 transition-colors"
              >
                {installing ? "Restarting…" : "Restart now"}
              </button>
              <button
                type="button"
                onClick={() => openExternal(changelogUrl(state.version))}
                className="inline-flex items-center rounded-md px-2 py-1.5 text-caption font-medium text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
              >
                See changelog
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
