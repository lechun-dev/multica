import { app } from "electron";
import { execFileSync } from "node:child_process";

declare const __AMS_UPDATE__: { tag: string; channel: string } | null;

// Keep the native package version numeric. UI callers add the leading v.
export function displayVersion(base: string, release: typeof __AMS_UPDATE__) {
  const match = release?.tag.match(/^v(\d+\.\d+\.\d+)-(?:beta|rc)\.[1-9]\d*$/);
  return release?.channel === "prerelease" && match?.[1] === base
    ? release.tag.slice(1)
    : base;
}

/**
 * GitHub builds already carry the full version. AMS builds store the release
 * tag separately from the numeric version required by native packaging.
 *
 * In dev (`pnpm dev:desktop`) `app.getVersion()` only sees the static
 * `apps/desktop/package.json` value, which is "0.1.0" and never bumped —
 * the Settings → Updates panel and any other UI surfacing the version
 * would mislead developers into thinking they're running ancient builds.
 * Fall back to `git describe --tags --always --dirty` (same source the
 * packager uses) so dev shows e.g. `0.2.19-14-gabcdef-dirty`. If git is
 * unavailable for whatever reason, we just return the package.json value.
 */
export function getAppVersion(): string {
  if (app.isPackaged) {
    return displayVersion(app.getVersion(), typeof __AMS_UPDATE__ === "undefined" ? null : __AMS_UPDATE__);
  }
  try {
    // argv array, not a shell string: the `v[0-9]*` match pattern must reach
    // git as one literal argument. A shell string breaks on Windows, where
    // cmd.exe keeps the single quotes and git matches no tag.
    const raw = execFileSync(
      "git",
      ["describe", "--tags", "--match", "v[0-9]*", "--always", "--dirty"],
      {
        cwd: app.getAppPath(),
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    if (!raw) return app.getVersion();
    return raw.replace(/^v/, "");
  } catch {
    return app.getVersion();
  }
}
