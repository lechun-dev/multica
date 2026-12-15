export type WorkBuddyAction = "status" | "connect" | "disconnect";

const states = [
  "cli", "ready", "ordinary", "offline", "account", "login",
  "missing", "unsupported", "unsafe", "profile", "error",
] as const;

export type WorkBuddyStatus = {
  state: (typeof states)[number];
  enabled: boolean;
};

export function parseWorkBuddyStatus(raw: string): WorkBuddyStatus {
  try {
    const result = JSON.parse(raw);
    if (states.includes(result.state) && typeof result.enabled === "boolean") {
      return { state: result.state, enabled: result.enabled };
    }
  } catch {
    // Never forward raw process output to the renderer.
  }
  return { state: "error", enabled: false };
}
