import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { UpdateInfo } from "electron-updater";
import type { ManualUpdateCheckResult } from "../shared/updater-types";

export type AmsCheckResult = { isUpdateAvailable?: boolean; updateInfo: UpdateInfo } | null;

function sameFile(a: UpdateInfo, b: UpdateInfo) {
  return a.version === b.version && a.path === b.path && a.sha512 === b.sha512 &&
    a.files[0].size === b.files[0].size;
}

export function createAmsCheck(options: {
  current: string;
  reminderPath: string;
  check: () => Promise<AmsCheckResult>;
  ask: (info: UpdateInfo) => Promise<boolean>;
  download: (info: UpdateInfo) => Promise<void>;
  onApprovalFailure: () => void;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  let reminder: { version: string; until: number } | undefined;
  let staged: UpdateInfo | undefined;
  let active: Promise<ManualUpdateCheckResult> | undefined;
  let manual = false;
  let installing = false;

  async function recheck(info: UpdateInfo) {
    const latest = await options.check();
    if (!latest?.isUpdateAvailable || !sameFile(latest.updateInfo, info))
      throw Error("Update changed or withdrawn. Check for updates again.");
    return latest.updateInfo;
  }

  async function run(): Promise<ManualUpdateCheckResult> {
    const result = await options.check();
    const currentVersion = options.current;
    if (!result?.isUpdateAvailable) {
      staged = undefined;
      return { ok: true, available: false, currentVersion, latestVersion: currentVersion };
    }
    const info = result.updateInfo;
    const available = { ok: true, available: true, currentVersion, latestVersion: info.version } as const;
    if (staged && sameFile(staged, info)) return { ...available, amsStatus: "downloaded" };
    if (!reminder) {
      try {
        reminder = JSON.parse(await readFile(options.reminderPath, "utf8"));
      } catch { /* New installations have no reminder. */ }
    }
    if (!manual && reminder?.version === info.version && reminder.until > now())
      return { ...available, amsStatus: "deferred" };
    if (!(await options.ask(info))) {
      reminder = { version: info.version, until: now() + 86400000 };
      await writeFile(options.reminderPath, JSON.stringify(reminder), { mode: 0o600 }).catch(() => undefined);
      return { ...available, amsStatus: "deferred" };
    }
    try {
      const fresh = await recheck(info);
      staged = undefined;
      await options.download(fresh);
      staged = fresh;
    } catch (error) {
      options.onApprovalFailure();
      throw error;
    }
    return { ...available, amsStatus: "downloaded" };
  }

  return {
    check(explicit: boolean) {
      if (installing) return Promise.reject(Error("Installation in progress"));
      manual ||= explicit;
      return active ??= run().finally(() => { active = undefined; manual = false; });
    },
    async beforeInstall() {
      if (active || installing || !staged) throw Error("Update is not ready");
      installing = true;
      try { await recheck(staged); }
      catch (error) { installing = false; throw error; }
    },
    resetInstall() { installing = false; },
  };
}

export function sameMacIdentity(current: string, candidate: string) {
  return ["Identifier", "TeamIdentifier"].every((field) => {
    const match = new RegExp("^" + field + "=([a-zA-Z0-9.-]+)$", "m");
    const value = match.exec(current)?.[1];
    return !!value && value === match.exec(candidate)?.[1];
  });
}

export async function verifyMacIdentity(current: string, candidate: string) {
  const codesign = promisify(execFile);
  const identity = async (path: string) => {
    await codesign("/usr/bin/codesign", ["--verify", "--deep", "--strict", path]);
    return (await codesign("/usr/bin/codesign", ["-dv", "--verbose=4", path])).stderr;
  };
  if (!sameMacIdentity(await identity(current), await identity(candidate)))
    throw Error("Update signature or application identity mismatch");
}
