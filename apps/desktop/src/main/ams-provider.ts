import type { AppUpdater, UpdateInfo as Manifest } from "electron-updater";
import { Provider, type ProviderRuntimeOptions } from "electron-updater/out/providers/Provider";

export interface AmsSettings {
  api: string;
  project: string;
  tag: string;
  channel: string;
  target?: string;
  bridge: boolean;
}

declare const __AMS_UPDATE__: AmsSettings | null;
const urls = new WeakMap<object, URL>();
export function amsUrl(info: object) {
  return urls.get(info)?.href;
}

function version(tag: string, channel: string): number[] {
  const m = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(beta|rc)\.([1-9]\d*))?$/.exec(tag);
  if (!m || channel !== (m[4] ? "prerelease" : "stable"))
    throw Error("Invalid AMS channel");
  const result = [+m[1], +m[2], +m[3], m[4] === "rc" ? 1 : 0, Number(m[5] || 0)];
  if (!result.every(Number.isSafeInteger)) throw Error("Invalid AMS version");
  return result;
}

export async function checkAms(config: AmsSettings, target: string, request = fetch): Promise<Manifest> {
  const { api, project, tag, channel } = config;
  const installed = version(tag, channel);
  if (!/^https:\/\/[a-z0-9.-]+(\/[\w-]+)*\/appBuilder\/updates\/latest$/.test(api) ||
      !/^[a-z0-9][\w-]{0,63}$/.test(project) || !/^(mac|windows|linux)-(x64|arm64)$/.test(target) ||
      (!config.bridge && config.target !== target)) throw Error("Invalid AMS configuration");
  const url = new URL(api);
  url.search = new URLSearchParams({ project, channel, target, installed: tag, protocol: "electron" }).toString();
  const response = await request(url, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(20000) });
  if (response.status === 204)
    return { version: tag.slice(1), files: [], sha512: "", path: "", releaseDate: "" };
  if (response.status !== 200) throw Error("AMS update check failed");
  const data = await response.json();
  const next = version(data.tag, channel);
  const i = next.findIndex((n,j) => installed[j] !== n);
  const asset = new URL(data.url);
  const suffix = target.startsWith("mac-") ? ".zip" : target.startsWith("windows-") ? ".exe" : ".AppImage";
  if (i < 0 || next[i] <= installed[i] || data.tag !== "v" + data.version || data.project !== project ||
      data.channel !== channel || data.protocol !== "electron" || data.target !== target ||
      !/^[\w.-]+$/.test(data.name) || !data.name.endsWith(suffix) ||
      !/^[A-Za-z0-9+/]{86}==$/.test(data.sha512) || !Number.isSafeInteger(+data.size) ||
      +data.size < 1 || +data.size > 524288000 || asset.protocol !== "https:" || asset.username ||
      asset.password || !asset.hostname.endsWith(".aliyuncs.com") || !asset.pathname.startsWith("/app-builder/"+project+"/") ||
      !asset.pathname.endsWith("/"+data.name) || asset.port || asset.hash || !asset.searchParams.get("Signature") ||
      asset.searchParams.getAll("Signature").length !== 1 || asset.searchParams.getAll("Expires").length !== 1 ||
      !/^\d+$/.test(asset.searchParams.get("Expires") ?? "") ||
      !(Number(asset.searchParams.get("Expires")) > Date.now()/1000))
    throw Error("Invalid AMS update manifest");
  // electron-updater logs file names. Keep signed URLs out of the public metadata.
  const info = {version: data.version, files: [{url:data.name,sha512:data.sha512,size:+data.size}],
    path:data.name, sha512:data.sha512, releaseDate:"", releaseNotes:data.notes};
  urls.set(info, asset);
  return info;
}

export function configureAms(updater: AppUpdater, config = typeof __AMS_UPDATE__ === "undefined" ? null : __AMS_UPDATE__) {
  if (!config) return false;
  const platform = process.platform === "darwin" ? "mac" : process.platform === "win32" ? "windows" : process.platform;
  const target = platform + "-" + process.arch;
  const settings = config;
  class AmsProvider extends Provider<Manifest> {
    constructor(_options: unknown, _updater: AppUpdater, runtime: ProviderRuntimeOptions) { super(runtime); }
    getLatestVersion() {
      return checkAms(settings, target);
    }
    resolveFiles(info: Manifest) {
      const url = urls.get(info);
      if (!url) throw Error("AMS update URL unavailable");
      return info.files.map(file => ({ url, info:file }));
    }
  }
  // The bundle itself carries a numeric version. Compare full tags for consecutive RCs.
  version(config.tag,config.channel);
  const SemVer = updater.currentVersion.constructor as new (v:string)=>typeof updater.currentVersion;
  Object.assign(updater,{currentVersion:new SemVer(config.tag.slice(1))});
  updater.allowPrerelease = config.channel === "prerelease";
  updater.allowDowngrade = false;
  updater.disableDifferentialDownload = true;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.logger = null;
  updater.setFeedURL({ provider:"custom", updateProvider:AmsProvider });
  return true;
}
