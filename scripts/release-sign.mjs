import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPrivateKeyFromPem, signUnsignedWbn } from "../packages/iwa/scripts/sign-wbn.mjs";
import { loadBuildConfig, readAppVersion } from "./lib/build-config.mjs";
import { signZipToCrx3 } from "./lib/crx3.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const DRAFT_NOTICE_PREFIX = "<!-- TSPROXY_UNSIGNED_DRAFT -->";

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: opts.cwd ?? rootDir,
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf-8",
  });
}

function sha256File(filePath) {
  const bytes = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function parseArgs(argv) {
  let tagArg = "";
  let localMode = false;
  let force = false;
  let dryRun = false;
  let skipCrx = false;

  for (const arg of argv) {
    if (arg === "--local") {
      localMode = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--skip-crx") {
      skipCrx = true;
    } else if (!arg.startsWith("-")) {
      if (tagArg) {
        throw new Error(`Unexpected extra argument: ${arg}`);
      }
      tagArg = arg;
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return { tagArg, localMode, force, dryRun, skipCrx };
}

function stripDraftNotice(body) {
  if (!body) {
    return "";
  }
  return body
    .replace(/<!-- TSPROXY_UNSIGNED_DRAFT -->[\s\S]*?<!-- \/TSPROXY_UNSIGNED_DRAFT -->\s*/g, "")
    .trim();
}

async function main() {
  const { tagArg, localMode, force, dryRun, skipCrx } = parseArgs(process.argv.slice(2));
  const rawVersion = tagArg ? tagArg.replace(/^v/, "") : readAppVersion(rootDir);
  if (!/^\d+\.\d+\.\d+(\.\d+)?$/.test(rawVersion)) {
    throw new Error(`Invalid release tag/version "${tagArg}"; expected vX.Y.Z`);
  }
  const version = rawVersion;
  const tag = `v${version}`;

  const prodCfg = loadBuildConfig(rootDir, "prod", {
    requireExtensionId: true,
    requireUpdateManifestUrl: true,
  });

  const iwaKeyPath =
    process.env.IWA_SIGNING_KEY_PATH || path.join(rootDir, "secrets", "prod-iwa-ed25519.pem");
  const parsedIwaKey = await readPrivateKeyFromPem(
    iwaKeyPath,
    process.env.IWA_SIGNING_KEY_PASSPHRASE
  );
  const { bundleIdStr: keyBundleId } = parsedIwaKey;
  if (keyBundleId !== prodCfg.iwaBundleId) {
    throw new Error(
      `Signing key Web Bundle ID (${keyBundleId}) does not match config/prod.json (${prodCfg.iwaBundleId}).`
    );
  }

  const crxKeyPath =
    process.env.CRX_SIGNING_KEY_PATH || path.join(rootDir, "secrets", "prod-ext-rsa.pem");
  if (!skipCrx && !fs.existsSync(crxKeyPath)) {
    throw new Error(
      `Missing CWS CRX3 signing key at ${crxKeyPath}. Run 'npm run gen:prod-keys' (or pass --skip-crx).`
    );
  }

  const wbnName = `tsproxy-${version}.wbn`;
  const swbnName = `tsproxy-${version}.swbn`;
  const cwsZipName = `tsproxy-cws-${version}.zip`;
  const cwsCrxName = `tsproxy-cws-${version}.crx`;
  const sumsName = "SHA256SUMS.txt";

  const localSwbnOut = path.join(rootDir, "packages/iwa/dist", swbnName);
  const localCrxOut = path.join(rootDir, "packages/extension", cwsCrxName);

  if (!(localMode && dryRun)) {
    run("gh", ["auth", "status"], { capture: true });
  }

  if (localMode) {
    const localWbn = path.join(rootDir, "packages/iwa/dist", wbnName);
    const localVersionedCws = path.join(rootDir, "packages/extension", cwsZipName);
    const localDefaultCws = path.join(rootDir, "packages/extension/tsproxy-cws.zip");
    const localCws = fs.existsSync(localVersionedCws) ? localVersionedCws : localDefaultCws;

    if (!fs.existsSync(localWbn)) {
      throw new Error(`Missing ${localWbn}; run 'npm run build:prod:unsigned' first.`);
    }
    if (!fs.existsSync(localCws)) {
      throw new Error(`Missing CWS extension archive (${localCws}); run 'npm run build:cws' first.`);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsproxy-sign-local-"));
    try {
      const stagedCws = path.join(tmpDir, cwsZipName);
      fs.copyFileSync(localCws, stagedCws);

      const signResult = await signUnsignedWbn({
        inputPath: localWbn,
        outputPath: localSwbnOut,
        keyPath: iwaKeyPath,
        parsedKey: parsedIwaKey,
        expectedVersion: version,
        expectedUpdateManifestUrl: prodCfg.updateManifestUrl,
      });

      const sumsLines = [`${signResult.sha256}  ${swbnName}`];
      const cwsSha = sha256File(stagedCws);
      sumsLines.push(`${cwsSha}  ${cwsZipName}`);

      const uploadAssets = [localSwbnOut, stagedCws];
      let crxResult = null;
      if (!skipCrx) {
        crxResult = await signZipToCrx3({
          zipPath: stagedCws,
          outputPath: localCrxOut,
          keyPath: crxKeyPath,
        });
        sumsLines.push(`${crxResult.sha256}  ${cwsCrxName}`);
        uploadAssets.push(localCrxOut);
      }

      const sumsPath = path.join(rootDir, "packages/iwa/dist", sumsName);
      fs.writeFileSync(sumsPath, `${sumsLines.join("\n")}\n`, "utf-8");
      uploadAssets.push(sumsPath);

      const mb = (signResult.byteLength / (1024 * 1024)).toFixed(2);
      console.log(`Signed & verified ${swbnName} (${mb} MB, ${signResult.exchangeCount} exchanges)`);
      console.log(`  Bundle ID: ${signResult.bundleIdStr}`);
      if (crxResult) {
        console.log(`Signed & verified ${cwsCrxName} (${(crxResult.byteLength / 1024).toFixed(1)} KB, crx_id ${crxResult.crxIdHex})`);
      }
      console.log(`  ${sumsName}:`);
      for (const line of sumsLines) console.log(`    ${line}`);

      if (dryRun) {
        console.log(`[dry-run] Would create/publish GitHub Release ${tag} with ${uploadAssets.map((p) => path.basename(p)).join(", ")}`);
        return;
      }

      let releaseExists = false;
      let existingBody = "";
      try {
        const existing = JSON.parse(
          run("gh", ["release", "view", tag, "--json", "isDraft,body"], { capture: true })
        );
        releaseExists = true;
        existingBody = typeof existing.body === "string" ? existing.body : "";
        if (!existing.isDraft && !force) {
          throw new Error(`Release ${tag} is already published. Pass --force to overwrite assets.`);
        }
      } catch (err) {
        if (err.message.includes("already published")) {
          throw err;
        }
      }

      if (releaseExists) {
        run("gh", ["release", "upload", tag, ...uploadAssets, "--clobber"]);
        try {
          run("gh", ["release", "delete-asset", tag, wbnName, "-y"], { capture: true });
        } catch {
          // Unsigned asset may not exist on local re-sign
        }
        const editArgs = ["release", "edit", tag, "--draft=false"];
        if (existingBody.includes(DRAFT_NOTICE_PREFIX)) {
          const cleanNotes = stripDraftNotice(existingBody);
          const notesFile = path.join(tmpDir, "release-notes.md");
          fs.writeFileSync(notesFile, cleanNotes ? `${cleanNotes}\n` : "", "utf-8");
          editArgs.push("--notes-file", notesFile);
        }
        run("gh", editArgs);
      } else {
        run("gh", [
          "release",
          "create",
          tag,
          ...uploadAssets,
          "--title",
          `TsProxy ${tag}`,
          "--generate-notes",
        ]);
      }

      console.log(`\nPublished GitHub Release ${tag}.`);
      console.log(`Local signed IWA: ${localSwbnOut}`);
      if (crxResult) {
        console.log(`Local signed CRX3 (for CWS upload): ${localCrxOut}`);
      }
      console.log(`Update manifest (auto-deploys via pages.yml): ${prodCfg.updateManifestUrl}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    return;
  }

  // Default mode: download unsigned draft assets from GitHub Releases, sign offline, publish
  const releaseJson = JSON.parse(
    run("gh", ["release", "view", tag, "--json", "isDraft,assets,url,body"], { capture: true })
  );
  const assetNames = new Set((releaseJson.assets ?? []).map((a) => a.name));

  if (!releaseJson.isDraft && !force) {
    throw new Error(`Release ${tag} is already published (${releaseJson.url}). Pass --force to re-sign.`);
  }
  if (assetNames.has(swbnName) && !force) {
    throw new Error(`Release ${tag} already contains ${swbnName}. Pass --force to re-sign.`);
  }
  if (!assetNames.has(wbnName)) {
    throw new Error(`Release ${tag} is missing unsigned bundle asset ${wbnName}.`);
  }
  if (!assetNames.has(cwsZipName)) {
    throw new Error(`Release ${tag} is missing CWS extension asset ${cwsZipName}.`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsproxy-sign-"));
  try {
    run("gh", ["release", "download", tag, "--pattern", wbnName, "--pattern", cwsZipName, "--dir", tmpDir]);

    const inputWbn = path.join(tmpDir, wbnName);
    const inputCws = path.join(tmpDir, cwsZipName);
    const outputSwbn = path.join(tmpDir, swbnName);
    const outputCrx = path.join(tmpDir, cwsCrxName);
    const sumsPath = path.join(tmpDir, sumsName);

    const signResult = await signUnsignedWbn({
      inputPath: inputWbn,
      outputPath: outputSwbn,
      keyPath: iwaKeyPath,
      parsedKey: parsedIwaKey,
      expectedVersion: version,
      expectedUpdateManifestUrl: prodCfg.updateManifestUrl,
    });

    const sumsLines = [`${signResult.sha256}  ${swbnName}`];
    const cwsSha = sha256File(inputCws);
    sumsLines.push(`${cwsSha}  ${cwsZipName}`);

    const uploadAssets = [outputSwbn];
    let crxResult = null;
    if (!skipCrx) {
      crxResult = await signZipToCrx3({
        zipPath: inputCws,
        outputPath: outputCrx,
        keyPath: crxKeyPath,
      });
      sumsLines.push(`${crxResult.sha256}  ${cwsCrxName}`);
      uploadAssets.push(outputCrx);
    }

    fs.writeFileSync(sumsPath, `${sumsLines.join("\n")}\n`, "utf-8");
    uploadAssets.push(sumsPath);

    // Save verified local copies for offline inspection / direct CWS upload
    fs.mkdirSync(path.dirname(localSwbnOut), { recursive: true });
    fs.copyFileSync(outputSwbn, localSwbnOut);
    if (crxResult) {
      fs.mkdirSync(path.dirname(localCrxOut), { recursive: true });
      fs.copyFileSync(outputCrx, localCrxOut);
    }

    const mb = (signResult.byteLength / (1024 * 1024)).toFixed(2);
    console.log(`Signed & verified ${swbnName} (${mb} MB, ${signResult.exchangeCount} exchanges)`);
    console.log(`  Bundle ID:  ${signResult.bundleIdStr}`);
    console.log(`  Update URL: ${signResult.updateManifestUrl}`);
    if (crxResult) {
      console.log(`Signed & verified ${cwsCrxName} (${(crxResult.byteLength / 1024).toFixed(1)} KB, crx_id ${crxResult.crxIdHex})`);
    }
    console.log(`  ${sumsName}:`);
    for (const line of sumsLines) console.log(`    ${line}`);

    if (dryRun) {
      console.log(
        `[dry-run] Would upload ${uploadAssets.map((p) => path.basename(p)).join(", ")}, delete ${wbnName}, and publish ${tag}.`
      );
      return;
    }

    run("gh", ["release", "upload", tag, ...uploadAssets, "--clobber"]);
    run("gh", ["release", "delete-asset", tag, wbnName, "-y"]);

    const editArgs = ["release", "edit", tag, "--draft=false"];
    if (typeof releaseJson.body === "string" && releaseJson.body.includes(DRAFT_NOTICE_PREFIX)) {
      const cleanNotes = stripDraftNotice(releaseJson.body);
      const notesFile = path.join(tmpDir, "release-notes.md");
      fs.writeFileSync(notesFile, cleanNotes ? `${cleanNotes}\n` : "", "utf-8");
      editArgs.push("--notes-file", notesFile);
    }
    run("gh", editArgs);

    const publishedUrl =
      run("gh", ["release", "view", tag, "--json", "url", "--jq", ".url"], {
        capture: true,
      }).trim() || releaseJson.url;
    console.log(`\nPublished GitHub Release: ${publishedUrl}`);
    console.log(`Local signed IWA: ${localSwbnOut}`);
    if (crxResult) {
      console.log(`Local signed CRX3 (for CWS upload): ${localCrxOut}`);
    }
    console.log(`Update manifest (auto-deploys via pages.yml): ${prodCfg.updateManifestUrl}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await main();
