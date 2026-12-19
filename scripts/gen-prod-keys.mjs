import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as wbnSign from "wbn-sign";
import {
  DEFAULT_UPDATE_MANIFEST_URL,
  isValidExtensionId,
  isValidHttpsUrl,
} from "./lib/build-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const secretsDir = path.join(rootDir, "secrets");
const configDir = path.join(rootDir, "config");

const iwaKeyPath = path.join(secretsDir, "prod-iwa-ed25519.pem");
const prodConfigPath = path.join(configDir, "prod.json");

function parseArgs(argv) {
  let extensionIdArg;
  let updateManifestUrlArg;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--extension-id") {
      extensionIdArg = argv[++i];
      if (!extensionIdArg) {
        throw new Error("--extension-id requires a 32-character [a-p] Chrome Extension ID");
      }
    } else if (arg.startsWith("--extension-id=")) {
      extensionIdArg = arg.slice("--extension-id=".length);
    } else if (arg === "--update-manifest-url") {
      updateManifestUrlArg = argv[++i];
      if (!updateManifestUrlArg) {
        throw new Error("--update-manifest-url requires an https:// URL");
      }
    } else if (arg.startsWith("--update-manifest-url=")) {
      updateManifestUrlArg = arg.slice("--update-manifest-url=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (extensionIdArg !== undefined && !isValidExtensionId(extensionIdArg)) {
    throw new Error(
      `Invalid --extension-id "${extensionIdArg}"; expected 32 lowercase characters in [a-p].`
    );
  }
  if (updateManifestUrlArg !== undefined && !isValidHttpsUrl(updateManifestUrlArg)) {
    throw new Error(
      `Invalid --update-manifest-url "${updateManifestUrlArg}"; expected an https:// URL.`
    );
  }

  return { extensionIdArg, updateManifestUrlArg };
}

const { extensionIdArg, updateManifestUrlArg } = parseArgs(process.argv.slice(2));

fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
fs.chmodSync(secretsDir, 0o700);
fs.mkdirSync(configDir, { recursive: true });

let generatedNewKey = false;
if (!fs.existsSync(iwaKeyPath)) {
  const { privateKey } = crypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  fs.writeFileSync(iwaKeyPath, privateKey, { mode: 0o600 });
  generatedNewKey = true;
  console.log("Generated new production IWA Ed25519 key in secrets/prod-iwa-ed25519.pem (mode 0600)");
} else {
  fs.chmodSync(iwaKeyPath, 0o600);
  console.log("Using existing production IWA Ed25519 key at secrets/prod-iwa-ed25519.pem");
}

const iwaPem = fs.readFileSync(iwaKeyPath, "utf-8");
const parsedIwaKey = wbnSign.parsePemKey(iwaPem, process.env.IWA_SIGNING_KEY_PASSPHRASE);
const webBundleId = new wbnSign.WebBundleId(parsedIwaKey);
const iwaBundleId = webBundleId.serialize();
const iwaOrigin = `isolated-app://${iwaBundleId}`;

let existingConfig = {};
if (fs.existsSync(prodConfigPath)) {
  existingConfig = JSON.parse(fs.readFileSync(prodConfigPath, "utf-8"));
}

const extensionId =
  extensionIdArg ??
  (typeof existingConfig.extensionId === "string" && existingConfig.extensionId
    ? existingConfig.extensionId
    : "REPLACE_WITH_CWS_EXTENSION_ID");

const updateManifestUrl =
  updateManifestUrlArg ??
  (typeof existingConfig.updateManifestUrl === "string" && existingConfig.updateManifestUrl
    ? existingConfig.updateManifestUrl
    : DEFAULT_UPDATE_MANIFEST_URL);

const publicConfig = {
  iwaBundleId,
  iwaOrigin,
  extensionId,
  extensionPublicKey: "",
  updateManifestUrl,
};

fs.writeFileSync(prodConfigPath, JSON.stringify(publicConfig, null, 2) + "\n", "utf-8");

console.log("Wrote public production IDs to config/prod.json:");
console.log(`  iwaBundleId:       ${iwaBundleId}`);
console.log(`  iwaOrigin:         ${iwaOrigin}`);
console.log(`  extensionId:       ${extensionId}`);
console.log(`  updateManifestUrl: ${updateManifestUrl}`);

if (generatedNewKey) {
  console.log("");
  console.log("IMPORTANT: Back up secrets/prod-iwa-ed25519.pem to secure offline storage.");
  console.log("This key permanently defines the production IWA identity (isolated-app:// origin).");
}
if (!isValidExtensionId(extensionId)) {
  console.log("");
  console.log("Next step for Chrome Web Store bootstrap:");
  console.log("  1. Run: npm run build:cws");
  console.log("  2. Upload packages/extension/tsproxy-cws.zip as a draft item in the CWS Developer Dashboard.");
  console.log("  3. Copy the assigned 32-character Extension ID and run:");
  console.log("     npm run gen:prod-keys -- --extension-id <cws-extension-id>");
}
