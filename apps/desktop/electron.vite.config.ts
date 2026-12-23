import { resolve } from "path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const env = process.env;
const bridge = !!env.AMS_BRIDGE_TAG && env.AMS_BRIDGE_TAG === env.RELEASE_TAG;
const api = bridge ? env.AMS_BRIDGE_API : env.APP_BUILD_UPDATE_API;
const project = bridge ? env.AMS_BRIDGE_PROJECT : env.APP_BUILD_PROJECT;
const tag = bridge ? env.RELEASE_TAG : env.APP_BUILD_TAG;
const channel = bridge ? (tag?.includes("-") ? "prerelease" : "stable") : env.APP_BUILD_CHANNEL;
if ((bridge || api) && (!api || !project || !tag || !channel || (!bridge && !env.APP_BUILD_TARGET)))
  throw Error("Incomplete AMS update configuration");

export default defineConfig({
  main: {
    define: {
      __AMS_UPDATE__: JSON.stringify(api ? {
        api, project, tag, channel, bridge, target: env.APP_BUILD_TARGET,
      } : null),
    },
    plugins: [externalizeDepsPlugin({ exclude: ["fix-path"] })],
  },
  preload: {
    // `@electron-toolkit/preload` must be bundled INTO the preload script:
    // the renderer windows run with `sandbox: true`, and a sandboxed preload's
    // `require` can only load `electron` plus a couple of node builtins — an
    // externalized `require("@electron-toolkit/preload")` would throw and
    // every contextBridge API would vanish. electron-vite emits preload as a
    // single CJS bundle, which is exactly what the sandbox requires.
    plugins: [externalizeDepsPlugin({ exclude: ["@electron-toolkit/preload"] })],
  },
  renderer: {
    server: {
      // Allow parallel worktrees to run `pnpm dev:desktop` side-by-side
      // (e.g. Multica Canary alongside a primary checkout) by overriding
      // the renderer port via env. Falls back to 5173 for the common case.
      port: Number(process.env.DESKTOP_RENDERER_PORT) || 5173,
      strictPort: true,
    },
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        "@": resolve("src/renderer/src"),
      },
      dedupe: ["react", "react-dom", "@tanstack/react-query"],
    },
  },
});
