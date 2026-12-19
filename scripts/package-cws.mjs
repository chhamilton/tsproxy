import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isValidIwaBundleId, readAppVersion } from "./lib/build-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distCwsDir = path.join(rootDir, "packages/extension/dist-cws");

let outZip = path.join(rootDir, "packages/extension/tsproxy-cws.zip");
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out") {
    const val = args[++i];
    if (!val) {
      throw new Error("--out requires a file path");
    }
    outZip = path.resolve(val);
  } else if (args[i].startsWith("--out=")) {
    outZip = path.resolve(args[i].slice("--out=".length));
  } else {
    throw new Error(`Unknown argument: ${args[i]}`);
  }
}

if (!fs.existsSync(distCwsDir)) {
  throw new Error(`Missing ${distCwsDir}; run extension build:cws first`);
}

const appVersion = readAppVersion(rootDir);
const manifest = JSON.parse(fs.readFileSync(path.join(distCwsDir, "manifest.json"), "utf-8"));
if ("key" in manifest) {
  throw new Error("CWS manifest.json must NOT contain a 'key' property");
}
if (manifest.version !== appVersion) {
  throw new Error(
    `CWS manifest.json version mismatch: got "${manifest.version}", expected VERSION="${appVersion}"`
  );
}
const matches = manifest.externally_connectable?.matches;
if (!Array.isArray(matches) || matches.length === 0) {
  throw new Error("CWS manifest.json missing externally_connectable.matches");
}
for (const pattern of matches) {
  if (typeof pattern !== "string" || pattern.includes("REPLACE_WITH")) {
    throw new Error(`CWS manifest.json contains invalid externally_connectable match: ${pattern}`);
  }
  const m = pattern.match(/^isolated-app:\/\/([^/]+)\/\*$/);
  if (!m || !isValidIwaBundleId(m[1])) {
    throw new Error(
      `CWS manifest.json externally_connectable match is not a valid IWA origin pattern: ${pattern}`
    );
  }
}

fs.mkdirSync(path.dirname(outZip), { recursive: true });
if (fs.existsSync(outZip)) {
  fs.unlinkSync(outZip);
}

try {
  execFileSync("zip", ["-r", outZip, "."], { cwd: distCwsDir, stdio: "inherit" });
  console.log(`Created Chrome Web Store archive at ${outZip}`);
} catch {
  // Fallback using python3 zipfile if zip CLI is absent
  execFileSync(
    "python3",
    [
      "-c",
      `import os, zipfile, sys
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as zf:
  for root, _, files in os.walk(src):
    for f in files:
      full = os.path.join(root, f)
      zf.write(full, os.path.relpath(full, src))`,
      distCwsDir,
      outZip,
    ],
    { stdio: "inherit" }
  );
  console.log(`Created Chrome Web Store archive via python3 at ${outZip}`);
}
