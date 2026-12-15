import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { runtimeModelsKeys } from "@multica/core/runtimes";
import { Button } from "@multica/ui/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader,
  DialogTitle, DialogTrigger,
} from "@multica/ui/components/ui/dialog";
import { useT } from "@multica/views/i18n";
import type { WorkBuddyStatus } from "../../../shared/workbuddy";

const failed: WorkBuddyStatus = { state: "error", enabled: false };

function ConnectionDialog() {
  const { t } = useT("settings");
  const client = useQueryClient();
  const [status, setStatus] = useState<WorkBuddyStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    window.daemonAPI.workBuddyDesktop("status").catch(() => failed).then((value) => {
      if (active) setStatus(value);
    });
    return () => { active = false; };
  }, []);

  async function change(action: "connect" | "disconnect" | "status") {
    setBusy(true);
    try {
      const result = await window.daemonAPI.workBuddyDesktop(action);
      setStatus(result);
      if (action !== "status" || result.state !== status?.state) {
        void client.resetQueries({
          queryKey: runtimeModelsKeys.all(),
          predicate: (query) => query.meta?.runtimeProvider === "workbuddy",
        });
      }
    } catch {
      setStatus(failed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>WorkBuddy</DialogTitle>
        <DialogDescription aria-live="polite">
          {status && !busy
            ? t(($) => $.desktop.daemon.workbuddy[status.state])
            : t(($) => $.desktop.daemon.cli_checking)}
        </DialogDescription>
      </DialogHeader>
      <p className="text-sm text-muted-foreground">{t(($) => $.desktop.daemon.workbuddy.notice)}</p>
      <DialogFooter aria-busy={busy}>
        {status?.enabled && (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void change("disconnect")}>
            {t(($) => $.desktop.daemon.workbuddy.disconnect)}
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={busy || !status} onClick={() => void change("status")}>
          {t(($) => $.desktop.daemon.dsh_check)}
        </Button>
        {status && status.state !== "ready" && status.state !== "account" && (
          <Button size="sm" disabled={busy} onClick={() => void change("connect")}>
            {t(($) => $.desktop.daemon.workbuddy.connect)}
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
      <DialogContent>
        <ConnectionDialog />
      </DialogContent>
    </Dialog>
  );
}
