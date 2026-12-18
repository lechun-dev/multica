// @vitest-environment node
import { describe, expect, it } from "vitest";
import { hasCompleteAssetSet, parseReleaseAssets } from "./parse-release-assets";

function asset(name: string) {
  return {
    name,
    browser_download_url: `https://github.test/releases/${name}`,
  };
}

describe("parseReleaseAssets", () => {
  it("prefers stable MissionOS packages and ignores CLI and Preview artifacts", () => {
    const mac = asset("MissionOS-0.5.26-mac-arm64.zip");
    const linux = asset("MissionOS-0.5.26-linux-aarch64.rpm");
    const windows = asset("MissionOS-0.5.26-windows-arm64.exe");
    const assets = [
      mac, linux, windows, asset("multica-lechun-0.5.26-mac-arm64.zip"),
      asset("MissionOS-Preview-0.5.26-beta.1-mac-x64.zip"),
      asset("MissionOS-0.5.26-beta.1-mac-x64.zip"),
      asset("MissionOS-CLI-0.5.26-windows-arm64.zip"),
      asset("MissionOS-Compat-0.5.26-windows-arm64.exe"),
      asset("MissionOS-Compat-0.5.26-mac-arm64.zip"),
      asset("MissionOS-Compat-0.5.26-linux-aarch64.rpm"),
    ];
    for (const order of [assets, [...assets].reverse()]) {
      expect(parseReleaseAssets(order)).toEqual({
        macArm64Zip: mac.browser_download_url,
        linuxArm64Rpm: linux.browser_download_url,
        winArm64Exe: windows.browser_download_url,
      });
    }
  });

  it("never offers compatibility builds to new users", () => {
    expect(parseReleaseAssets([
      asset("MissionOS-Compat-1.2.3-windows-x64.exe"),
      asset("MissionOS-Compat-1.2.3-mac-x64.dmg"),
      asset("MissionOS-Compat-1.2.3-linux-arm64.AppImage"),
    ])).toEqual({});
  });

  it("prefers the branded stable Windows installer and excludes Preview", () => {
    const stable = asset("MissionOS-0.5.26-windows-x64.exe");
    const preview = asset("MissionOS-Preview-0.5.26-beta.7-windows-x64.exe");
    expect(parseReleaseAssets([preview, asset(stable.name + ".blockmap")])).toEqual({});
    expect(parseReleaseAssets([stable, asset("multica-lechun-0.5.26-windows-x64.exe"), preview]))
      .toEqual({ winX64Exe: stable.browser_download_url });
  });

  it("keeps both Apple Silicon and Intel macOS installers", () => {
    const assets = parseReleaseAssets([
      asset("multica-lechun-0.4.2-mac-arm64.dmg"),
      asset("multica-lechun-0.4.2-mac-arm64.zip"),
      asset("multica-lechun-0.4.2-mac-x64.dmg"),
      asset("multica-lechun-0.4.2-mac-x64.zip"),
      asset("multica-lechun-0.4.2-mac-x64.dmg.blockmap"),
      asset("latest-x64-mac.yml"),
    ]);

    expect(assets).toEqual({
      macArm64Dmg:
        "https://github.test/releases/multica-lechun-0.4.2-mac-arm64.dmg",
      macArm64Zip:
        "https://github.test/releases/multica-lechun-0.4.2-mac-arm64.zip",
      macX64Dmg:
        "https://github.test/releases/multica-lechun-0.4.2-mac-x64.dmg",
      macX64Zip:
        "https://github.test/releases/multica-lechun-0.4.2-mac-x64.zip",
    });
  });
});

/** Every artifact name a finished release publishes, in real-world form —
 *  note Linux arch varies by format (x86_64 for AppImage/rpm, amd64 for
 *  deb; aarch64 for rpm, arm64 for the rest). */
const ALL_ARTIFACT_NAMES = [
  "multica-lechun-0.4.27-mac-arm64.dmg",
  "multica-lechun-0.4.27-mac-arm64.zip",
  "multica-lechun-0.4.27-mac-x64.dmg",
  "multica-lechun-0.4.27-mac-x64.zip",
  "multica-lechun-0.4.27-windows-x64.exe",
  "multica-lechun-0.4.27-linux-x86_64.AppImage",
  "multica-lechun-0.4.27-linux-amd64.deb",
  "multica-lechun-0.4.27-linux-x86_64.rpm",
  "multica-lechun-0.4.27-linux-arm64.AppImage",
  "multica-lechun-0.4.27-linux-arm64.deb",
  "multica-lechun-0.4.27-linux-aarch64.rpm",
];

describe("hasCompleteAssetSet", () => {
  it("accepts a release carrying the supported Mac and Windows artifacts", () => {
    const assets = parseReleaseAssets(ALL_ARTIFACT_NAMES.map(asset));
    expect(hasCompleteAssetSet(assets)).toBe(true);
  });

  it("keeps older releases without Linux eligible", () => {
    const assets = parseReleaseAssets(
      ALL_ARTIFACT_NAMES.filter((n) => !n.includes("-linux-")).map(asset),
    );
    expect(hasCompleteAssetSet(assets)).toBe(true);
  });

  it("rejects a release missing any supported artifact", () => {
    const supportedArtifacts = ALL_ARTIFACT_NAMES.filter(
      (n) => !n.includes("-linux-"),
    );
    for (const dropped of supportedArtifacts) {
      const assets = parseReleaseAssets(
        ALL_ARTIFACT_NAMES.filter((n) => n !== dropped).map(asset),
      );
      expect(hasCompleteAssetSet(assets), `missing ${dropped}`).toBe(false);
    }
  });

  it("rejects an empty asset set", () => {
    expect(hasCompleteAssetSet({})).toBe(false);
  });

  it("ignores official Multica artifacts", () => {
    const assets = parseReleaseAssets([
      asset("multica-desktop-0.4.45-mac-arm64.dmg"),
      asset("multica-desktop-0.4.45-windows-x64.exe"),
    ]);
    expect(assets).toEqual({});
  });
});
