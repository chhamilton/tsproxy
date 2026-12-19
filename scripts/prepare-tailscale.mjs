import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const patchDir = path.join(rootDir, "patches/tailscale");
const manifestPath = path.join(patchDir, "tailscale.json");
const targetDir = path.join(rootDir, "packages/iwa-wasm/.tailscale-src");
const stampPath = path.join(targetDir, ".tsproxy-patch-stamp");

const force = process.argv.includes("--force");

function git(args, cwd = targetDir, opts = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: opts.stdio ?? "pipe",
  });
}

function loadManifest() {
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing Tailscale patch manifest: ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  if (!manifest || typeof manifest !== "object") {
    throw new Error("Tailscale patch manifest must be a JSON object");
  }
  if (typeof manifest.repo !== "string" || manifest.repo.trim().length === 0) {
    throw new Error("Manifest 'repo' must be a non-empty string");
  }
  if (typeof manifest.ref !== "string" || !/^[0-9a-f]{40}$/.test(manifest.ref)) {
    throw new Error(`Manifest 'ref' must be a 40-char lowercase hex commit SHA, got: ${String(manifest.ref)}`);
  }
  if (!Array.isArray(manifest.patches) || manifest.patches.length === 0) {
    throw new Error("Manifest 'patches' must be a non-empty array of patch filenames");
  }

  const patchFiles = [];
  for (const name of manifest.patches) {
    if (typeof name !== "string" || name.length === 0 || path.basename(name) !== name) {
      throw new Error(`Invalid patch filename in manifest: ${String(name)}`);
    }
    const absPath = path.join(patchDir, name);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Patch file referenced by manifest does not exist: ${absPath}`);
    }
    patchFiles.push({ name, absPath, bytes: fs.readFileSync(absPath) });
  }

  return {
    repo: manifest.repo.trim(),
    ref: manifest.ref,
    version: typeof manifest.version === "string" ? manifest.version : "unknown",
    patchFiles,
  };
}

function computeStampHash(manifest) {
  const hash = crypto.createHash("sha256");
  hash.update(`repo:${manifest.repo}\n`);
  hash.update(`ref:${manifest.ref}\n`);
  for (const pf of manifest.patchFiles) {
    hash.update(`patch:${pf.name}:${pf.bytes.length}\n`);
    hash.update(pf.bytes);
    hash.update("\n");
  }
  return hash.digest("hex");
}

function hasUsableStamp(expectedHash) {
  if (
    !fs.existsSync(stampPath) ||
    !fs.existsSync(path.join(targetDir, "go.mod")) ||
    !fs.existsSync(path.join(targetDir, ".git"))
  ) {
    return false;
  }
  try {
    const stamp = JSON.parse(fs.readFileSync(stampPath, "utf-8"));
    return stamp?.stampHash === expectedHash;
  } catch {
    return false;
  }
}

function hasPinnedCommitLocally(ref) {
  if (!fs.existsSync(path.join(targetDir, ".git"))) {
    return false;
  }
  try {
    const resolved = git(["rev-parse", "--verify", `${ref}^{commit}`]).trim();
    return resolved === ref;
  } catch {
    return false;
  }
}

function main() {
  const manifest = loadManifest();
  const stampHash = computeStampHash(manifest);
  const shortRef = manifest.ref.slice(0, 12);

  if (!force && hasUsableStamp(stampHash)) {
    console.log(
      `Tailscale source ready (pinned ${shortRef}, ${manifest.patchFiles.length} patches applied)`
    );
    return;
  }

  if (hasPinnedCommitLocally(manifest.ref)) {
    console.log(`Resetting cached Tailscale checkout to ${shortRef} ...`);
    git(["checkout", "--detach", manifest.ref]);
    git(["reset", "--hard", manifest.ref]);
    git(["clean", "-fdx"]);
  } else {
    console.log(`Fetching pinned Tailscale ${manifest.version} (${shortRef}) from ${manifest.repo} ...`);
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });
    git(["init"], targetDir);
    git(["fetch", "--depth", "1", manifest.repo, manifest.ref], targetDir, { stdio: "inherit" });
    git(["checkout", "--detach", "FETCH_HEAD"], targetDir);
  }

  const headRef = git(["rev-parse", "HEAD"]).trim();
  if (headRef !== manifest.ref) {
    throw new Error(`Checked-out Tailscale HEAD mismatch: expected ${manifest.ref}, got ${headRef}`);
  }

  for (const pf of manifest.patchFiles) {
    console.log(`Applying patch ${pf.name} ...`);
    git(["apply", "--check", pf.absPath], targetDir);
    git(["apply", pf.absPath], targetDir);
  }

  const stamp = {
    repo: manifest.repo,
    ref: manifest.ref,
    version: manifest.version,
    patches: manifest.patchFiles.map((pf) => pf.name),
    stampHash,
    appliedAt: new Date().toISOString(),
  };
  fs.writeFileSync(stampPath, JSON.stringify(stamp, null, 2) + "\n", "utf-8");
  console.log(
    `Prepared Tailscale ${manifest.version} (${shortRef}) with ${manifest.patchFiles.length} patch(es) in ${path.relative(rootDir, targetDir)}`
  );
}

main();
