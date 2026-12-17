import { execFile } from "node:child_process";
import { parseWorkBuddyStatus, type WorkBuddyAction, type WorkBuddyStatus } from "../shared/workbuddy";

type Target = { bin: string; profile: string; args: string[]; env: NodeJS.ProcessEnv };
const failed: WorkBuddyStatus = { state: "error", enabled: false };
const cancelled: WorkBuddyStatus = { state: "cli_cancelled", enabled: false };

export class WorkBuddyManager {
  private probe?: { profile: string; expires: number; result: Promise<WorkBuddyStatus> };
  private login?: AbortController;

  // Prepare the first status without holding up the daemon or other providers.
  prepare(target: Target) {
    if (this.login) return;
    this.probe = {
      profile: target.profile,
      expires: Date.now() + 30_000,
      result: this.execute(target, "status"),
    };
  }

  cancel() {
    this.probe = undefined;
    this.login?.abort();
    return cancelled;
  }

  async run(target: Target, action: Exclude<WorkBuddyAction, "cancel">): Promise<WorkBuddyStatus> {
    if (this.login) return failed;
    const probe = this.probe;
    this.probe = undefined;
    if (action === "status" && probe?.profile === target.profile && probe.expires > Date.now()) {
      return probe.result;
    }
    if (action !== "cli-login") return this.execute(target, action);
    this.login = new AbortController();
    try {
      return await this.execute(target, action, this.login.signal);
    } finally {
      this.login = undefined;
    }
  }

  private execute(target: Target, action: WorkBuddyAction, signal?: AbortSignal): Promise<WorkBuddyStatus> {
    return new Promise((resolve) => {
      execFile(target.bin, ["daemon", "workbuddy-desktop", action, ...target.args],
        { windowsHide: true, timeout: action === "cli-login" ? 340_000 : 35_000, maxBuffer: 4096, env: target.env, signal },
        (error, stdout) => resolve(signal?.aborted ? cancelled : error ? failed : parseWorkBuddyStatus(stdout)));
    });
  }
}
