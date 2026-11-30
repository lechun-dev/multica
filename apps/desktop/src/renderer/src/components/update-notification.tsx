import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useReducedMotion } from "@multica/core/appearance";
import { RefreshCw, X } from "@multica/ui/icons";
import { UI_EASE_OUT, UI_MOTION_DURATION } from "@multica/ui/lib/motion";
import { useT } from "@multica/views/i18n";
import { openExternal } from "@multica/views/platform";
import { changelogUrl } from "../changelog-url";

// Downloads run silently in the background (main process has
// autoDownload=true). The renderer only renders UI once the package is fully
// downloaded and waiting for a restart.
type UpdateState =
  | { status: "idle" }
  | { status: "ready"; version: string };

export function UpdateNotification() {
  const { t } = useT("settings");
  const prefersReducedMotion = useReducedMotion();
  const [state, setState] = useState<UpdateState>({ status: "idle" });
  const [dismissed, setDismissed] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  useEffect(() => {
    const cleanup = window.updater.onUpdateDownloaded((info) => {
      setState({ status: "ready", version: info.version });
      setDismissed(false);
      setInstalling(false);
      setInstallError(null);
    });
    const cleanupError = window.updater.onUpdateError((error) => {
      // 2026-09-02 coder(lq): Background update errors are logged and retried
      // by the main process; keep the desktop UI quiet unless the user starts
      // an install and that explicit action fails below.
      void error;
    });
    return () => {
      cleanup();
      cleanupError();
    };
  }, []);

  const visible = state.status === "ready" && !dismissed;

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          key="update-notification"
          initial={{ opacity: 0, y: prefersReducedMotion ? 0 : 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: prefersReducedMotion ? 0 : 8 }}
          transition={{
            duration: prefersReducedMotion ? 0 : UI_MOTION_DURATION.standard,
            ease: UI_EASE_OUT,
          }}
          className="fixed bottom-4 right-4 z-50 w-80 rounded-lg border border-border bg-background p-4 shadow-lg"
        >
          <button
            type="button"
            onClick={() => setDismissed(true)}
            className="absolute top-2 right-2 rounded-md p-1 text-muted-foreground hover:text-foreground transition-colors"
            aria-label={t(($) => $.desktop.updates.banner_dismiss)}
          >
            <X className="size-3.5" />
          </button>

          <div className="flex items-start gap-3">
            <div className="mt-0.5 rounded-md bg-success/10 p-1.5">
              <RefreshCw className="size-4 text-success" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-body font-medium">
                {t(($) => $.desktop.updates.banner_title)}
              </p>
              <p className="text-caption text-muted-foreground mt-0.5">
                {t(($) => $.desktop.updates.banner_body, { version: state.version })}
              </p>
              {installError && (
                <p
                  role="alert"
                  title={installError}
                  className="text-caption text-destructive mt-1"
                >
                  {t(($) => $.desktop.updates.download_failed)}
                </p>
              )}
              <div className="mt-2 flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    openExternal(changelogUrl(state.version))
                  }
                  className="inline-flex items-center rounded-md border border-border bg-background px-3 py-1.5 text-caption font-medium text-foreground hover:bg-accent transition-colors"
                >
                  {t(($) => $.desktop.updates.banner_changelog)}
                </button>
                <button
                  type="button"
                  disabled={installing}
                  aria-busy={installing}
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
                  {t(($) => $.desktop.updates.banner_restart)}
                </button>
              </div>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
