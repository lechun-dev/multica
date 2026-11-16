import { queryOptions } from "@tanstack/react-query";
import { api } from "@/data/api";

/**
 * Deployment capabilities (formerly served from the billing module). The
 * comment-delete and notification paths read it through the shared query cache,
 * so the query key must stay stable across screens.
 */
export const appConfigOptions = () =>
  queryOptions({
    queryKey: ["config"] as const,
    queryFn: ({ signal }) => api.getConfig({ signal }),
    staleTime: 5 * 60 * 1000,
  });
