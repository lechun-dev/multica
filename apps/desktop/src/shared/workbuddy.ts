export const workBuddyActions = ["status", "connect", "disconnect", "cli-login", "cancel"] as const;
export type WorkBuddyAction = (typeof workBuddyActions)[number];

const states = [
  "cli", "ready", "ordinary", "offline", "account", "login",
  "missing", "unsupported", "unsafe", "profile", "error",
  "cli_login", "cli_detected", "cli_timeout", "cli_failed", "cli_unsaved",
  "cli_missing", "cli_error", "cli_unsupported", "cli_unverified", "cli_cancelled",
] as const;

export type WorkBuddyStatus = {
  state: (typeof states)[number];
  enabled: boolean;
  modelCount?: number;
};

export function parseWorkBuddyStatus(raw: string): WorkBuddyStatus {
  try {
    const result = JSON.parse(raw);
    if (states.includes(result.state) && typeof result.enabled === "boolean" &&
        !(result.enabled && result.state.startsWith("cli")) &&
        !(!result.enabled && result.state === "ready")) {
      const { state, enabled, modelCount } = result;
      return state === "cli_detected" && Number.isSafeInteger(modelCount) && modelCount > 0
        ? { state, enabled, modelCount }
        : { state, enabled };
    }
  } catch {
    // Never forward raw process output to the renderer.
  }
  return { state: "error", enabled: false };
}
