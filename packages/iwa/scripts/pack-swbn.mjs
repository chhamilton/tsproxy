import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as wbn from "wbn";
import * as wbnSign from "wbn-sign";
import { loadBuildConfig, readAppVersion } from "../../../scripts/lib/build-config.mjs";
import { readPrivateKeyFromPem, validateUnsignedBundle } from "./sign-wbn.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const iwaDir = path.resolve(__dirname, "..");
const rootDir = path.resolve(iwaDir, "../..");
const envMode = process.env.TSPROXY_ENV === "prod" ? "prod" : "dev";
const unsignedOnly =
  process.argv.includes("--unsigned") || process.env.IWA_UNSIGNED === "1";

const buildConfig = loadBuildConfig(rootDir, envMode, {
  requireExtensionId: true,
  requireUpdateManifestUrl: envMode === "prod",
});
const appVersion = readAppVersion(rootDir);

const bundleIdStr = buildConfig.iwaBundleId;
const baseOriginWithSlash = `${buildConfig.iwaOrigin}/`; // isolated-app://<id>/

const distWebDir = path.join(iwaDir, "dist-web");
const distOutDir = path.join(iwaDir, "dist");
fs.mkdirSync(distOutDir, { recursive: true });

const IWA_CSP = [
  "base-uri 'none'",
  "default-src 'self'",
  "object-src 'none'",
  "frame-src 'self' https: blob: data:",
  "connect-src 'self' https: wss:",
  "script-src 'self' 'wasm-unsafe-eval'",
  "img-src 'self' https: blob: data:",
  "media-src 'self' https: blob: data:",
  "font-src 'self' blob: data:",
  "style-src 'self' 'unsafe-inline'",
  "worker-src 'self' blob:",
  "require-trusted-types-for 'script'",
].join("; ");

const MIME_MAP = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".mjs", "application/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".webmanifest", "application/manifest+json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".wasm", "application/wasm"],
  [".gz", "application/gzip"],
  [".map", "application/json; charset=utf-8"],
]);

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP.get(ext) ?? "application/octet-stream";
}

function collectFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

const builder = new wbn.BundleBuilder(); // modern 'b2' format (no setPrimaryURL)
const files = collectFiles(distWebDir).sort();

for (const fullPath of files) {
  const relPosix = path.relative(distWebDir, fullPath).split(path.sep).join("/");
  if (relPosix.endsWith(".ts") || relPosix.endsWith(".tsx")) {
    throw new Error(`Uncompiled TypeScript file found in dist-web: ${relPosix}`);
  }
  const exchangePath = relPosix === "index.html" ? "" : relPosix;
  const exchangeUrl = new URL(exchangePath, baseOriginWithSlash).toString();
  let body = fs.readFileSync(fullPath);
  if (relPosix === ".well-known/manifest.webmanifest") {
    const manifest = JSON.parse(body.toString("utf-8"));
    manifest.version = appVersion;
    if (envMode === "prod" && buildConfig.updateManifestUrl) {
      manifest.update_manifest_url = buildConfig.updateManifestUrl;
    } else {
      delete manifest.update_manifest_url;
    }
    body = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf-8");
  }

  builder.addExchange(
    exchangeUrl,
    200,
    {
      "Content-Type": contentTypeFor(fullPath),
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": IWA_CSP,
    },
    body
  );
}

const unsignedBundle = builder.createBundle();
const expectedUpdateManifestUrl =
  envMode === "prod" ? buildConfig.updateManifestUrl : "";
const validated = validateUnsignedBundle(unsignedBundle, baseOriginWithSlash, {
  expectedVersion: appVersion,
  expectedUpdateManifestUrl,
});

if (unsignedOnly) {
  const outName = envMode === "prod" ? `tsproxy-${appVersion}.wbn` : "tsproxy-dev.wbn";
  const outFile = path.join(distOutDir, outName);
  fs.writeFileSync(outFile, unsignedBundle);
  const wbnMB = (unsignedBundle.byteLength / (1024 * 1024)).toFixed(2);
  const sha256 = crypto.createHash("sha256").update(unsignedBundle).digest("hex");
  console.log(`Built & validated unsigned Web Bundle: ${outFile} (${wbnMB} MB)`);
  console.log(`  Version:       ${appVersion}`);
  console.log(`  Web Bundle ID: ${bundleIdStr}`);
  if (expectedUpdateManifestUrl) {
    console.log(`  Update URL:    ${expectedUpdateManifestUrl}`);
  }
  console.log(`  SHA-256:       ${sha256}`);
  console.log(`  Exchanges (${validated.urls.length}):`);
  for (const u of validated.urls) {
    console.log(`    - ${u}`);
  }
  process.exit(0);
}

const defaultKeyPath = path.join(
  rootDir,
  "secrets",
  envMode === "prod" ? "prod-iwa-ed25519.pem" : "dev-iwa-ed25519.pem"
);
const keyPath = process.env.IWA_SIGNING_KEY_PATH || defaultKeyPath;
if (!fs.existsSync(keyPath)) {
  const hint = envMode === "prod" ? "npm run gen:prod-keys" : "npm run gen:dev-keys";
  throw new Error(`Missing IWA signing key at ${keyPath}. Run '${hint}' first.`);
}

const { privateKey, bundleIdStr: keyBundleId } = await readPrivateKeyFromPem(
  keyPath,
  process.env.IWA_SIGNING_KEY_PASSPHRASE
);
if (keyBundleId !== bundleIdStr) {
  throw new Error(
    `Signing key Web Bundle ID (${keyBundleId}) does not match config/${envMode}.json (${bundleIdStr}).`
  );
}

const signedWebBundle = await wbnSign.SignedWebBundle.fromWebBundle(unsignedBundle, [
  new wbnSign.NodeCryptoSigningStrategy(privateKey),
]);
const signedBytes = signedWebBundle.getSignedWebBundleBytes();

const outName = envMode === "prod" ? `tsproxy-${appVersion}.swbn` : "tsproxy-dev.swbn";
const outFile = path.join(distOutDir, outName);
fs.writeFileSync(outFile, signedBytes);

// Re-verify signed bundle integrity block and signatures
const verified = wbnSign.SignedWebBundle.fromBytes(fs.readFileSync(outFile));
const sigResults = verified.validateSignatures();
if (verified.getWebBundleId() !== bundleIdStr) {
  throw new Error(`Signed bundle ID mismatch: ${verified.getWebBundleId()} !== ${bundleIdStr}`);
}
if (sigResults.length === 0 || !sigResults.every((r) => r.status === "success" && r.isValid)) {
  throw new Error(`Signed bundle signature verification failed: ${JSON.stringify(sigResults)}`);
}

const swbnMB = (signedBytes.byteLength / (1024 * 1024)).toFixed(2);
console.log(`Built & verified Signed Web Bundle: ${outFile} (${swbnMB} MB)`);
console.log(`  Version:       ${appVersion}`);
console.log(`  Web Bundle ID: ${bundleIdStr}`);
if (expectedUpdateManifestUrl) {
  console.log(`  Update URL:    ${expectedUpdateManifestUrl}`);
}
console.log(`  Exchanges (${validated.urls.length}):`);
for (const u of validated.urls) {
  console.log(`    - ${u}`);
}
