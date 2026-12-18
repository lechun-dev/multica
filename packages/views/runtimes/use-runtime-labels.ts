"use client";

import { useMemo } from "react";
import { useT } from "../i18n";

// Keep localized display text out of runtime identities and query caches.
export function useRuntimeLabels() {
  const { t } = useT("runtimes");
  const workbuddy = t(($) => $.providers.workbuddy);
  return useMemo(() => ({ workbuddy }), [workbuddy]);
}
