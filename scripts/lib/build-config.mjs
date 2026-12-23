import fs from "node:fs";
import path from "node:path";

export const DEFAULT_UPDATE_MANIFEST_URL =
  "https://chhamilton.github.io/tsproxy/update_manifest.json";

export function isValidIwaBundleId(val) {
  return typeof val === "string" && /^[a-z2-7]{52,64}$/.test(val);
}

export function isValidExtensionId(val) {
  return typeof val === "string" && /^[a-p]{32}$/.test(val);
}

export function isValidChromeVersion(val) {
  return typeof val === "string" && /^\d+\.\d+\.\d+(\.\d+)?$/.test(val);
}

export function isValidHttpsUrl(val) {
  if (typeof val !== "string" || !val.trim()) {
    return false;
  }
  try {
    const u = new URL(val);
    return u.protocol === "https:" && u.hostname.length > 0;
  } catch {
    return false;
  }
}

export function readAppVersion(rootDir) {
  const versionPath = path.join(rootDir, "VERSION");
  const version = fs.readFileSync(versionPath, "utf-8").trim();
  if (!isValidChromeVersion(version)) {
    throw new Error(
      `Invalid VERSION "${version}" in ${versionPath}; expected Chrome numeric format X.Y.Z`
    );
  }
  return version;
}

/**
 * Load and validate build configuration for "dev" or "prod".
 * Never falls back from "prod" to "dev".
 */
export function loadBuildConfig(rootDir, envMode, opts = {}) {
  const mode = envMode === "prod" ? "prod" : "dev";
  const { requireExtensionId = true, requireUpdateManifestUrl = false } = opts;
  const configPath = path.join(rootDir, "config", `${mode}.json`);

  if (!fs.existsSync(configPath)) {
    const hint = mode === "prod" ? "npm run gen:prod-keys" : "npm run gen:dev-keys";
    throw new Error(`Missing config file ${configPath}. Run '${hint}' first.`);
  }

  const cfg = JSON.parse(fs.readFileSync(configPath, "utf-8"));

  if (!isValidIwaBundleId(cfg.iwaBundleId)) {
    const hint = mode === "prod" ? "npm run gen:prod-keys" : "npm run gen:dev-keys";
    throw new Error(
      `Invalid iwaBundleId "${cfg.iwaBundleId ?? ""}" in ${configPath}. Run '${hint}' to populate a valid Web Bundle ID.`
    );
  }

  const expectedOrigin = `isolated-app://${cfg.iwaBundleId}`;
  if (cfg.iwaOrigin !== expectedOrigin) {
    throw new Error(
      `iwaOrigin mismatch in ${configPath}: got "${cfg.iwaOrigin ?? ""}", expected "${expectedOrigin}".`
    );
  }

  if (requireExtensionId && !isValidExtensionId(cfg.extensionId)) {
    if (mode === "prod") {
      throw new Error(
        `Invalid or placeholder extensionId "${cfg.extensionId ?? ""}" in ${configPath}. ` +
          `Upload packages/extension/tsproxy-cws.zip as a Chrome Web Store draft to obtain the permanent 32-character Extension ID, ` +
          `then run: npm run gen:prod-keys -- --extension-id <id>`
      );
    }
    throw new Error(
      `Invalid extensionId "${cfg.extensionId ?? ""}" in ${configPath}. Run 'npm run gen:dev-keys'.`
    );
  }

  if (mode === "dev" && !cfg.extensionPublicKey) {
    throw new Error(
      `Missing extensionPublicKey in ${configPath}. Run 'npm run gen:dev-keys'.`
    );
  }

  const updateManifestUrl = typeof cfg.updateManifestUrl === "string" ? cfg.updateManifestUrl.trim() : "";
  if (mode === "prod" && requireUpdateManifestUrl && !isValidHttpsUrl(updateManifestUrl)) {
    throw new Error(
      `Invalid or missing updateManifestUrl "${updateManifestUrl}" in ${configPath}; expected an https:// URL.`
    );
  }

  return {
    iwaBundleId: cfg.iwaBundleId,
    iwaOrigin: cfg.iwaOrigin,
    extensionId: typeof cfg.extensionId === "string" ? cfg.extensionId : "",
    extensionPublicKey: typeof cfg.extensionPublicKey === "string" ? cfg.extensionPublicKey : "",
    updateManifestUrl,
  };
}
