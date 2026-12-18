import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { runtimeModelsKeys } from "@multica/core/runtimes";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { LocalRuntimeAccess, useLocalDaemonStatus } from "@multica/views/platform";
import { useT } from "@multica/views/i18n";
import type { WorkBuddyAction as Action, WorkBuddyStatus } from "../../../shared/workbuddy";

const failed: WorkBuddyStatus = { state: "error", enabled: false };

const OpenSettings = createContext<(() => void) | null>(null);
type Change = Exclude<Action, "cancel">;

function needsLogin(status?: WorkBuddyStatus) {
  return !!status && !status.enabled && (
    status.state === "cli_login" || status.state === "cli_unsaved" ||
    status.state === "cli_failed" || status.state === "cli_browser_failed" ||
    status.state === "cli_timeout" || status.state === "cli_cancelled"
  );
}

export function WorkBuddyProvider({ children }: { children: ReactNode }) {
  const os = window.desktopAPI?.appInfo?.os;
  if (os !== "macos" && os !== "windows") return children;
  return <LocalWorkBuddyProvider>{children}</LocalWorkBuddyProvider>;
}

function LocalWorkBuddyProvider({ children }: { children: ReactNode }) {
  const { t } = useT("settings");
  const client = useQueryClient();
  const { running, daemonId } = useLocalDaemonStatus();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<Change | null>(null);
  const active = useRef<{ action: Change } | null>(null);
  const key = ["local-workbuddy", running ? daemonId : null] as const;
  const checkOnSelect = useCallback(() => {
    if (!daemonId || active.current) return;
    // Share a recent startup check or an in-flight probe with the runtime list.
    void client.refetchQueries(
      { queryKey: ["local-workbuddy", daemonId], stale: true },
      { cancelRefetch: false },
    );
  }, [client, daemonId]);
  function refreshModels() {
    void client.resetQueries({
      queryKey: runtimeModelsKeys.all(),
      predicate: (query) => query.meta?.runtimeProvider === "workbuddy",
    });
  }
  const { data: status } = useQuery({
    queryKey: key,
    enabled: !busy && (open || !!(running && daemonId)),
    queryFn: async ({ signal }) => {
      const previous = client.getQueryData<WorkBuddyStatus>(key);
      const result = await window.daemonAPI.workBuddyDesktop("status").catch(() => failed);
      if (!signal.aborted && previous && (previous.state !== result.state || previous.cliPath !== result.cliPath)) refreshModels();
      return result;
    },
    staleTime: 30_000,
    refetchOnWindowFocus: (query) => {
      const current = query.state.data;
      return needsLogin(current) ? "always" : true;
    },
    gcTime: 0,
    retry: false,
  });

  useEffect(() => () => {
    if (!active.current) return;
    if (active.current?.action === "cli-login") {
      void window.daemonAPI.workBuddyDesktop("cancel").catch(() => {});
    }
    active.current = null;
    setBusy(null);
  }, [daemonId, running]);

  async function change(action: Change) {
    if (active.current) return;
    const operation = { action };
    active.current = operation;
    setBusy(action);
    void client.cancelQueries({ queryKey: key });
    const result = await window.daemonAPI.workBuddyDesktop(action).catch(() => failed);
    // A previous daemon may finish after the new one has already started.
    if (active.current !== operation) return;
    active.current = null;
    setBusy(null);
    client.setQueryData(key, result);
    if (action === "status" || action === "disconnect" || result.state === "ready" ||
        result.state === "cli_detected" || result.state === "cli_models_missing") {
      refreshModels();
    }
  }

  const ready = !busy && (status?.state === "cli_detected" || status?.state === "ready");
  const login = needsLogin(status);
  const label = !status || busy ? t(($) => $.desktop.daemon.cli_checking)
    : status.state === "cli_unsaved" ? t(($) => $.desktop.daemon.workbuddy.credential_unavailable)
    : status.state === "cli_models_missing" ? t(($) => $.desktop.daemon.workbuddy.cli_models_missing)
    : login ? t(($) => $.desktop.daemon.workbuddy.pending)
    : status.state === "cli_missing" ? t(($) => $.desktop.daemon.workbuddy.not_installed)
    : status.state === "cli_error" || status.state === "error"
      ? t(($) => $.desktop.daemon.workbuddy.check_failed)
    : t(($) => $.desktop.daemon.workbuddy.unavailable);
  const issue = !ready ? {
    label,
    control: (
      <div className="flex min-w-0 items-center gap-1 text-caption text-warning">
        <span className="truncate" role="status">{label}</span>
        {status && !busy && (
          <Button type="button" size="sm" variant="link"
            className="h-6 shrink-0 px-1 text-caption"
            onClick={(event) => {
              event.stopPropagation();
              setOpen(true);
              if (login) void change("cli-login");
            }}>
            {status.state === "cli_unsaved" ? t(($) => $.desktop.daemon.workbuddy.renew)
              : login ? t(($) => $.desktop.daemon.workbuddy.sign_in)
              : t(($) => $.desktop.daemon.workbuddy.inspect)}
          </Button>
        )}
      </div>
    ),
  } : null;

  const access = running && daemonId ? {
    provider: "workbuddy",
    daemonId,
    issue,
    checkOnSelect,
    creationIssue: issue ? {
      label: busy === "cli-login" ? t(($) => $.desktop.daemon.workbuddy.authorizing)
        : login ? t(($) => $.desktop.daemon.workbuddy.model_pending) : label,
      control: (
        <CreationAccess status={status} busy={busy} settingsOpen={open} change={change} />
      ),
    } : undefined,
  } : null;

  return (
    <OpenSettings.Provider value={() => setOpen(true)}>
      <LocalRuntimeAccess.Provider value={access}>{children}</LocalRuntimeAccess.Provider>
      <Dialog open={open} onOpenChange={(next) => {
        if (!next && active.current?.action === "cli-login") {
          void window.daemonAPI.workBuddyDesktop("cancel").catch(() => {});
        }
        setOpen(next);
      }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <ConnectionDialog status={status} busy={busy} change={change} />
        </DialogContent>
      </Dialog>
    </OpenSettings.Provider>
  );
}

interface ConnectionProps {
  status?: WorkBuddyStatus;
  busy: Change | null;
  change: (action: Change) => Promise<void>;
}

function CLIPath({ path }: { path?: string }) {
  if (!path) return null;
  return <code dir="ltr" className="block min-w-0 break-all text-caption text-muted-foreground">{path}</code>;
}

function CreationAccess({ status, busy, change, settingsOpen }: ConnectionProps & { settingsOpen: boolean }) {
  const { t } = useT("settings");
  // Dismissal belongs to this selection. Focus checks and login retries
  // update this component in place. Switching runtime unmounts it.
  const [dismissed, setDismissed] = useState(false);
  const showSettings = useContext(OpenSettings);
  if (!status || (busy && busy !== "cli-login")) return null;
  if (!needsLogin(status)) {
    return (
      <div className="flex min-w-0 items-start gap-2 text-caption">
        <span className="text-warning" role="status">
          {status.enabled ? t(($) => $.desktop.daemon.workbuddy.unavailable)
            : t(($) => $.desktop.daemon.workbuddy[status.state])}
        </span>
        <Button type="button" variant="link" size="sm" className="h-6 shrink-0 px-1 text-caption"
          onClick={() => status.enabled ? showSettings?.() : void change("status")}>
          {status.enabled ? t(($) => $.desktop.daemon.workbuddy.inspect) : t(($) => $.desktop.daemon.dsh_check)}
        </Button>
      </div>
    );
  }

  const waiting = busy === "cli-login";
  const message = waiting ? t(($) => $.desktop.daemon.workbuddy.waiting)
    : status.state === "cli_login" ? t(($) => $.desktop.daemon.workbuddy.create_notice)
    : t(($) => $.desktop.daemon.workbuddy[status.state]);
  const authorize = () => void change("cli-login");
  const cancel = () => void window.daemonAPI.workBuddyDesktop("cancel").catch(() => {});
  return (
    <>
      {dismissed && (
        <div className="flex min-w-0 items-center justify-end gap-2 text-caption" aria-live="polite">
          {!waiting && status.state !== "cli_login" && <span className="text-warning">{message}</span>}
          <Button type="button" size="sm" variant="link" className="h-6 shrink-0 px-1 text-caption"
            onClick={waiting ? cancel : authorize}>
            {waiting ? t(($) => $.desktop.daemon.workbuddy.cancel)
              : status.state === "cli_unsaved" ? t(($) => $.desktop.daemon.workbuddy.renew)
              : t(($) => $.desktop.daemon.workbuddy.sign_in)}
          </Button>
        </div>
      )}
      <Dialog open={!dismissed && !settingsOpen} onOpenChange={(next) => {
        if (!next) setDismissed(true);
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t(($) => $.desktop.daemon.workbuddy.create_title)}</DialogTitle>
            <DialogDescription aria-live="polite">{message}</DialogDescription>
            <CLIPath path={status.cliPath} />
          </DialogHeader>
          <DialogFooter aria-busy={waiting}>
            {waiting ? (
              <Button type="button" variant="outline" onClick={cancel}>
                {t(($) => $.desktop.daemon.workbuddy.cancel)}
              </Button>
            ) : (
              <>
                <DialogClose render={<Button type="button" variant="outline" />}>
                  {t(($) => $.desktop.daemon.workbuddy.later)}
                </DialogClose>
                <Button type="button" onClick={authorize}>
                  {t(($) => $.desktop.daemon.workbuddy.authorize_now)}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ConnectionDialog({ status, busy, change }: ConnectionProps) {
  const { t: tRuntimes } = useT("runtimes");
  const { t } = useT("settings");
  const supportsDesktop = window.desktopAPI.appInfo.os === "macos";
  const desktop = supportsDesktop && status?.enabled;
  const cli = !desktop && status?.state !== "error";
  const renew = status?.state === "cli_detected" || status?.state === "cli_unsaved";
  const activeBadge = <Badge variant="secondary">{t(($) => $.desktop.daemon.workbuddy.active)}</Badge>;

  return (
    <>
      <DialogHeader>
        <DialogTitle>{tRuntimes(($) => $.providers.workbuddy)}</DialogTitle>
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
            <CLIPath path={status.cliPath} />
            {desktop && (
              <Button variant="outline" size="sm" disabled={!!busy} onClick={() => void change("disconnect")}>
                {t(($) => $.desktop.daemon.workbuddy.disconnect)}
              </Button>
            )}
            {(needsLogin(status) || status.state === "cli_detected") && busy !== "cli-login" && (
              <Button size="sm" variant={status.state === "cli_detected" ? "outline" : "default"}
                disabled={!!busy} onClick={() => void change("cli-login")}>
                {renew ? t(($) => $.desktop.daemon.workbuddy.renew)
                  : t(($) => $.desktop.daemon.workbuddy.authorize)}
              </Button>
            )}
          </section>
          {supportsDesktop && (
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
          )}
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
  const { t } = useT("runtimes");
  const show = useContext(OpenSettings);
  if (!show) return null;
  return (
    <Button type="button" variant="outline" size="sm" onClick={show}>
      {t(($) => $.providers.workbuddy)}
    </Button>
  );
}
