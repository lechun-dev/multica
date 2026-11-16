"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  mergeRuntimeModelCatalog,
  runtimeModelsOptions,
} from "@multica/core/runtimes";
import { workspaceRuntimeModelListOptions } from "@multica/core/workspace-runtime-models";

/**
 * Model catalog for the agent pickers, resolved against a named target
 * workspace rather than only the route's workspace.
 *
 * Mirrors `useRuntimeModelCatalog`, but forwards `workspaceSlug` to live
 * discovery so surfaces that render before a workspace route is active
 * (onboarding, create-workspace) read the workspace being set up. Those
 * surfaces have no workspace id, so only discovery runs; the configured
 * catalog is workspace-scoped and waits for a route.
 */
export function useAgentModelCatalog({
  workspaceId,
  workspaceSlug,
  runtimeId,
  runtimeOnline,
}: {
  workspaceId: string | null;
  workspaceSlug: string | undefined;
  runtimeId: string | null;
  runtimeOnline: boolean;
}) {
  const discovery = useQuery(
    runtimeModelsOptions(runtimeOnline ? runtimeId : null, { workspaceSlug }),
  );
  const configured = useQuery({
    ...workspaceRuntimeModelListOptions(workspaceId ?? ""),
    enabled: Boolean(workspaceId && runtimeId),
  });
  const models = useMemo(
    () => mergeRuntimeModelCatalog(discovery.data?.models, configured.data),
    [discovery.data?.models, configured.data],
  );
  return {
    isLoading: discovery.isLoading,
    isError: discovery.isError,
    error: discovery.error,
    models,
    supported:
      discovery.data?.supported !== false ||
      configured.data?.some((model) => model.enabled) === true,
    isCatalogLoading: discovery.isLoading || configured.isLoading,
    configurationError: configured.error,
  };
}
