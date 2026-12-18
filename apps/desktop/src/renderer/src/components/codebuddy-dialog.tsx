import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { providerDisplayName, runtimeModelsKeys } from "@multica/core/runtimes";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { copyText } from "@multica/ui/lib/clipboard";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { LocalRuntimeAccessStackProvider, useLocalDaemonStatus } from "@multica/views/platform";
import { useT } from "@multica/views/i18n";
import type { CodeBuddyAction as Action, CodeBuddyInstallMode, CodeBuddyInstallResult, CodeBuddyProgress, CodeBuddyStatus } from "../../../shared/codebuddy";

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
  const [progress, setProgress] = useState<CodeBuddyProgress>();
  const [failure, setFailure] = useState<Extract<CodeBuddyInstallResult, { ok: false }>>();
  const [registration, setRegistration] = useState(0);
  useEffect(() => {
    if (!registration || !running || !daemonId) return;
    const refresh = () => void client.invalidateQueries({
      predicate: q => q.queryKey[0] === "runtimes" && q.queryKey[2] === "list",
    }, { cancelRefetch: false });
    refresh();
    const timers = [1500, 4000, 9000, 18000].map(delay => setTimeout(refresh, delay));
    return () => timers.forEach(clearTimeout);
  }, [client, daemonId, running, registration]);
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
      predicate: (query) => query.meta?.runtimeProvider === "codebuddy" && query.meta.liveCodeBuddy === true,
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
    setFailure(undefined);
    setProgress(undefined);
    setRegistration(0);
    if (!active.current) return;
    if (active.current.action !== "status") {
      void window.daemonAPI.codeBuddyCli("cancel").catch(() => {});
    }
    active.current = null;
    setBusy(null);
  }, [daemonId, running]);

  async function change(action: Change) {
    if (active.current) return;
    setFailure(undefined);
    const operation = { action };
    active.current = operation;
    setBusy(action);
    void client.cancelQueries({ queryKey: key });
    const result = await (action === "status"
      ? window.daemonAPI.codeBuddyCli("status", true)
      : window.daemonAPI.codeBuddyCli(action)).catch(() => failed);
    // A previous daemon may finish after the new one has already started.
    if (active.current !== operation) return;
    active.current = null;
    setBusy(null);
    client.setQueryData(key, result);
    if (result.state === "cli_detected") setRegistration(n => n + 1);
    if (action === "status" || result.state === "cli_detected") {
      refreshModels();
    }
  }

  async function install(mode: CodeBuddyInstallMode = "native") {
    if (busy || active.current) return;
    const operation = { action: "install" as const };
    active.current = operation;
    setBusy("install");
    setFailure(undefined);
    setProgress({ stage: mode === "native" ? "downloading" : "installing" });
    void client.cancelQueries({ queryKey: key });
    const unsubscribe = window.daemonAPI.onCodeBuddyProgress?.(update => {
      if (active.current === operation) setProgress(update);
    });
    const result = await window.daemonAPI.installCodeBuddy(mode)
      .catch((): CodeBuddyInstallResult => ({ ok: false, reason: "install_failed" }))
      .finally(() => unsubscribe?.());
    if (active.current !== operation) return;
    if (!result.ok) {
      active.current = null;
      setBusy(null);
      if (result.reason !== "cancelled") setFailure(result);
      return;
    }
    setProgress(undefined);
    setRegistration(n => n + 1);
    const next = result.status ?? await window.daemonAPI.codeBuddyCli("status").catch(() => failed);
    if (active.current !== operation) return;
    active.current = null;
    setBusy(null);
    client.setQueryData(key, next);
    refreshModels();
    if (next.state === "cli_missing") setFailure({ ok: false, reason: "not_found", diagnostics: result.diagnostics });
    if (needsLogin(next)) await change("cli-login");
  }

  const diagnostics = failure?.diagnostics;
  const feedback = busy === "install" && progress ? (
    <span role="status" className="block space-y-2">
      {t(($) => $.desktop.daemon.codebuddy[progress.stage])}
      {progress.stage === "downloading" && progress.bytes != null && (
        <>
          {" "}{(progress.bytes / 1048576).toFixed(1)} MB
          {progress.total && <> / {(progress.total / 1048576).toFixed(1)} MB</>}
          <progress className="block w-full" value={progress.total ? progress.bytes : undefined} max={progress.total} />
        </>
      )}
    </span>
  ) : failure ? (
    <span role="alert">
      {t(($) => $.desktop.daemon.codebuddy[failure.reason])}
      {diagnostics && (
        <Button type="button" variant="link" size="sm" onClick={async () => {
          if (await copyText(diagnostics)) toast.success(t(($) => $.vcs.copied));
          else toast.error(t(($) => $.desktop.daemon.copy_failed));
        }}>
          {t(($) => $.desktop.daemon.codebuddy.copy_diagnostics)}
        </Button>
      )}
    </span>
  ) : null;
  const fallback = failure?.npmAvailable && !busy ? (
    <Button type="button" variant="outline" onClick={() => void install("npm")}>
      {t(($) => $.desktop.daemon.codebuddy.npm_fallback)}
    </Button>
  ) : null;
  function cancel() {
    if (!active.current || active.current.action === "status") return;
    if (active.current.action === "install") {
      // A late status response must not open sign-in after cancellation.
      active.current = null;
      setBusy(null);
      setProgress(undefined);
    }
    void window.daemonAPI.codeBuddyCli("cancel").catch(() => {});
  }
  const connection = { status, busy, change, install, feedback, fallback, cancel };

  const ready = !busy && status?.state === "cli_detected";
  const login = needsLogin(status);
  const label = busy === "install" ? t(($) => $.desktop.daemon.codebuddy.installing)
    : busy === "cli-login" ? t(($) => $.desktop.daemon.codebuddy.authorizing)
    : !status || busy ? t(($) => $.desktop.daemon.cli_checking)
    : status.state === "cli_unsaved" ? t(($) => $.desktop.daemon.codebuddy.credential_unavailable)
    : status.state === "cli_models_failed" || status.state === "cli_path_invalid" ? t(($) => $.desktop.daemon.codebuddy[status.state])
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
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
      >
        <span className="truncate" role="status">{label}</span>
        {busy !== "install" && (
          <span className="shrink-0">· {t(($) => $.desktop.daemon.codebuddy.install_authorize)}</span>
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
    manage: <Button size="sm" variant="link" onClick={() => setOpen(true)}>
      {t(($) => $.desktop.daemon.codebuddy.inspect)}
    </Button>,
    setup: {
      key: `setup:codebuddy:${daemonId}`,
      name: providerDisplayName("codebuddy"),
      onSelect: ready ? () => void change("status") : undefined,
      registering: {
        label: t(($) => $.desktop.daemon.codebuddy.registering),
        control: <Button type="button" size="sm" variant="link" onClick={() => void change("status")}>
          {t(($) => $.desktop.daemon.dsh_check)}
        </Button>,
      },
    },
    creationIssue: issue ? {
      label: busy === "cli-login" ? t(($) => $.desktop.daemon.codebuddy.authorizing)
        : login ? t(($) => $.desktop.daemon.codebuddy.model_pending) : label,
      control: (
        <CreationAccess {...connection} settingsOpen={open} />
      ),
    } : undefined,
  } : null;

  return (
    <OpenSettings.Provider value={() => setOpen(true)}>
      <LocalRuntimeAccessStackProvider value={access}>{children}</LocalRuntimeAccessStackProvider>
      <Dialog open={open} onOpenChange={(next) => {
        if (!next) cancel();
        setOpen(next);
      }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <ConnectionDialog {...connection} />
        </DialogContent>
      </Dialog>
    </OpenSettings.Provider>
  );
}

interface ConnectionProps {
  status?: CodeBuddyStatus;
  busy: Busy | null;
  change: (action: Change) => Promise<void>;
  install: (mode?: CodeBuddyInstallMode) => Promise<void>;
  cancel: () => void;
  feedback: ReactNode;
  fallback: ReactNode;
}

function CreationAccess({ status, busy, change, settingsOpen, install, feedback, fallback, cancel }: ConnectionProps & { settingsOpen: boolean }) {
  const { t } = useT("settings");
  // Dismissal belongs to this selection. Focus checks and login retries
  // update this component in place. Switching runtime unmounts it.
  const [dismissed, setDismissed] = useState(false);
  const showSettings = useContext(OpenSettings);
  if (!status || busy === "status") return null;
  const missing = status.state === "cli_missing";
  if (!missing && !needsLogin(status)) {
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

  const waiting = busy === "cli-login" || busy === "install";
  const message = feedback ?? (missing ? t(($) => $.desktop.daemon.codebuddy.cli_missing) : waiting ? t(($) => $.desktop.daemon.codebuddy.waiting)
    : status.state === "cli_login" ? t(($) => $.desktop.daemon.codebuddy.create_notice)
    : t(($) => $.desktop.daemon.codebuddy[status.state]));
  const authorize = () => missing ? void install() : void change("cli-login");
  return (
    <>
      {dismissed && (
        <div className="flex min-w-0 items-center justify-end gap-2 text-caption" aria-live="polite">
          {(!missing && !waiting && status.state !== "cli_login" || feedback) && <span className="text-warning">{message}</span>}
          {fallback}
          <Button type="button" size="sm" variant="link" className="h-6 shrink-0 px-1 text-caption"
            onClick={waiting ? cancel : missing ? () => setDismissed(false) : authorize}>
            {busy === "install" ? t(($) => $.desktop.daemon.codebuddy.stop_install)
              : waiting ? t(($) => $.desktop.daemon.codebuddy.cancel)
              : missing ? t(($) => $.desktop.daemon.codebuddy.install_authorize)
              : status.state === "cli_unsaved" ? t(($) => $.desktop.daemon.codebuddy.renew)
              : t(($) => $.desktop.daemon.codebuddy.sign_in)}
          </Button>
        </div>
      )}
      <Dialog open={!dismissed && !settingsOpen} onOpenChange={(next) => {
        if (!next) {
          if (waiting) cancel();
          setDismissed(true);
        }
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{missing ? t(($) => $.desktop.daemon.codebuddy.install_title) : t(($) => $.desktop.daemon.codebuddy.create_title)}</DialogTitle>
            <DialogDescription aria-live="polite">{message}</DialogDescription>
          </DialogHeader>
          <DialogFooter aria-busy={waiting}>
            {waiting ? (
              <Button type="button" variant="outline" onClick={cancel}>
                {busy === "install" ? t(($) => $.desktop.daemon.codebuddy.stop_install) : t(($) => $.desktop.daemon.codebuddy.cancel)}
              </Button>
            ) : (
              <>
                {fallback}
                <DialogClose render={<Button type="button" variant="outline" />}>
                  {t(($) => $.desktop.daemon.codebuddy.later)}
                </DialogClose>
                <Button type="button" onClick={authorize}>
                  {missing ? t(($) => $.desktop.daemon.codebuddy.install_authorize) : t(($) => $.desktop.daemon.codebuddy.authorize_now)}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ConnectionDialog({ status, busy, change, install, feedback, fallback, cancel }: ConnectionProps) {
  const { t } = useT("settings");
  const renew = status?.state === "cli_detected" || status?.state === "cli_unsaved";

  return (
    <>
      <DialogHeader>
        <DialogTitle>{providerDisplayName("codebuddy")}</DialogTitle>
        <DialogDescription aria-live="polite">
          {feedback ?? (busy === "install" ? t(($) => $.desktop.daemon.codebuddy.installing)
            : busy === "cli-login" ? t(($) => $.desktop.daemon.codebuddy.waiting)
            : !status || busy ? t(($) => $.desktop.daemon.cli_checking)
            : t(($) => $.desktop.daemon.codebuddy[status.state]))}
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
            {!busy && (status.state === "cli_missing" || status.nativeInstall) && (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant={status.state === "cli_missing" ? "default" : "outline"}
                  onClick={() => void install()}>
                  {status.state === "cli_missing" ? t(($) => $.desktop.daemon.codebuddy.install_authorize)
                    : t(($) => $.desktop.daemon.codebuddy.repair)}
                </Button>
                {fallback}
              </div>
            )}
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
        {busy === "cli-login" || busy === "install" ? (
          <Button variant="outline" size="sm" onClick={cancel}>
            {busy === "install" ? t(($) => $.desktop.daemon.codebuddy.stop_install) : t(($) => $.desktop.daemon.codebuddy.cancel)}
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
