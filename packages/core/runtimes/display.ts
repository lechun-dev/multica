import type { AgentRuntime } from "../types";

export type RuntimeProviderLabels = Readonly<Partial<Record<string, string>>>;

type RuntimeIdentity = Pick<AgentRuntime, "name" | "custom_name"> &
  Partial<Pick<AgentRuntime, "provider" | "profile_id">>;

// Only translate daemon-generated defaults. A profile name, a user alias and
// the host suffix are user data, even if they mention the CLI's brand.
export function runtimeDisplayName(
  runtime: RuntimeIdentity,
  labels?: RuntimeProviderLabels,
): string {
  const custom = runtime.custom_name?.trim();
  if (custom) return custom;
  const { name, provider } = runtime;
  if (runtime.profile_id || (provider !== "codebuddy" && provider !== "workbuddy")) return name;
  const prefix = name.match(/^(codebuddy|workbuddy)(?= \(.+\)$|$)/i)?.[1];
  if (prefix?.toLowerCase() !== provider) return name;
  return providerDisplayName(provider, labels) + name.slice(prefix.length);
}

/**
 * A runtime label that always surfaces the provider family, even when a custom
 * alias is set (#5260). The daemon bakes the provider into `name`
 * ("Codex (host)"), but a user alias replaces that whole string via
 * runtimeDisplayName and hides which CLI actually backs the runtime. When an
 * alias is present we re-attach the provider in parentheses; without one `name`
 * already carries it, so we return it unchanged to avoid a duplicated provider
 * ("Codex (host) (codex)").
 */
export function runtimeDisplayLabel(
  runtime: RuntimeIdentity & Pick<AgentRuntime, "provider">,
  labels?: RuntimeProviderLabels,
): string {
  const display = runtimeDisplayName(runtime, labels);
  const hasCustom = !!runtime.custom_name?.trim();
  const provider = runtime.provider?.trim();
  if (!hasCustom || !provider) return display;
  return `${display} (${providerDisplayName(provider, labels)})`;
}

// The daemon keeps technical names on the wire. MissionOS presents the
// standalone CodeBuddy CLI and the app-bundled CLI as distinct WorkBuddy options.
const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  codearts: "CodeArts",
  dsh: "DeepSeek Harness",
  qoderclicn: "Qoder CN",
  traecli: "Trae",
  qwen: "Qwen Code",
  qwenpaw: "QwenPaw",
  mcode: "MiniMax Code",
  omp: "Oh-My-Pi",
  codebuddy: "WorkBuddy",
  workbuddy: "WorkBuddy (bundled CLI)",
  zeroclaw: "ZeroClaw",
};

export function providerDisplayName(
  provider: string,
  labels?: RuntimeProviderLabels,
): string {
  const known = labels?.[provider] ?? PROVIDER_DISPLAY_NAMES[provider];
  if (typeof known === "string") return known;
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}
