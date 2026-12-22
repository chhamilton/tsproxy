import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadBuildConfig, readAppVersion } from "../../../scripts/lib/build-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(__dirname, "..");
const rootDir = path.resolve(extDir, "../..");

const mode = process.argv[2] === "prod" ? "prod" : "dev";
const cfg = loadBuildConfig(rootDir, mode, {
  requireExtensionId: mode === "dev",
  requireUpdateManifestUrl: mode === "prod",
});
const appVersion = readAppVersion(rootDir);
const outDir = path.join(extDir, mode === "prod" ? "dist-cws" : "dist-dev");

const manifest = {
  manifest_version: 3,
  name: mode === "dev" ? "TsProxy (Dev)" : "TsProxy",
  version: appVersion,
  description:
    "Tailscale and Headscale proxy switcher and controller for the companion TsProxy Isolated Web App.",
  minimum_chrome_version: "116",
  icons: {
    "16": "icons/icon-16.png",
    "48": "icons/icon-48.png",
    "128": "icons/icon-128.png",
  },
  action: {
    default_popup: "popup.html",
    default_title: "TsProxy",
    default_icon: {
      "16": "icons/modes/default-16.png",
      "32": "icons/modes/default-32.png",
    },
  },
  background: {
    service_worker: "background.js",
    type: "module",
  },
  permissions: ["proxy", "storage", "notifications", "alarms"],
  // MV3 match patterns cannot express ws://, and Chromium's Local Network Access /
  // preflight.ts check this for authenticated loopback WebSockets. Extension-page CSP
  // below restricts connect-src to 'self' and ws://127.0.0.1:* so no HTTP fetch is allowed.
  host_permissions: ["http://127.0.0.1/*"],
  content_security_policy: {
    extension_pages:
      "default-src 'self'; script-src 'self'; object-src 'none'; connect-src 'self' ws://127.0.0.1:*; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  },
  externally_connectable: {
    matches: [`isolated-app://${cfg.iwaBundleId}/*`],
  },
};

if (mode === "dev") {
  if (!cfg.extensionPublicKey) {
    throw new Error("Missing extensionPublicKey in config/dev.json");
  }
  manifest.key = cfg.extensionPublicKey;
}

fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf-8");

// Validate output invariant
const written = JSON.parse(fs.readFileSync(path.join(outDir, "manifest.json"), "utf-8"));
if (mode === "prod" && "key" in written) {
  throw new Error("CWS build manifest must NOT contain 'key'");
}
if (mode === "dev" && !written.key) {
  throw new Error("Dev build manifest MUST contain 'key'");
}

console.log(`Built extension (${mode}, v${appVersion}) in ${outDir}`);
