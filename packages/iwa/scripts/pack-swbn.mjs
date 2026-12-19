import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as wbn from "wbn";
import * as wbnSign from "wbn-sign";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const iwaDir = path.resolve(__dirname, "..");
const rootDir = path.resolve(iwaDir, "../..");
const envMode = process.env.TSPROXY_ENV === "prod" ? "prod" : "dev";

const defaultKeyPath = path.join(
  rootDir,
  "secrets",
  envMode === "prod" ? "prod-iwa-ed25519.pem" : "dev-iwa-ed25519.pem"
);
const keyPath = process.env.IWA_SIGNING_KEY_PATH || defaultKeyPath;
if (!fs.existsSync(keyPath)) {
  throw new Error(`Missing IWA signing key at ${keyPath}. Run 'npm run gen:dev-keys' first.`);
}

const versionPath = path.join(rootDir, "VERSION");
const appVersion = fs.readFileSync(versionPath, "utf-8").trim();
if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(appVersion)) {
  throw new Error(`Invalid VERSION "${appVersion}" in ${versionPath}`);
}

const distWebDir = path.join(iwaDir, "dist-web");
const distOutDir = path.join(iwaDir, "dist");
fs.mkdirSync(distOutDir, { recursive: true });

const privateKeyPem = fs.readFileSync(keyPath, "utf-8");
const privateKey = wbnSign.parsePemKey(privateKeyPem, process.env.IWA_SIGNING_KEY_PASSPHRASE);
const webBundleId = new wbnSign.WebBundleId(privateKey);
const bundleIdStr = webBundleId.serialize();
const baseOriginWithSlash = webBundleId.serializeWithIsolatedWebAppOrigin(); // isolated-app://<id>/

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
const parsedUnsigned = new wbn.Bundle(unsignedBundle);

if (!parsedUnsigned.urls.includes(baseOriginWithSlash)) {
  throw new Error(`Bundle missing root exchange ${baseOriginWithSlash}`);
}
if (!parsedUnsigned.urls.includes(`${baseOriginWithSlash}.well-known/manifest.webmanifest`)) {
  throw new Error("Bundle missing /.well-known/manifest.webmanifest");
}
if (!parsedUnsigned.urls.includes(`${baseOriginWithSlash}workers/clock-worker.js`)) {
  throw new Error("Bundle missing /workers/clock-worker.js");
}
if (!parsedUnsigned.urls.includes(`${baseOriginWithSlash}workers/engine-worker.js`)) {
  throw new Error("Bundle missing /workers/engine-worker.js");
}
if (!parsedUnsigned.urls.includes(`${baseOriginWithSlash}wasm/tsproxy.wasm.gz`)) {
  throw new Error("Bundle missing /wasm/tsproxy.wasm.gz");
}
if (parsedUnsigned.urls.includes(`${baseOriginWithSlash}wasm/tsproxy.wasm`)) {
  throw new Error("Bundle unexpectedly contains uncompressed /wasm/tsproxy.wasm");
}
for (const u of parsedUnsigned.urls) {
  const afterScheme = u.slice("isolated-app://".length);
  if (afterScheme.includes("//")) {
    throw new Error(`Bundle exchange URL contains invalid double-slash: ${u}`);
  }
}

const signedWebBundle = await wbnSign.SignedWebBundle.fromWebBundle(unsignedBundle, [
  new wbnSign.NodeCryptoSigningStrategy(privateKey),
]);
const signedBytes = signedWebBundle.getSignedWebBundleBytes();

const outFile = path.join(distOutDir, envMode === "prod" ? "tsproxy.swbn" : "tsproxy-dev.swbn");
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
console.log(`  Version: ${appVersion}`);
console.log(`  Web Bundle ID: ${bundleIdStr}`);
console.log(`  Exchanges (${parsedUnsigned.urls.length}):`);
for (const u of parsedUnsigned.urls) {
  console.log(`    - ${u}`);
}
