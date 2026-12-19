import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distCwsDir = path.join(rootDir, "packages/extension/dist-cws");
const outZip = path.join(rootDir, "packages/extension/tsproxy-cws.zip");

if (!fs.existsSync(distCwsDir)) {
  throw new Error(`Missing ${distCwsDir}; run extension build:cws first`);
}

const manifest = JSON.parse(fs.readFileSync(path.join(distCwsDir, "manifest.json"), "utf-8"));
if ("key" in manifest) {
  throw new Error("CWS manifest.json must NOT contain a 'key' property");
}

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
