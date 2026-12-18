import { statSync } from "node:fs";
import { join } from "node:path";
import type { DesktopIdentity } from "../shared/desktop-identity";

// Only the stable Windows installer can opt into the fixed legacy path.
// Never infer a migration from a directory left by a separate installation.
export function packagedProfilePath(
  root: string,
  identity: DesktopIdentity,
  platform: NodeJS.Platform,
): string {
  const current = join(root, identity.userDataDirectoryName);
  if (platform !== "win32" || identity.variant !== "lechun") return current;

  const marker = join(current, ".use-multica-profile");
  const legacy = join(root, "Multica");
  if (
    statSync(marker, { throwIfNoEntry: false })?.isDirectory() &&
    statSync(legacy, { throwIfNoEntry: false })?.isDirectory()
  ) {
    return legacy;
  }
  return current;
}
