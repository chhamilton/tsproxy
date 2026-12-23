import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as wbnSign from "wbn-sign";
import { isValidExtensionId } from "./lib/build-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const secretsDir = path.join(rootDir, "secrets");
const configDir = path.join(rootDir, "config");

const iwaKeyPath = path.join(secretsDir, "dev-iwa-ed25519.pem");
const extKeyPath = path.join(secretsDir, "dev-ext-rsa.pem");
const devConfigPath = path.join(configDir, "dev.json");

fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
fs.chmodSync(secretsDir, 0o700);
fs.mkdirSync(configDir, { recursive: true });

if (!fs.existsSync(iwaKeyPath)) {
  const { privateKey } = crypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  fs.writeFileSync(iwaKeyPath, privateKey, { mode: 0o600 });
  console.log("Generated new dev IWA Ed25519 key in secrets/dev-iwa-ed25519.pem");
} else {
  fs.chmodSync(iwaKeyPath, 0o600);
}

if (!fs.existsSync(extKeyPath)) {
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  fs.writeFileSync(extKeyPath, privateKey, { mode: 0o600 });
  console.log("Generated new dev Extension RSA-2048 key in secrets/dev-ext-rsa.pem");
} else {
  fs.chmodSync(extKeyPath, 0o600);
}

// Derive public IWA Bundle ID using wbn-sign
const iwaPem = fs.readFileSync(iwaKeyPath, "utf-8");
const parsedIwaKey = wbnSign.parsePemKey(iwaPem);
const webBundleId = new wbnSign.WebBundleId(parsedIwaKey);
const iwaBundleId = webBundleId.serialize();
const iwaOrigin = `isolated-app://${iwaBundleId}`;

// Derive Chrome Extension public key ("key" field) and 32-char [a-p] Extension ID
const extPem = fs.readFileSync(extKeyPath, "utf-8");
const extPubSpkiDer = crypto.createPublicKey(extPem).export({ type: "spki", format: "der" });
const extensionPublicKey = extPubSpkiDer.toString("base64");
const sha256 = crypto.createHash("sha256").update(extPubSpkiDer).digest();
const alphabet = "abcdefghijklmnop";
let extensionId = "";
for (let i = 0; i < 16; i++) {
  const b = sha256[i];
  extensionId += alphabet[(b >> 4) & 0xf] + alphabet[b & 0xf];
}

if (!isValidExtensionId(extensionId)) {
  throw new Error(`Derived invalid Chrome extensionId: ${extensionId}`);
}

const publicConfig = {
  iwaBundleId,
  iwaOrigin,
  extensionId,
  extensionPublicKey,
};

fs.writeFileSync(devConfigPath, JSON.stringify(publicConfig, null, 2) + "\n", "utf-8");
console.log("Wrote public IDs to config/dev.json:");
console.log(`  iwaBundleId: ${iwaBundleId}`);
console.log(`  iwaOrigin:   ${iwaOrigin}`);
console.log(`  extensionId: ${extensionId}`);
