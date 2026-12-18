export const codeBuddyActions = ["status", "cli-login", "cancel"] as const;
export type CodeBuddyAction = (typeof codeBuddyActions)[number];

const states = [
  "cli_login", "cli_detected", "cli_timeout", "cli_failed", "cli_unsaved",
  "cli_models_failed", "cli_path_invalid", "cli_missing", "cli_error", "cli_unsupported", "cli_cancelled", "error",
] as const;

export type CodeBuddyStatus = {
  state: (typeof states)[number];
  modelCount?: number;
  nativeInstall?: boolean;
};

export type CodeBuddyInstallMode = "native" | "npm";
export type CodeBuddyProgress = {
  stage: "downloading" | "verifying" | "installing";
  bytes?: number;
  total?: number;
};
export type CodeBuddyInstallResult =
  | { ok: true; status?: CodeBuddyStatus; diagnostics?: string }
  | { ok: false; npmAvailable?: boolean; diagnostics?: string; reason:
      "npm_missing" | "timeout" | "install_failed" | "cancelled" | "platform" |
      "network" | "checksum" | "permission" | "disk" | "not_found" | "version_failed" };

export function parseCodeBuddyStatus(raw: string): CodeBuddyStatus {
  try {
    const result = JSON.parse(raw);
    if (states.includes(result.state)) {
      const { state, modelCount } = result;
      const status: CodeBuddyStatus = { state };
      if (result.nativeInstall === true) status.nativeInstall = true;
      if (state === "cli_detected" && Number.isSafeInteger(modelCount) && modelCount > 0) {
        status.modelCount = modelCount;
      }
      return status;
    }
  } catch {
    // Never forward raw process output to the renderer.
  }
  return { state: "error" };
}
