// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import type { AppUpdater } from "electron-updater";
import { checkAms, configureAms, amsUrl } from "./ams-provider";

const config = {project:"demo",api:"https://api.example.org/appBuilder/updates/latest",
  tag:"v2.0.0-rc.9",channel:"prerelease",target:"mac-arm64",bridge:false};
const file = "Demo-Preview.dmg.zip";
const url = "https://private.oss-cn-beijing.aliyuncs.com/app-builder/demo/task/"+file+"?Signature=temp&Expires=4102444800";
const data = { ...config, protocol:"electron",tag:"v2.0.0-rc.10",version:"2.0.0-rc.10",
  name:file,size:"42",sha512:"A".repeat(86)+"==",url };

afterEach(()=>vi.unstubAllEnvs());
it("preserves GitHub unless a build opts in",()=>{
  vi.stubEnv("LECHUN_API_KEY","");
  const updater = {setFeedURL:vi.fn()} as unknown as AppUpdater;
  configureAms(updater,null);

  expect(updater.setFeedURL).not.toHaveBeenCalled();
});
it("selects AMS with a complete prerelease tag and disables downgrade",()=>{
  class Version {constructor(public raw:string){}}
  const updater = {currentVersion:new Version("2.0.0"),setFeedURL:vi.fn()} as unknown as AppUpdater;
  vi.stubEnv("LECHUN_API_KEY", "");
  expect(configureAms(updater,{...config,bridge:true})).toBe(true);
  expect(updater.autoDownload).toBe(false);
  expect(updater.autoInstallOnAppQuit).toBe(false);
  expect(configureAms(updater,config)).toBe(true);
  expect(updater.currentVersion.raw).toBe("2.0.0-rc.9");
  expect(updater.allowDowngrade).toBe(false);
  expect(updater.setFeedURL).toHaveBeenCalledWith(expect.objectContaining({provider:"custom"}));
});
it("accepts rc.10 after rc.9, keeping the signed URL out of the UI and file logs",async()=>{
  const request = vi.fn(async (_url:unknown,_options?:RequestInit)=>Response.json(data));
  const info=await checkAms(config,config.target,request);
  expect(request.mock.calls[0][1]?.headers).toBeUndefined();
  expect(info.version).toBe(data.version);
  expect(amsUrl(info)).toBe(url);
  expect(JSON.stringify(info)).not.toContain("Signature");
  expect(request.mock.calls[0][1]).toMatchObject({redirect:"error",credentials:"omit"});
});
it("handles an empty feed",async()=>{
  const info=await checkAms(config,config.target,async()=>new Response(null,{status:204}));
  expect(info.files).toEqual([]);
  expect(info.version).toBe(config.tag.slice(1));
});
it.each([{url:url+"&Signature=x"},{url:url+"&Expires=42"},{url:url.replace("4102444800","1")},{project:"wrong"},{target:"mac-x64"},{channel:"stable"},{sha512:"x"},{url:"https://other.example/file.zip"},
  {tag:"v2.0.0-rc.8",version:"2.0.0-rc.8"},{tag:"v2.0.0",version:"2.0.0"}])("refuses invalid metadata %j",async override=>{
  await expect(checkAms(config,config.target,async()=>Response.json({...data,...override}))).rejects.toThrow();
});

it("accepts Beta after increasing the RC patch, but never downgrades", async () => {
  const check = (version: string) => checkAms(config, config.target, async () =>
    Response.json({ ...data, tag: "v" + version, version }));
  await expect(check("2.0.1-beta.1")).resolves.toMatchObject({ version: "2.0.1-beta.1" });
  await expect(check("2.0.0-beta.1")).rejects.toThrow("Invalid AMS update manifest");
});
