"use client";

import { createContext, useContext, useEffect, type ReactNode } from "react";
import type { RuntimeDevice } from "@multica/core/types";

export interface RuntimeAccessIssue {
  label: string;
  control: ReactNode;
}

interface LocalAccess {
  daemonId: string;
  provider: string;
  issue: RuntimeAccessIssue | null;
  creationIssue?: RuntimeAccessIssue;
  checkOnSelect?: () => void;
}

// The desktop shell owns account checks. Never attach a local sign-in action
// to another machine or to a custom profile with its own command and login.
export const LocalRuntimeAccess = createContext<LocalAccess | null>(null);

export function useLocalRuntimeIssue(runtime?: RuntimeDevice | null) {
  return localRuntimeIssue(useContext(LocalRuntimeAccess), runtime);
}

// Only the selected runtime in a creation form may prompt. Rendering rows
// in the picker or inspecting another agent must never open a dialog.
export function useCreationRuntimeIssue(runtime?: RuntimeDevice | null) {
  const access = matchingAccess(useContext(LocalRuntimeAccess), runtime);
  const check = access?.checkOnSelect;
  useEffect(() => { check?.(); }, [check, runtime?.id]);
  return access?.creationIssue ?? access?.issue ?? null;
}

export function localRuntimeIssue(access: LocalAccess | null, runtime?: RuntimeDevice | null) {
  return matchingAccess(access, runtime)?.issue ?? null;
}

function matchingAccess(access: LocalAccess | null, runtime?: RuntimeDevice | null) {
  return access && runtime?.daemon_id && runtime.daemon_id === access.daemonId &&
    runtime.provider === access.provider && runtime.runtime_mode === "local" &&
    !runtime.profile_id && runtime.status === "online"
    ? access
    : null;
}
