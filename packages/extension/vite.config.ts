import preact from "@preact/preset-vite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { loadBuildConfig, readAppVersion } from "../../scripts/lib/build-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");

export default defineConfig(({ mode }) => {
  const envMode = mode === "prod" ? "prod" : "dev";
  const buildConfig = loadBuildConfig(rootDir, envMode, {
    requireExtensionId: envMode === "dev",
    requireUpdateManifestUrl: envMode === "prod",
  });
  const appVersion = readAppVersion(rootDir);

  return {
    base: "./",
    plugins: [preact()],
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
    build: {
      outDir: envMode === "prod" ? "dist-cws" : "dist-dev",
      emptyOutDir: true,
      target: "es2022",
      sourcemap: envMode === "dev",
      rollupOptions: {
        input: {
          popup: path.resolve(__dirname, "popup.html"),
          background: path.resolve(__dirname, "src/background/index.ts"),
        },
        output: {
          entryFileNames: (chunk) =>
            chunk.name === "background" ? "background.js" : "assets/[name]-[hash].js",
        },
      },
    },
  };
});
