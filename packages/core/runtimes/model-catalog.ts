import type { RuntimeModel, WorkspaceRuntimeModel } from "../types";

export type RuntimeCatalogModel = RuntimeModel & {
  catalogSource: "runtime" | "configured" | "builtin" | "desktop";
};

// The CLI can advertise the same literal ID as a configured row. Prefer its
// capabilities, but never treat server-merged workspace rows as live results.
export function mergeRuntimeModelCatalog(
  runtimeProvider: string | undefined,
  discovered: RuntimeModel[] | undefined,
  configured: WorkspaceRuntimeModel[] | undefined,
): RuntimeCatalogModel[] {
  const models = new Map<string, RuntimeCatalogModel>();
  for (const model of discovered ?? []) {
    if (model.catalog_source === "configured" || models.has(model.id)) continue;
    // Only a credential-backed catalog represents the signed-in CLI account.
    if (runtimeProvider === "workbuddy" && model.provider === "workbuddy-cli") {
      models.set(model.id, { ...model, provider: "WorkBuddy", catalogSource: "runtime" });
      continue;
    }
    if (runtimeProvider === "workbuddy" && model.provider === "workbuddy-desktop") {
      models.set(model.id, { ...model, provider: "WorkBuddy", catalogSource: "desktop" });
      continue;
    }
    const source = runtimeProvider === "workbuddy" && model.provider === "workbuddy"
      ? "builtin"
      : model.catalog_source ?? "runtime";
    models.set(model.id, { ...model, catalogSource: source });
  }
  for (const model of configured ?? []) {
    if (model.runtime_provider !== runtimeProvider || !model.enabled || models.has(model.model_id)) continue;
    models.set(model.model_id, {
      catalogSource: "configured",
      id: model.model_id,
      label: model.display_name,
      provider: model.model_provider,
      thinking:
        model.thinking_levels.length > 0
          ? {
              supported_levels: model.thinking_levels,
              default_level: model.default_thinking_level,
            }
          : undefined,
      service_tiers: model.service_tiers,
      supports_explicit_standard_service_tier:
        model.supports_explicit_standard_service_tier,
    });
  }
  return [...models.values()];
}
