"use client";

import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import type { RuntimeDevice } from "@multica/core/types";

export interface RuntimeAccessIssue {
  label: string;
  control: ReactNode;
}

export interface LocalRuntimePlaceholder {
  provider: string;
  issue: RuntimeAccessIssue;
}

export interface LocalAccess {
  daemonId: string;
  provider: string;
  issue: RuntimeAccessIssue | null;
  creationIssue?: RuntimeAccessIssue;
  checkOnSelect?: () => void;
  /** Show this provider in the local machine's list even when no runtime is registered. */
  placeholder?: boolean;
  /** Local selection only. It never represents a server runtime. */
  setup?: { key: string; name: string; registering: RuntimeAccessIssue; onSelect?: () => void };
  manage?: ReactNode;
}

// The desktop shell owns account checks. Never attach a local sign-in action
// to another machine or to a custom profile with its own command and login.
export const LocalRuntimeAccess = createContext<LocalAccess | null>(null);

const LocalRuntimeAccessStack = createContext<LocalAccess[] | null>(null);

export function useLocalRuntimeAccesses(): LocalAccess[] {
  const stack = useContext(LocalRuntimeAccessStack);
  const single = useContext(LocalRuntimeAccess);
  return stack ?? (single ? [single] : []);
}

// Several local providers (for example WorkBuddy and CodeBuddy) can be mounted
// around the same tree. Each nested provider contributes its own access without
// shadowing the outer provider's runtime.
export function LocalRuntimeAccessStackProvider({
  value,
  children,
}: {
  value: LocalAccess | null;
  children: ReactNode;
}) {
  const current = useLocalRuntimeAccesses();
  const accesses = useMemo(() => {
    if (!value) return current;
    return [
      ...current.filter((access) => access.daemonId !== value.daemonId || access.provider !== value.provider),
      value,
    ];
  }, [current, value]);
  return <LocalRuntimeAccessStack.Provider value={accesses}>{children}</LocalRuntimeAccessStack.Provider>;
}

export function useLocalCodeBuddy(runtime?: RuntimeDevice | null) {
  return matchingAccess(useLocalRuntimeAccesses(), runtime)?.provider === "codebuddy";
}

export function useLocalRuntimeManagement(runtime: RuntimeDevice) {
  return matchingAccess(useLocalRuntimeAccesses(), runtime)?.manage;
}

export function useLocalRuntimeIssue(runtime?: RuntimeDevice | null) {
  return localRuntimeIssue(useLocalRuntimeAccesses(), runtime);
}

// Only the selected runtime in a creation form may prompt. Rendering rows
// in the picker or inspecting another agent must never open a dialog.
export function useCreationRuntimeIssue(runtime?: RuntimeDevice | null, selection?: string) {
  const accesses = useLocalRuntimeAccesses();
  const pending = !runtime && selection ? accesses.find(a => a.setup?.key === selection) : null;
  const access = pending ?? matchingAccess(accesses, runtime);
  const check = access?.checkOnSelect;
  useEffect(() => { check?.(); }, [check, runtime?.id]);
  return access?.creationIssue ?? access?.issue ?? pending?.setup?.registering ?? null;
}

export function localRuntimeIssue(accesses: LocalAccess[], runtime?: RuntimeDevice | null) {
  return matchingAccess(accesses, runtime)?.issue ?? null;
}

export function localRuntimePlaceholdersForMachine(
  accesses: LocalAccess[],
  daemonId: string | null | undefined,
  runtimes: { provider: string }[],
): LocalRuntimePlaceholder[] {
  if (!daemonId) return [];
  const existingProviders = new Set(runtimes.map((runtime) => runtime.provider));
  return accesses.flatMap((access) =>
    access.placeholder && access.issue && access.daemonId === daemonId &&
      !existingProviders.has(access.provider)
      ? [{ provider: access.provider, issue: access.issue }]
      : [],
  );
}

function matchingAccess(accesses: LocalAccess[], runtime?: RuntimeDevice | null) {
  if (!runtime?.daemon_id) return null;
  return accesses.find((access) =>
    runtime.daemon_id === access.daemonId &&
    runtime.provider === access.provider && runtime.runtime_mode === "local" &&
    !runtime.profile_id && runtime.status === "online") ?? null;
}
