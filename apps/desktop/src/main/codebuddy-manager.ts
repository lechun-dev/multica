import { execFile } from "node:child_process";
import { parseCodeBuddyStatus, type CodeBuddyAction, type CodeBuddyStatus } from "../shared/codebuddy";

type Target = { bin: string; profile: string; args: string[]; env: NodeJS.ProcessEnv };
const failed: CodeBuddyStatus = { state: "error" };
const cancelled: CodeBuddyStatus = { state: "cli_cancelled" };

export class CodeBuddyManager {
  private login?: AbortController;

  cancel() {
    this.login?.abort();
    return cancelled;
  }

  async run(target: Target, action: Exclude<CodeBuddyAction, "cancel">): Promise<CodeBuddyStatus> {
    if (this.login) return failed;
    if (action !== "cli-login") return this.execute(target, action);
    this.login = new AbortController();
    try {
      return await this.execute(target, action, this.login.signal);
    } finally {
      this.login = undefined;
    }
  }

  private execute(target: Target, action: CodeBuddyAction, signal?: AbortSignal): Promise<CodeBuddyStatus> {
    return new Promise((resolve) => {
      execFile(target.bin, ["daemon", "codebuddy-cli", action, ...target.args],
        { windowsHide: true, timeout: action === "cli-login" ? 400_000 : 45_000, maxBuffer: 4096, env: target.env, signal },
        (error, stdout) => resolve(signal?.aborted ? cancelled : error ? failed : parseCodeBuddyStatus(stdout)));
    });
  }
}
