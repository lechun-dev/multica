"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { workspaceRuntimeModelListOptions } from "../workspace-runtime-models/queries";
import { mergeRuntimeModelCatalog } from "./model-catalog";
import { runtimeModelsOptions } from "./models";

export function useRuntimeModelCatalog(
  workspaceId: string,
  runtimeId: string | null,
  runtimeOnline: boolean,
  runtimeProvider: string | undefined,
  liveCodeBuddy = false,
) {
  // 2026-10-09 coder(lq): Default picker opens must stay usable from configured/cache catalogs; live daemon discovery is best-effort background refresh.
  // Bypass server snapshots and configured-only responses for WorkBuddy so
  // that the picker requests the currently connected WorkBuddy catalog.
  const discovery = useQuery({
    ...runtimeModelsOptions(runtimeOnline ? runtimeId : null, {
      force: runtimeProvider === "workbuddy" || (runtimeProvider === "codebuddy" && liveCodeBuddy),
    }),
    meta: { runtimeProvider, liveCodeBuddy },
  });
  // 2026-10-09 coder(lq): Fetch configuration independently so slow/failed
  // discovery and offline runtimes never hide the workspace's configured list.
  const configured = useQuery({
    ...workspaceRuntimeModelListOptions(workspaceId),
    enabled: Boolean(workspaceId && runtimeId),
  });
  const models = useMemo(
    () => mergeRuntimeModelCatalog(runtimeProvider, discovery.data?.models, configured.data),
    [runtimeProvider, discovery.data?.models, configured.data],
  );
  return {
    isLoading: discovery.isLoading,
    isError: discovery.isError,
    error: discovery.error,
    models,
    supported:
      discovery.data?.supported !== false ||
      models.length > 0,
    isCatalogLoading: discovery.isLoading || configured.isLoading,
    configurationError: configured.error,
  };
}
