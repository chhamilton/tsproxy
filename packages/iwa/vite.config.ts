import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");
const envMode = process.env.TSPROXY_ENV === "prod" ? "prod" : "dev";
const configPath = path.join(rootDir, "config", `${envMode}.json`);

if (!fs.existsSync(configPath)) {
  throw new Error(`Missing config file ${configPath}. Run 'npm run gen:dev-keys' first.`);
}

const buildConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
const versionPath = path.join(rootDir, "VERSION");
const appVersion = fs.readFileSync(versionPath, "utf-8").trim();
if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(appVersion)) {
  throw new Error(`Invalid VERSION "${appVersion}" in ${versionPath}`);
}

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
