import { describe, expect, it } from "vitest";
import type { LatestRelease } from "../../utils/github-release";
import { primaryDownload } from "./hero";

function release(assets: LatestRelease["assets"]): LatestRelease {
  return {
    version: "0.5.15",
    publishedAt: null,
    htmlUrl: null,
    allReleasesUrl: "https://github.com/lechun-dev/multica/releases",
    assets,
    sizes: {},
  };
}

describe("primaryDownload", () => {
  it("links confidently detected Intel Macs to the x64 installer", () => {
    expect(
      primaryDownload(
        { os: "mac", arch: "x64", archConfident: true },
        release({
          macArm64Dmg: "https://downloads.test/mac-arm64.dmg",
          macX64Dmg: "https://downloads.test/mac-x64.dmg",
        }),
      ),
    ).toEqual({ key: "macX64Dmg", href: "https://downloads.test/mac-x64.dmg" });
  });

  it("uses the private Windows x64 installer on Windows ARM", () => {
    expect(
      primaryDownload(
        { os: "windows", arch: "arm64", archConfident: true },
        release({ winX64Exe: "https://downloads.test/windows-x64.exe" }),
      ),
    ).toEqual({ key: "winX64Exe", href: "https://downloads.test/windows-x64.exe" });
  });

  it("offers nothing when the release ships no installer for the platform", () => {
    expect(
      primaryDownload(
        { os: "linux", arch: "x64", archConfident: true },
        release({ macX64Dmg: "https://downloads.test/mac-x64.dmg" }),
      ),
    ).toBeNull();
  });
});
