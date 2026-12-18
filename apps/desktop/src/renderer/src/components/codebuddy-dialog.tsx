import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { providerDisplayName, runtimeModelsKeys } from "@multica/core/runtimes";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { LocalRuntimeAccessStackProvider, useLocalDaemonStatus } from "@multica/views/platform";
import { useT } from "@multica/views/i18n";
import type { CodeBuddyAction as Action, CodeBuddyInstallResult, CodeBuddyStatus } from "../../../shared/codebuddy";

const failed: CodeBuddyStatus = { state: "error" };

const OpenSettings = createContext<(() => void) | null>(null);
type Change = Exclude<Action, "cancel">;
type Busy = Change | "install";

function needsLogin(status?: CodeBuddyStatus) {
  return !!status && (
    status.state === "cli_login" || status.state === "cli_unsaved" ||
    status.state === "cli_failed" || status.state === "cli_timeout" || status.state === "cli_cancelled"
  );
}

export function CodeBuddyProvider({ children }: { children: ReactNode }) {
  return <LocalCodeBuddyProvider>{children}</LocalCodeBuddyProvider>;
}

function LocalCodeBuddyProvider({ children }: { children: ReactNode }) {
  const { t } = useT("settings");
  const client = useQueryClient();
  const { running, daemonId } = useLocalDaemonStatus();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<Busy | null>(null);
  const active = useRef<{ action: Busy } | null>(null);
  const key = ["local-codebuddy", running ? daemonId : null] as const;
  const checkOnSelect = useCallback(() => {
    if (!daemonId || active.current) return;
    // Share a recent startup check or an in-flight probe with the runtime list.
    void client.refetchQueries(
      { queryKey: ["local-codebuddy", daemonId], stale: true },
      { cancelRefetch: false },
    );
  }, [client, daemonId]);
  function refreshModels() {
    void client.resetQueries({
      queryKey: runtimeModelsKeys.all(),
      predicate: (query) => query.meta?.runtimeProvider === "codebuddy",
    });
  }
  const { data: status } = useQuery({
    queryKey: key,
    enabled: !busy && (open || !!(running && daemonId)),
    queryFn: async ({ signal }) => {
      const previous = client.getQueryData<CodeBuddyStatus>(key);
      const result = await window.daemonAPI.codeBuddyCli("status").catch(() => failed);
      if (!signal.aborted && previous && previous.state !== result.state) refreshModels();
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
      void window.daemonAPI.codeBuddyCli("cancel").catch(() => {});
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
    const result = await window.daemonAPI.codeBuddyCli(action).catch(() => failed);
    // A previous daemon may finish after the new one has already started.
    if (active.current !== operation) return;
    active.current = null;
    setBusy(null);
    client.setQueryData(key, result);
    if (action === "status" || result.state === "cli_detected") {
      refreshModels();
    }
  }

  async function install() {
    if (busy || active.current) return;
    const operation = { action: "install" as const };
    active.current = operation;
    setBusy("install");
    void client.cancelQueries({ queryKey: key });
    const result = await window.daemonAPI.installCodeBuddy()
      .catch((): CodeBuddyInstallResult => ({ ok: false, reason: "install_failed" }));
    if (active.current !== operation) return;
    if (!result.ok) {
      active.current = null;
      setBusy(null);
      const reason = result.reason === "npm_missing" ? "install_npm_missing"
        : result.reason === "timeout" ? "install_timeout" : "install_failed";
      toast.error(t(($) => $.desktop.daemon.codebuddy[reason]));
      return;
    }
    const next = await window.daemonAPI.codeBuddyCli("status").catch(() => failed);
    if (active.current !== operation) return;
    active.current = null;
    setBusy(null);
    client.setQueryData(key, next);
    refreshModels();
    if (next.state === "cli_missing") {
      toast.error(t(($) => $.desktop.daemon.codebuddy.install_failed));
    } else {
      toast.success(t(($) => $.desktop.daemon.codebuddy.install_success));
    }
  }

  const ready = !busy && status?.state === "cli_detected";
  const login = needsLogin(status);
  const label = busy === "install" ? t(($) => $.desktop.daemon.codebuddy.installing)
    : busy === "cli-login" ? t(($) => $.desktop.daemon.codebuddy.authorizing)
    : !status || busy ? t(($) => $.desktop.daemon.cli_checking)
    : status.state === "cli_unsaved" ? t(($) => $.desktop.daemon.codebuddy.credential_unavailable)
    : login ? t(($) => $.desktop.daemon.codebuddy.pending)
    : status.state === "cli_missing" ? t(($) => $.desktop.daemon.codebuddy.not_installed)
    : status.state === "cli_error" || status.state === "error"
      ? t(($) => $.desktop.daemon.codebuddy.check_failed)
    : t(($) => $.desktop.daemon.codebuddy.unavailable);
  const issue = !ready ? {
    label,
    control: status?.state === "cli_missing" ? (
      <Button
        type="button"
        size="sm"
        variant="link"
        className="h-auto max-w-full min-w-0 justify-start flex-wrap gap-1 whitespace-normal px-1 py-0 text-left text-caption text-warning"
        disabled={busy === "install"}
        onClick={(event) => {
          event.stopPropagation();
          void install();
        }}
      >
        <span className="truncate" role="status">{label}</span>
        {busy !== "install" && (
          <span className="shrink-0">· {t(($) => $.desktop.daemon.codebuddy.install)} CodeBuddy CLI</span>
        )}
      </Button>
    ) : (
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
            {status.state === "cli_unsaved" ? t(($) => $.desktop.daemon.codebuddy.renew)
              : login ? t(($) => $.desktop.daemon.codebuddy.sign_in)
              : t(($) => $.desktop.daemon.codebuddy.inspect)}
          </Button>
        )}
      </div>
    ),
  } : null;

  const access = running && daemonId ? {
    provider: "codebuddy",
    daemonId,
    issue,
    checkOnSelect,
    placeholder: !!status && !ready,
    creationIssue: issue ? {
      label: busy === "cli-login" ? t(($) => $.desktop.daemon.codebuddy.authorizing)
        : login ? t(($) => $.desktop.daemon.codebuddy.model_pending) : label,
      control: (
        <CreationAccess status={status} busy={busy} settingsOpen={open} change={change} />
      ),
    } : undefined,
  } : null;

  return (
    <OpenSettings.Provider value={() => setOpen(true)}>
      <LocalRuntimeAccessStackProvider value={access}>{children}</LocalRuntimeAccessStackProvider>
      <Dialog open={open} onOpenChange={(next) => {
        if (!next && active.current?.action === "cli-login") {
          void window.daemonAPI.codeBuddyCli("cancel").catch(() => {});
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
  status?: CodeBuddyStatus;
  busy: Busy | null;
  change: (action: Change) => Promise<void>;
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
          {t(($) => $.desktop.daemon.codebuddy[status.state])}
        </span>
        <Button type="button" variant="link" size="sm" className="h-6 shrink-0 px-1 text-caption"
          onClick={() => showSettings?.()}>
          {t(($) => $.desktop.daemon.codebuddy.inspect)}
        </Button>
      </div>
    );
  }

  const waiting = busy === "cli-login";
  const message = waiting ? t(($) => $.desktop.daemon.codebuddy.waiting)
    : status.state === "cli_login" ? t(($) => $.desktop.daemon.codebuddy.create_notice)
    : t(($) => $.desktop.daemon.codebuddy[status.state]);
  const authorize = () => void change("cli-login");
  const cancel = () => void window.daemonAPI.codeBuddyCli("cancel").catch(() => {});
  return (
    <>
      {dismissed && (
        <div className="flex min-w-0 items-center justify-end gap-2 text-caption" aria-live="polite">
          {!waiting && status.state !== "cli_login" && <span className="text-warning">{message}</span>}
          <Button type="button" size="sm" variant="link" className="h-6 shrink-0 px-1 text-caption"
            onClick={waiting ? cancel : authorize}>
            {waiting ? t(($) => $.desktop.daemon.codebuddy.cancel)
              : status.state === "cli_unsaved" ? t(($) => $.desktop.daemon.codebuddy.renew)
              : t(($) => $.desktop.daemon.codebuddy.sign_in)}
          </Button>
        </div>
      )}
      <Dialog open={!dismissed && !settingsOpen} onOpenChange={(next) => {
        if (!next) setDismissed(true);
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t(($) => $.desktop.daemon.codebuddy.create_title)}</DialogTitle>
            <DialogDescription aria-live="polite">{message}</DialogDescription>
          </DialogHeader>
          <DialogFooter aria-busy={waiting}>
            {waiting ? (
              <Button type="button" variant="outline" onClick={cancel}>
                {t(($) => $.desktop.daemon.codebuddy.cancel)}
              </Button>
            ) : (
              <>
                <DialogClose render={<Button type="button" variant="outline" />}>
                  {t(($) => $.desktop.daemon.codebuddy.later)}
                </DialogClose>
                <Button type="button" onClick={authorize}>
                  {t(($) => $.desktop.daemon.codebuddy.authorize_now)}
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
  const { t } = useT("settings");
  const renew = status?.state === "cli_detected" || status?.state === "cli_unsaved";

  return (
    <>
      <DialogHeader>
        <DialogTitle>{providerDisplayName("codebuddy")}</DialogTitle>
        <DialogDescription aria-live="polite">
          {busy === "install" ? t(($) => $.desktop.daemon.codebuddy.installing)
            : busy === "cli-login" ? t(($) => $.desktop.daemon.codebuddy.waiting)
            : !status || busy ? t(($) => $.desktop.daemon.cli_checking)
            : t(($) => $.desktop.daemon.codebuddy[status.state])}
          {!busy && status?.modelCount != null && status.modelCount > 0 && (
            <> · {t(($) => $.desktop.daemon.codebuddy.model_count, { count: status.modelCount })}</>
          )}
        </DialogDescription>
      </DialogHeader>
      {status && (
        <div className="grid gap-3">
          <section className="space-y-2 rounded-lg border border-primary bg-muted/40 p-4">
            <h3 className="flex items-center gap-2 text-sm font-medium">
              {t(($) => $.desktop.daemon.codebuddy.cli_label)}
              {status.state === "cli_detected" && (
                <Badge variant="secondary">{t(($) => $.desktop.daemon.codebuddy.active)}</Badge>
              )}
            </h3>
            <p className="text-sm text-muted-foreground">{t(($) => $.desktop.daemon.codebuddy.cli_notice)}</p>
            {(needsLogin(status) || status.state === "cli_detected") && busy !== "cli-login" && (
              <Button size="sm" variant={status.state === "cli_detected" ? "outline" : "default"}
                disabled={!!busy} onClick={() => void change("cli-login")}>
                {renew ? t(($) => $.desktop.daemon.codebuddy.renew)
                  : t(($) => $.desktop.daemon.codebuddy.authorize)}
              </Button>
            )}
          </section>
        </div>
      )}
      <DialogFooter aria-busy={!!busy}>
        {busy === "cli-login" ? (
          <Button variant="outline" size="sm" onClick={() => void window.daemonAPI.codeBuddyCli("cancel").catch(() => {})}>
            {t(($) => $.desktop.daemon.codebuddy.cancel)}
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
