import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isValidChromeVersion, loadBuildConfig, readAppVersion } from "./lib/build-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: rootDir,
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf-8",
  });
}

function parseArgs(argv) {
  let version = "";
  let push = false;
  let dryRun = false;

  for (const arg of argv) {
    if (arg === "--push") {
      push = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (!arg.startsWith("-")) {
      if (version) {
        throw new Error(`Unexpected extra argument: ${arg}`);
      }
      version = arg.replace(/^v/, "");
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  if (!isValidChromeVersion(version)) {
    throw new Error(
      "Usage: npm run release:bump -- <X.Y.Z> [--push] [--dry-run]"
    );
  }
  return { version, push, dryRun };
}

const { version, push, dryRun } = parseArgs(process.argv.slice(2));
const currentVersion = readAppVersion(rootDir);
if (version === currentVersion) {
  throw new Error(`VERSION is already ${currentVersion}; choose a new release version.`);
}

const tag = `v${version}`;

// Ensure prod config is complete before cutting a release tag
loadBuildConfig(rootDir, "prod", {
  requireExtensionId: true,
  requireUpdateManifestUrl: true,
});

// Ensure clean working tree on main
const statusOut = run("git", ["status", "--porcelain"], { capture: true }).trim();
if (statusOut) {
  throw new Error(`Working tree is not clean. Commit or stash changes first:\n${statusOut}`);
}

const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { capture: true }).trim();
if (branch !== "main") {
  throw new Error(`Release tags must be cut from 'main' (currently on '${branch}').`);
}

// Ensure tag does not exist locally or on origin
try {
  run("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], { capture: true });
  throw new Error(`Tag ${tag} already exists locally.`);
} catch (err) {
  if (err.message.includes("already exists locally")) {
    throw err;
  }
}

const remoteTag = run("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], {
  capture: true,
}).trim();
if (remoteTag) {
  throw new Error(`Tag ${tag} already exists on origin.`);
}

if (dryRun) {
  console.log("[preflight] Verify docs/release-preflight.md (IWA/extension version-shear & backwards compatibility).");
  console.log(`[dry-run] Would bump VERSION ${currentVersion} -> ${version}`);
  console.log("[dry-run] Would run: npm run sync:version, npm run typecheck, npm test");
  console.log(`[dry-run] Would commit "Release ${tag}" and create annotated tag ${tag}`);
  if (push) {
    console.log(`[dry-run] Would push: git push origin main ${tag}`);
  } else {
    console.log(`[dry-run] Would print push command: git push origin main ${tag}`);
  }
  process.exit(0);
}

console.log("[preflight] Reminder: verify docs/release-preflight.md (IWA/extension version-shear & backwards compatibility) before publishing.");
fs.writeFileSync(path.join(rootDir, "VERSION"), `${version}\n`, "utf-8");
run("npm", ["run", "sync:version"]);
run("npm", ["run", "typecheck"]);
run("npm", ["test"]);

const trackedVersionFiles = [
  "VERSION",
  "package.json",
  "package-lock.json",
  "packages/shared/package.json",
  "packages/iwa/package.json",
  "packages/extension/package.json",
  "packages/iwa/public/.well-known/manifest.webmanifest",
];
run("git", ["add", ...trackedVersionFiles]);
run("git", ["commit", "-m", `Release ${tag}`]);
run("git", ["tag", "-a", tag, "-m", `Release ${tag}`]);

if (push) {
  run("git", ["push", "origin", "main", tag]);
  console.log(`\nPushed main and tag ${tag}.`);
  console.log("Wait for the Release Draft workflow to finish, then run:");
  console.log(`  npm run release:sign -- ${tag}`);
} else {
  console.log(`\nCreated commit and annotated tag ${tag} locally.`);
  console.log("Push to trigger the Release Draft workflow:");
  console.log(`  git push origin main ${tag}`);
}
