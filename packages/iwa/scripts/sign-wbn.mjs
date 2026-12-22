import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import * as wbn from "wbn";
import * as wbnSign from "wbn-sign";

export const IWA_CSP = [
  "base-uri 'none'",
  "default-src 'self'",
  "object-src 'none'",
  "frame-src 'none'",
  "connect-src 'self' https: wss:",
  "script-src 'self' 'wasm-unsafe-eval'",
  "img-src 'self'",
  "media-src 'none'",
  "font-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "worker-src 'self'",
  "require-trusted-types-for 'script'",
  "trusted-types tsproxy-worker",
].join("; ");

export function validateUnsignedBundle(unsignedBytes, expectedOriginWithSlash, opts = {}) {
  const { expectedVersion, expectedUpdateManifestUrl } = opts;
  const parsed = new wbn.Bundle(unsignedBytes);

  if (!expectedOriginWithSlash.startsWith("isolated-app://") || !expectedOriginWithSlash.endsWith("/")) {
    throw new Error(`Invalid expected origin "${expectedOriginWithSlash}"; expected isolated-app://<id>/`);
  }

  const requiredPaths = [
    "",
    ".well-known/manifest.webmanifest",
    "workers/clock-worker.js",
    "workers/engine-worker.js",
    "wasm/tsproxy.wasm.gz",
  ];
  for (const rel of requiredPaths) {
    const url = `${expectedOriginWithSlash}${rel}`;
    if (!parsed.urls.includes(url)) {
      throw new Error(`Bundle missing required exchange: ${url}`);
    }
  }

  const forbiddenUncompressedWasm = `${expectedOriginWithSlash}wasm/tsproxy.wasm`;
  if (parsed.urls.includes(forbiddenUncompressedWasm)) {
    throw new Error(`Bundle unexpectedly contains uncompressed ${forbiddenUncompressedWasm}`);
  }

  for (const u of parsed.urls) {
    if (!u.startsWith(expectedOriginWithSlash)) {
      throw new Error(`Bundle exchange URL "${u}" does not match expected origin "${expectedOriginWithSlash}"`);
    }
    if (u.endsWith(".ts") || u.endsWith(".tsx")) {
      throw new Error(`Uncompiled TypeScript file found in bundle: ${u}`);
    }
    if (expectedUpdateManifestUrl && u.endsWith(".map")) {
      throw new Error(`Sourcemap file is forbidden in production bundle: ${u}`);
    }
    const afterScheme = u.slice("isolated-app://".length);
    if (afterScheme.includes("//")) {
      throw new Error(`Bundle exchange URL contains invalid double-slash: ${u}`);
    }
  }

  const manifestUrl = `${expectedOriginWithSlash}.well-known/manifest.webmanifest`;
  const manifestResp = parsed.getResponse(manifestUrl);
  const manifest = JSON.parse(Buffer.from(manifestResp.body).toString("utf-8"));

  if (expectedVersion !== undefined && manifest.version !== expectedVersion) {
    throw new Error(
      `Bundle manifest version mismatch: got "${manifest.version}", expected "${expectedVersion}"`
    );
  }
  if (
    expectedUpdateManifestUrl !== undefined &&
    (manifest.update_manifest_url ?? "") !== expectedUpdateManifestUrl
  ) {
    throw new Error(
      `Bundle manifest update_manifest_url mismatch: got "${manifest.update_manifest_url ?? ""}", expected "${expectedUpdateManifestUrl}"`
    );
  }

  return {
    urls: parsed.urls,
    manifestVersion: typeof manifest.version === "string" ? manifest.version : "",
    updateManifestUrl:
      typeof manifest.update_manifest_url === "string" ? manifest.update_manifest_url : "",
  };
}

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

export async function readPrivateKeyFromPem(keyPath, explicitPassphrase) {
  if (!fs.existsSync(keyPath)) {
    throw new Error(`Missing IWA signing key at ${keyPath}.`);
  }
  const pem = fs.readFileSync(keyPath, "utf-8");
  let passphrase = explicitPassphrase ?? process.env.IWA_SIGNING_KEY_PASSPHRASE;

  if (passphrase === undefined && pem.includes("ENCRYPTED")) {
    if (process.stdin.isTTY) {
      passphrase = await promptMuted(`Enter passphrase for ${keyPath}: `);
    } else {
      throw new Error(
        `Signing key ${keyPath} is encrypted; set IWA_SIGNING_KEY_PASSPHRASE or run interactively.`
      );
    }
  }

  const privateKey = wbnSign.parsePemKey(pem, passphrase);
  const webBundleId = new wbnSign.WebBundleId(privateKey);
  const bundleIdStr = webBundleId.serialize();
  const baseOriginWithSlash = webBundleId.serializeWithIsolatedWebAppOrigin();
  return { privateKey, bundleIdStr, baseOriginWithSlash };
}

export async function signUnsignedWbn({
  inputPath,
  outputPath,
  keyPath,
  passphrase,
  parsedKey,
  expectedVersion,
  expectedUpdateManifestUrl,
}) {
  const { privateKey, bundleIdStr, baseOriginWithSlash } =
    parsedKey ?? (await readPrivateKeyFromPem(keyPath, passphrase));

  const unsignedBytes = fs.readFileSync(inputPath);
  const validated = validateUnsignedBundle(unsignedBytes, baseOriginWithSlash, {
    expectedVersion,
    expectedUpdateManifestUrl,
  });

  const signedWebBundle = await wbnSign.SignedWebBundle.fromWebBundle(unsignedBytes, [
    new wbnSign.NodeCryptoSigningStrategy(privateKey),
  ]);
  const signedBytes = signedWebBundle.getSignedWebBundleBytes();

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, signedBytes);

  // Re-verify signed bundle integrity block and signatures from disk
  const verified = wbnSign.SignedWebBundle.fromBytes(fs.readFileSync(outputPath));
  const sigResults = verified.validateSignatures();
  if (verified.getWebBundleId() !== bundleIdStr) {
    throw new Error(`Signed bundle ID mismatch: ${verified.getWebBundleId()} !== ${bundleIdStr}`);
  }
  if (sigResults.length === 0 || !sigResults.every((r) => r.status === "success" && r.isValid)) {
    throw new Error(`Signed bundle signature verification failed: ${JSON.stringify(sigResults)}`);
  }

  const sha256 = crypto.createHash("sha256").update(signedBytes).digest("hex");
  return {
    outputPath,
    bundleIdStr,
    byteLength: signedBytes.byteLength,
    sha256,
    exchangeCount: validated.urls.length,
    manifestVersion: validated.manifestVersion,
    updateManifestUrl: validated.updateManifestUrl,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  const takeValue = (flag, idx) => {
    const val = argv[idx + 1];
    if (idx + 1 >= argv.length || !val || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--in") {
      opts.inputPath = takeValue(arg, i++);
    } else if (arg === "--out") {
      opts.outputPath = takeValue(arg, i++);
    } else if (arg === "--key") {
      opts.keyPath = takeValue(arg, i++);
    } else if (arg === "--version") {
      opts.expectedVersion = takeValue(arg, i++);
    } else if (arg === "--update-manifest-url") {
      opts.expectedUpdateManifestUrl = takeValue(arg, i++);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.inputPath || !opts.outputPath || !opts.keyPath) {
    throw new Error(
      "Usage: node packages/iwa/scripts/sign-wbn.mjs --in <file.wbn> --out <file.swbn> --key <key.pem> [--version X.Y.Z] [--update-manifest-url https://...]"
    );
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = await signUnsignedWbn({
    inputPath: path.resolve(opts.inputPath),
    outputPath: path.resolve(opts.outputPath),
    keyPath: path.resolve(opts.keyPath),
    expectedVersion: opts.expectedVersion,
    expectedUpdateManifestUrl: opts.expectedUpdateManifestUrl,
  });
  const mb = (result.byteLength / (1024 * 1024)).toFixed(2);
  console.log(`Signed & verified ${result.outputPath} (${mb} MB)`);
  console.log(`  Version:       ${result.manifestVersion}`);
  console.log(`  Web Bundle ID: ${result.bundleIdStr}`);
  console.log(`  Exchanges:     ${result.exchangeCount}`);
  console.log(`  SHA-256:       ${result.sha256}`);
}
