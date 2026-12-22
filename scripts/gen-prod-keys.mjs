import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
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
const extKeyPath = path.join(secretsDir, "prod-ext-rsa.pem");
const extPubKeyPath = path.join(secretsDir, "prod-ext-rsa.pub.pem");
const prodConfigPath = path.join(configDir, "prod.json");

function promptMuted(promptText) {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    const origWrite = rl._writeToOutput.bind(rl);
    let muted = false;
    rl._writeToOutput = (str) => {
      if (muted) {
        if (str === "\n" || str === "\r\n" || str === "\r") {
          origWrite(str);
        }
        return;
      }
      origWrite(str);
    };
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(answer);
    });
    muted = true;
    rl.on("SIGINT", () => {
      rl.close();
      reject(new Error("Passphrase prompt aborted"));
    });
  });
}

async function resolveKeyPassphrase(envVar, label, encryptRequested) {
  const fromEnv = process.env[envVar];
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  if (!encryptRequested) {
    return undefined;
  }
  if (!process.stdin.isTTY) {
    throw new Error(`--encrypt requested, but ${envVar} is not set and stdin is not a TTY.`);
  }
  const pass = await promptMuted(`Enter new passphrase for ${label}: `);
  if (!pass) {
    throw new Error(`Passphrase for ${label} cannot be empty.`);
  }
  return pass;
}

function parseArgs(argv) {
  let extensionIdArg;
  let updateManifestUrlArg;
  let encrypt = false;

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
    } else if (arg === "--encrypt") {
      encrypt = true;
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

  return { extensionIdArg, updateManifestUrlArg, encrypt };
}

const { extensionIdArg, updateManifestUrlArg, encrypt } = parseArgs(process.argv.slice(2));

fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
fs.chmodSync(secretsDir, 0o700);
fs.mkdirSync(configDir, { recursive: true });

// 1. Production IWA Ed25519 signing key (strictly idempotent)
let iwaPassphrase = process.env.IWA_SIGNING_KEY_PASSPHRASE;
let generatedNewIwaKey = false;
if (!fs.existsSync(iwaKeyPath)) {
  iwaPassphrase = await resolveKeyPassphrase(
    "IWA_SIGNING_KEY_PASSPHRASE",
    "secrets/prod-iwa-ed25519.pem",
    encrypt
  );
  const { privateKey } = crypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: {
      type: "pkcs8",
      format: "pem",
      ...(iwaPassphrase ? { cipher: "aes-256-cbc", passphrase: iwaPassphrase } : {}),
    },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  fs.writeFileSync(iwaKeyPath, privateKey, { mode: 0o600 });
  generatedNewIwaKey = true;
  console.log(
    `Generated new ${iwaPassphrase ? "encrypted " : ""}production IWA Ed25519 key in secrets/prod-iwa-ed25519.pem (mode 0600)`
  );
} else {
  fs.chmodSync(iwaKeyPath, 0o600);
  console.log("Using existing production IWA Ed25519 key at secrets/prod-iwa-ed25519.pem");
}

// 2. Production CWS Verified CRX3 Upload RSA-2048 key (strictly idempotent)
let extPassphrase = process.env.CRX_SIGNING_KEY_PASSPHRASE;
let generatedNewExtKey = false;
if (!fs.existsSync(extKeyPath)) {
  extPassphrase = await resolveKeyPassphrase(
    "CRX_SIGNING_KEY_PASSPHRASE",
    "secrets/prod-ext-rsa.pem",
    encrypt
  );
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: {
      type: "pkcs8",
      format: "pem",
      ...(extPassphrase ? { cipher: "aes-256-cbc", passphrase: extPassphrase } : {}),
    },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  fs.writeFileSync(extKeyPath, privateKey, { mode: 0o600 });
  generatedNewExtKey = true;
  console.log(
    `Generated new ${extPassphrase ? "encrypted " : ""}production CRX3 RSA-2048 key in secrets/prod-ext-rsa.pem (mode 0600)`
  );
} else {
  fs.chmodSync(extKeyPath, 0o600);
  console.log("Using existing production CRX3 RSA-2048 key at secrets/prod-ext-rsa.pem");
}

const extPrivPem = fs.readFileSync(extKeyPath, "utf-8");
const extPrivObj = crypto.createPrivateKey({
  key: extPrivPem,
  format: "pem",
  passphrase: extPassphrase,
});
const extPubPem = crypto.createPublicKey(extPrivObj).export({ type: "spki", format: "pem" }).toString();
fs.writeFileSync(extPubKeyPath, extPubPem, { mode: 0o644 });

const iwaPem = fs.readFileSync(iwaKeyPath, "utf-8");
const parsedIwaKey = wbnSign.parsePemKey(iwaPem, iwaPassphrase);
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
console.log(`  crxPublicKeyFile:  secrets/prod-ext-rsa.pub.pem`);

if (generatedNewIwaKey || generatedNewExtKey) {
  console.log("");
  console.log("IMPORTANT: Back up BOTH private keys to secure offline storage (NOT Google Drive):");
  console.log("  - secrets/prod-iwa-ed25519.pem (permanent IWA identity)");
  console.log("  - secrets/prod-ext-rsa.pem     (CWS Verified CRX3 upload signing key)");
}

console.log("");
console.log("CWS Verified CRX Uploads public key (paste into Package -> Verified CRX Uploads -> Opt in):");
console.log(extPubPem.trim());

if (!isValidExtensionId(extensionId)) {
  console.log("");
  console.log("Next step for Chrome Web Store bootstrap:");
  console.log("  1. Run: npm run build:cws");
  console.log("  2. Upload packages/extension/tsproxy-cws.zip as a draft item in the CWS Developer Dashboard.");
  console.log("  3. Copy the assigned 32-character Extension ID and run:");
  console.log("     npm run gen:prod-keys -- --extension-id <cws-extension-id>");
}
