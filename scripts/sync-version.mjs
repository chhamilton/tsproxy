import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const versionPath = path.join(rootDir, "VERSION");

const version = fs.readFileSync(versionPath, "utf-8").trim();
if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(version)) {
  throw new Error(
    `Invalid VERSION "${version}" in ${versionPath}; expected Chrome numeric format X.Y.Z`
  );
}

const jsonTargets = [
  "package.json",
  "packages/shared/package.json",
  "packages/iwa/package.json",
  "packages/extension/package.json",
  "packages/iwa/public/.well-known/manifest.webmanifest",
];

let changedCount = 0;
for (const rel of jsonTargets) {
  const full = path.join(rootDir, rel);
  const parsed = JSON.parse(fs.readFileSync(full, "utf-8"));
  if (parsed.version !== version) {
    parsed.version = version;
    fs.writeFileSync(full, JSON.stringify(parsed, null, 2) + "\n", "utf-8");
    changedCount += 1;
  }
}

const lockPath = path.join(rootDir, "package-lock.json");
if (fs.existsSync(lockPath)) {
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
  let lockChanged = false;
  if (lock.version !== version) {
    lock.version = version;
    lockChanged = true;
  }
  const lockWorkspaceKeys = ["", "packages/shared", "packages/iwa", "packages/extension"];
  for (const key of lockWorkspaceKeys) {
    const entry = lock.packages?.[key];
    if (entry && entry.version !== version) {
      entry.version = version;
      lockChanged = true;
    }
  }
  if (lockChanged) {
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n", "utf-8");
    changedCount += 1;
  }
}

console.log(`Synced VERSION=${version} (${changedCount} file(s) updated)`);
