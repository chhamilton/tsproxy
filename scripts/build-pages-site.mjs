import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const SWBN_ASSET_RE = /^tsproxy-(\d+\.\d+\.\d+(?:\.\d+)?)\.swbn$/;

export function compareChromeVersions(a, b) {
  const pa = String(a).split(".").map((n) => Number(n));
  const pb = String(b).split(".").map((n) => Number(n));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) {
      return va - vb;
    }
  }
  return 0;
}

export function extractSwbnReleases(releases) {
  const matched = [];
  for (const rel of releases ?? []) {
    if (!rel || rel.draft || rel.prerelease) {
      continue;
    }
    const tagVersion = String(rel.tag_name ?? "").replace(/^v/, "");
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const swbnAsset = assets.find((a) => {
      const m = SWBN_ASSET_RE.exec(String(a?.name ?? ""));
      return m && m[1] === tagVersion;
    });
    if (!swbnAsset) {
      continue;
    }
    const sumsAsset = assets.find((a) => a?.name === "SHA256SUMS.txt") ?? null;
    matched.push({
      tagName: rel.tag_name,
      version: tagVersion,
      publishedAt: rel.published_at ?? null,
      htmlUrl: rel.html_url ?? "",
      swbnName: swbnAsset.name,
      swbnDownloadUrl: swbnAsset.browser_download_url,
      sumsDownloadUrl: sumsAsset?.browser_download_url ?? null,
    });
  }
  matched.sort((a, b) => compareChromeVersions(b.version, a.version));
  return matched;
}

export function buildUpdateManifest(swbnReleases, baseUrl) {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const versions = swbnReleases.map((rel, idx) => ({
    version: rel.version,
    src: idx === 0 ? `${normalizedBase}/${rel.swbnName}` : rel.swbnDownloadUrl,
    channels: ["default"],
  }));
  return { versions };
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function renderLandingHtml({
  repo,
  baseUrl,
  manifestUrl,
  prodConfig,
  latestRelease,
  manifest,
}) {
  const iwaOrigin = prodConfig?.iwaOrigin ?? "";
  const mirroredLink = latestRelease
    ? `<a href="${escapeHtml(baseUrl.replace(/\/+$/, "") + "/" + latestRelease.swbnName)}">${escapeHtml(latestRelease.swbnName)}</a> (v${escapeHtml(latestRelease.version)})`
    : "No signed releases published yet.";
  const historyRows = (manifest.versions ?? [])
    .map(
      (v, i) =>
        `<tr><td><code>${escapeHtml(v.version)}</code>${i === 0 ? " (latest, mirrored)" : ""}</td><td><a href="${escapeHtml(v.src)}">${escapeHtml(v.src)}</a></td></tr>`
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>TsProxy IWA Update Manifest</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 760px; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; color: #0f172a; background: #f8fafc; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }
    .box { background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 1rem 1.25rem; margin: 1rem 0; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th, td { text-align: left; padding: 0.45rem 0.5rem; border-bottom: 1px solid #e2e8f0; word-break: break-all; }
    a { color: #0369a1; }
  </style>
</head>
<body>
  <h1>TsProxy Isolated Web App</h1>
  <div class="box">
    <p><strong>Update Manifest URL:</strong><br /><code>${escapeHtml(manifestUrl)}</code></p>
    <p><strong>Latest Mirrored Bundle:</strong><br />${mirroredLink}</p>
    ${iwaOrigin ? `<p><strong>Expected IWA Origin:</strong><br /><code>${escapeHtml(iwaOrigin)}</code></p>` : ""}
    <p><strong>Source &amp; Releases:</strong> <a href="https://github.com/${escapeHtml(repo)}/releases">github.com/${escapeHtml(repo)}/releases</a></p>
  </div>
  <div class="box">
    <h2>Install via ChromeOS / Chrome</h2>
    <ol>
      <li>Open <code>chrome://web-app-internals</code>.</li>
      <li>Under <strong>Isolated Web Apps</strong>, choose <strong>Install IWA from Update Manifest</strong>.</li>
      <li>Paste <code>${escapeHtml(manifestUrl)}</code>.</li>
    </ol>
  </div>
  ${historyRows ? `<div class="box"><h2>Published Versions</h2><table><thead><tr><th>Version</th><th>Bundle URL</th></tr></thead><tbody>${historyRows}</tbody></table></div>` : ""}
</body>
</html>
`;
}

function defaultBaseUrlForRepo(repo) {
  const [owner, name] = repo.split("/");
  if (!owner || !name) {
    throw new Error(`Invalid repository "${repo}"; expected owner/name.`);
  }
  return `https://${owner.toLowerCase()}.github.io/${name}`;
}

async function defaultDownloadAsset(url, destPath) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength === 0) {
    throw new Error(`Downloaded asset is empty: ${url}`);
  }
  fs.writeFileSync(destPath, buf);
}

function parseExpectedSha256(sumsText, filename) {
  for (const line of sumsText.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && m[2] === filename) {
      return m[1].toLowerCase();
    }
  }
  return null;
}

export async function buildPagesSite({
  rootDir: repoRoot = rootDir,
  outDir,
  repo,
  baseUrl,
  releases,
  skipDownload = false,
  downloadAsset = defaultDownloadAsset,
}) {
  const normalizedBase = (baseUrl || defaultBaseUrlForRepo(repo)).replace(/\/+$/, "");
  const manifestUrl = `${normalizedBase}/update_manifest.json`;

  const swbnReleases = extractSwbnReleases(releases);
  const manifest = buildUpdateManifest(swbnReleases, normalizedBase);
  const latestRelease = swbnReleases[0] ?? null;

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  if (latestRelease && !skipDownload) {
    const swbnDest = path.join(outDir, latestRelease.swbnName);
    await downloadAsset(latestRelease.swbnDownloadUrl, swbnDest);

    if (latestRelease.sumsDownloadUrl) {
      const sumsDest = path.join(outDir, ".SHA256SUMS.tmp");
      try {
        await downloadAsset(latestRelease.sumsDownloadUrl, sumsDest);
        const sumsText = fs.readFileSync(sumsDest, "utf-8");
        const expectedSha = parseExpectedSha256(sumsText, latestRelease.swbnName);
        if (expectedSha) {
          const actualSha = crypto
            .createHash("sha256")
            .update(fs.readFileSync(swbnDest))
            .digest("hex");
          if (actualSha !== expectedSha) {
            throw new Error(
              `SHA-256 mismatch for ${latestRelease.swbnName}: got ${actualSha}, expected ${expectedSha}`
            );
          }
        }
      } finally {
        fs.rmSync(sumsDest, { force: true });
      }
    }
  }

  let prodConfig = null;
  const prodConfigPath = path.join(repoRoot, "config", "prod.json");
  if (fs.existsSync(prodConfigPath)) {
    prodConfig = JSON.parse(fs.readFileSync(prodConfigPath, "utf-8"));
  }

  fs.writeFileSync(
    path.join(outDir, "update_manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf-8"
  );
  fs.writeFileSync(path.join(outDir, ".nojekyll"), "", "utf-8");
  fs.writeFileSync(
    path.join(outDir, "index.html"),
    renderLandingHtml({
      repo,
      baseUrl: normalizedBase,
      manifestUrl,
      prodConfig,
      latestRelease,
      manifest,
    }),
    "utf-8"
  );

  return { outDir, manifestUrl, manifest, latestRelease, swbnReleases };
}

function parseCliArgs(argv) {
  const opts = {
    outDir: path.join(rootDir, "_site"),
    repo: "chhamilton/tsproxy",
    baseUrl: "",
    releasesJsonPath: "",
    skipDownload: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg === "--repo") {
      opts.repo = argv[++i];
    } else if (arg === "--base-url") {
      opts.baseUrl = argv[++i] ?? "";
    } else if (arg === "--releases-json") {
      opts.releasesJsonPath = path.resolve(argv[++i]);
    } else if (arg === "--skip-download") {
      opts.skipDownload = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  let releases;
  if (opts.releasesJsonPath) {
    releases = JSON.parse(fs.readFileSync(opts.releasesJsonPath, "utf-8"));
  } else {
    const raw = execFileSync(
      "gh",
      ["api", "--paginate", "--slurp", `repos/${opts.repo}/releases`],
      { encoding: "utf-8" }
    );
    releases = JSON.parse(raw).flat();
  }

  const result = await buildPagesSite({
    rootDir,
    outDir: opts.outDir,
    repo: opts.repo,
    baseUrl: opts.baseUrl,
    releases,
    skipDownload: opts.skipDownload,
  });

  console.log(`Built Pages site in ${result.outDir}`);
  console.log(`  Manifest URL: ${result.manifestUrl}`);
  console.log(`  Versions:     ${result.manifest.versions.length}`);
  if (result.latestRelease) {
    console.log(
      `  Latest:       ${result.latestRelease.swbnName} (${opts.skipDownload ? "download skipped" : "mirrored"})`
    );
  }
}
