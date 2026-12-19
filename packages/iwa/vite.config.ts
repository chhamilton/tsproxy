import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { loadBuildConfig, readAppVersion } from "../../scripts/lib/build-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");
const envMode = process.env.TSPROXY_ENV === "prod" ? "prod" : "dev";

const buildConfig = loadBuildConfig(rootDir, envMode, {
  requireExtensionId: true,
  requireUpdateManifestUrl: envMode === "prod",
});
const appVersion = readAppVersion(rootDir);

export default defineConfig({
  base: "/",
  resolve: {
    alias: {
      "@tsproxy/shared": path.resolve(rootDir, "packages/shared/src/index.ts"),
    },
  },
  define: {
    __TSPROXY_CONFIG__: JSON.stringify({
      iwaBundleId: buildConfig.iwaBundleId,
      iwaOrigin: buildConfig.iwaOrigin,
      extensionId: buildConfig.extensionId,
      appVersion,
      updateManifestUrl: buildConfig.updateManifestUrl,
    }),
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: "dist-web",
    emptyOutDir: true,
    assetsInlineLimit: 0,
    target: "es2022",
    sourcemap: envMode === "dev",
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, "index.html"),
        "clock-worker": path.resolve(__dirname, "src/clock-worker/clock.ts"),
        "engine-worker": path.resolve(__dirname, "src/worker/engine-worker.ts"),
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === "clock-worker" || chunkInfo.name === "engine-worker") {
            return "workers/[name].js";
          }
          return "assets/[name]-[hash].js";
        },
      },
    },
  },
});
