import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { runtimeModelsKeys } from "@multica/core/runtimes";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader,
  DialogTitle, DialogTrigger,
} from "@multica/ui/components/ui/dialog";
import { useT } from "@multica/views/i18n";
import type { WorkBuddyAction as Action, WorkBuddyStatus } from "../../../shared/workbuddy";

const failed: WorkBuddyStatus = { state: "error", enabled: false };

function ConnectionDialog() {
  const { t } = useT("settings");
  const client = useQueryClient();
  const [status, setStatus] = useState<WorkBuddyStatus | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const signingIn = useRef(false);

  useEffect(() => {
    let active = true;
    window.daemonAPI.workBuddyDesktop("status").catch(() => failed).then((value) => {
      if (active) setStatus(value);
    });
    return () => {
      active = false;
      if (signingIn.current) void window.daemonAPI.workBuddyDesktop("cancel").catch(() => {});
    };
  }, []);

  async function change(action: Exclude<Action, "cancel">) {
    setBusy(action);
    signingIn.current = action === "cli-login";
    try {
      const result = await window.daemonAPI.workBuddyDesktop(action);
      setStatus(result);
      if (action === "status" || result.state === "cli_detected" || result.state === "ready" || action === "disconnect") {
        void client.resetQueries({
          queryKey: runtimeModelsKeys.all(),
          predicate: (query) => query.meta?.runtimeProvider === "workbuddy",
        });
      }
    } catch {
      setStatus(failed);
    } finally {
      signingIn.current = false;
      setBusy(null);
    }
  }

  const desktop = status?.enabled;
  const cli = !desktop && status?.state !== "error";
  const activeBadge = <Badge variant="secondary">{t(($) => $.desktop.daemon.workbuddy.active)}</Badge>;
  const canRenew = status?.state === "cli_detected" || status?.state === "cli_unsaved";
  const canLogin = status && !desktop && [
    "cli_login", "cli_failed", "cli_timeout", "cli_unsaved", "cli_cancelled", "cli_detected",
  ].includes(status.state);

  return (
    <>
      <DialogHeader>
        <DialogTitle>WorkBuddy</DialogTitle>
        <DialogDescription aria-live="polite">
          {busy === "cli-login" ? t(($) => $.desktop.daemon.workbuddy.waiting)
            : !status || busy ? t(($) => $.desktop.daemon.cli_checking)
            : t(($) => $.desktop.daemon.workbuddy[status.state])}
          {!busy && status?.modelCount != null && status.modelCount > 0 && (
            <> · {t(($) => $.desktop.daemon.workbuddy.model_count, { count: status.modelCount })}</>
          )}
        </DialogDescription>
      </DialogHeader>
      {status && (
        <div className="grid gap-3">
          <section className={`space-y-2 rounded-lg border p-4 ${cli ? "border-primary bg-muted/40" : ""}`}>
            <h3 className="flex items-center gap-2 text-sm font-medium">
              {t(($) => $.desktop.daemon.workbuddy.cli_label)}
              {cli && activeBadge}
            </h3>
            <p className="text-sm text-muted-foreground">{t(($) => $.desktop.daemon.workbuddy.cli_notice)}</p>
            {desktop && (
              <Button variant="outline" size="sm" disabled={!!busy} onClick={() => void change("disconnect")}>
                {t(($) => $.desktop.daemon.workbuddy.disconnect)}
              </Button>
            )}
            {canLogin && busy !== "cli-login" && (
              <Button variant={canRenew ? "outline" : "default"} size="sm"
                disabled={!!busy} onClick={() => void change("cli-login")}>
                {canRenew ? t(($) => $.desktop.daemon.workbuddy.renew)
                  : t(($) => $.desktop.daemon.workbuddy.authorize)}
              </Button>
            )}
          </section>
          <section className={`space-y-2 rounded-lg border p-4 ${desktop ? "border-primary bg-muted/40" : ""}`}>
            <h3 className="flex items-center gap-2 text-sm font-medium">
              {t(($) => $.desktop.daemon.workbuddy.desktop_label)}
              {desktop && activeBadge}
            </h3>
            <p className="text-sm text-muted-foreground">{t(($) => $.desktop.daemon.workbuddy.notice)}</p>
            {status.state !== "ready" && status.state !== "account" && status.state !== "error" && (
              <Button variant="outline" size="sm" disabled={!!busy} onClick={() => void change("connect")}>
                {t(($) => $.desktop.daemon.workbuddy.connect)}
              </Button>
            )}
          </section>
        </div>
      )}
      <DialogFooter aria-busy={!!busy}>
        {busy === "cli-login" ? (
          <Button variant="outline" size="sm" onClick={() => void window.daemonAPI.workBuddyDesktop("cancel").catch(() => {})}>
            {t(($) => $.desktop.daemon.workbuddy.cancel)}
          </Button>
        ) : (
          <Button variant="outline" size="sm" disabled={!!busy || !status} onClick={() => void change("status")}>
            {t(($) => $.desktop.daemon.dsh_check)}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

export function WorkBuddyAction() {
  if (window.desktopAPI?.appInfo?.os !== "macos") return null;
  return (
    <Dialog>
      <DialogTrigger render={<Button type="button" variant="outline" size="sm" />}>
        WorkBuddy
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <ConnectionDialog />
      </DialogContent>
    </Dialog>
  );
}
