// @vitest-environment node
import { describe, expect, it } from "vitest";

import { selectPlatformReleaseAssetName } from "./cli-release-asset";

describe("selectPlatformReleaseAssetName", () => {
  it("prefers MissionOS when a release also contains compatibility archives", () => {
    const current = "MissionOS-CLI-1.2.3-windows-arm64.zip";
    const names = ["multica_windows_arm64.zip", "multica-cli-1.2.3-windows-arm64.zip", current];
    expect(selectPlatformReleaseAssetName(names, "win32", "arm64")).toBe(current);
    expect(() => selectPlatformReleaseAssetName([...names, current], "win32", "arm64"))
      .toThrow(/multiple release assets/);
  });

  it("prefers the versioned archive name when both exist", () => {
    const assetNames = [
      "checksums.txt",
      "multica_darwin_amd64.tar.gz",
      "multica-cli-1.2.3-darwin-amd64.tar.gz",
    ];

    expect(selectPlatformReleaseAssetName(assetNames, "darwin", "x64")).toBe(
      "multica-cli-1.2.3-darwin-amd64.tar.gz",
    );
  });

  it("falls back to the legacy archive name when only legacy is present", () => {
    const assetNames = ["checksums.txt", "multica_darwin_amd64.tar.gz"];

    expect(selectPlatformReleaseAssetName(assetNames, "darwin", "x64")).toBe(
      "multica_darwin_amd64.tar.gz",
    );
  });

  it("matches the renamed darwin archive from release assets", () => {
    const assetNames = [
      "checksums.txt",
      "multica-cli-1.2.3-darwin-amd64.tar.gz",
      "multica-cli-1.2.3-darwin-arm64.tar.gz",
      "multica-cli-1.2.3-linux-amd64.tar.gz",
    ];

    expect(selectPlatformReleaseAssetName(assetNames, "darwin", "x64")).toBe(
      "multica-cli-1.2.3-darwin-amd64.tar.gz",
    );
  });

  it("matches the renamed windows zip archive", () => {
    const assetNames = [
      "multica-cli-1.2.3-windows-amd64.zip",
      "multica-cli-1.2.3-linux-amd64.tar.gz",
    ];

    expect(selectPlatformReleaseAssetName(assetNames, "win32", "x64")).toBe(
      "multica-cli-1.2.3-windows-amd64.zip",
    );
  });

  it("fails when the current platform asset is missing", () => {
    expect(() =>
      selectPlatformReleaseAssetName(
        ["multica-cli-1.2.3-linux-amd64.tar.gz", "multica_linux_amd64.tar.gz"],
        "darwin",
        "arm64",
      ),
    ).toThrow(/no release asset found/);
  });
});
