export const codeBuddyActions = ["status", "cli-login", "cancel"] as const;
export type CodeBuddyAction = (typeof codeBuddyActions)[number];

const states = [
  "cli_login", "cli_detected", "cli_timeout", "cli_failed", "cli_unsaved",
  "cli_missing", "cli_error", "cli_unsupported", "cli_cancelled", "error",
] as const;

export type CodeBuddyStatus = {
  state: (typeof states)[number];
  modelCount?: number;
};

export type CodeBuddyInstallResult =
  | { ok: true }
  | { ok: false; reason: "npm_missing" | "timeout" | "install_failed" };

export function parseCodeBuddyStatus(raw: string): CodeBuddyStatus {
  try {
    const result = JSON.parse(raw);
    if (states.includes(result.state)) {
      const { state, modelCount } = result;
      if (state === "cli_detected" && Number.isSafeInteger(modelCount) && modelCount > 0) {
        return { state, modelCount };
      }
      return { state };
    }
  } catch {
    // Never forward raw process output to the renderer.
  }
  return { state: "error" };
}
