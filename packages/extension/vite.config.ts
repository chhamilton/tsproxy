import preact from "@preact/preset-vite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");

export default defineConfig(({ mode }) => {
  const envMode = mode === "prod" ? "prod" : "dev";
  const prodConfigPath = path.join(rootDir, "config", "prod.json");
  const devConfigPath = path.join(rootDir, "config", "dev.json");
  const configPath =
    envMode === "prod" && fs.existsSync(prodConfigPath) ? prodConfigPath : devConfigPath;
  if (!fs.existsSync(configPath)) {
    throw new Error(`Missing config file ${configPath}. Run 'npm run gen:dev-keys' first.`);
  }
  if (envMode === "prod" && configPath !== prodConfigPath) {
    console.warn("Note: config/prod.json not present; using config/dev.json IDs for CWS build.");
  }
  const buildConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
  const versionPath = path.join(rootDir, "VERSION");
  const appVersion = fs.readFileSync(versionPath, "utf-8").trim();
  if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(appVersion)) {
    throw new Error(`Invalid VERSION "${appVersion}" in ${versionPath}`);
  }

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
