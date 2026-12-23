import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

export const GOOGLE_SITE_VERIFICATION = "EDr75Sz6Ye-GKLF-5Bkr3cR_4SojPbE8qeiF007ucBw";

const SWBN_ASSET_RE = /^tsproxy-(\d+\.\d+\.\d+(?:\.\d+)?)\.swbn$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function isValidHttpsUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

const SITE_ASSETS = [
  "store-icon-128.png",
  "screenshot-1-status.png",
  "screenshot-2-sharing.png",
  "screenshot-3-settings.png",
  "screenshot-4-iwa.png",
];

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
    if (!isValidHttpsUrl(swbnAsset.browser_download_url)) {
      throw new Error(
        `Invalid non-HTTPS download URL for ${swbnAsset.name}: ${String(swbnAsset.browser_download_url)}`
      );
    }
    const sumsAsset = assets.find((a) => a?.name === "SHA256SUMS.txt") ?? null;
    if (sumsAsset && !isValidHttpsUrl(sumsAsset.browser_download_url)) {
      throw new Error(
        `Invalid non-HTTPS download URL for SHA256SUMS.txt: ${String(sumsAsset.browser_download_url)}`
      );
    }
    matched.push({
      tagName: rel.tag_name,
      version: tagVersion,
      publishedAt: rel.published_at ?? null,
      htmlUrl: isValidHttpsUrl(rel.html_url) ? rel.html_url : "",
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
  if (!isValidHttpsUrl(normalizedBase)) {
    throw new Error(`Invalid base URL "${baseUrl}"; expected an https:// URL.`);
  }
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

function renderPageShell({ title, description, activeNav, rootRel, repo, bodyHtml }) {
  const navItem = (href, id, label) => {
    const cls = activeNav === id ? ' class="active"' : "";
    return `<a href="${escapeHtml(href)}"${cls}>${escapeHtml(label)}</a>`;
  };

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="google-site-verification" content="${GOOGLE_SITE_VERIFICATION}" />
  <meta name="description" content="${escapeHtml(description)}" />
  <title>${escapeHtml(title)}</title>
  <link rel="icon" type="image/png" href="${escapeHtml(rootRel)}assets/store-icon-128.png" />
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f8fafc;
      --bg-hero: radial-gradient(circle at 18% 0%, #dbeafe 0%, #f8fafc 58%);
      --surface: #ffffff;
      --surface-2: #f1f5f9;
      --border: #cbd5e1;
      --text: #0f172a;
      --muted: #475569;
      --accent: #0284c7;
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --green: #16a34a;
      --indigo: #4f46e5;
      --magenta: #c026d3;
      --nav-bg: rgba(248, 250, 252, 0.88);
      --shadow: 0 10px 30px rgba(15, 23, 42, 0.08);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1120;
        --bg-hero: radial-gradient(circle at 18% 0%, #172554 0%, #0b1120 62%);
        --surface: #151e31;
        --surface-2: #1e293b;
        --border: #2a374f;
        --text: #f1f5f9;
        --muted: #94a3b8;
        --accent: #38bdf8;
        --primary: #3b82f6;
        --primary-hover: #2563eb;
        --green: #22c55e;
        --indigo: #818cf8;
        --magenta: #e879f9;
        --nav-bg: rgba(11, 17, 32, 0.88);
        --shadow: 0 14px 36px rgba(2, 6, 23, 0.55);
      }
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: var(--text);
      background: var(--bg);
      line-height: 1.55;
    }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
    code, pre {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.9em;
    }
    code {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 0.1em 0.35em;
    }
    .nav {
      position: sticky; top: 0; z-index: 20;
      background: var(--nav-bg);
      backdrop-filter: blur(10px);
      border-bottom: 1px solid var(--border);
    }
    .nav-inner {
      max-width: 1080px; margin: 0 auto; padding: 0.7rem 1.25rem;
      display: flex; align-items: center; justify-content: space-between; gap: 1rem;
    }
    .brand {
      display: inline-flex; align-items: center; gap: 0.6rem;
      font-weight: 750; font-size: 1.05rem; color: var(--text);
    }
    .brand:hover { text-decoration: none; }
    .brand img { width: 28px; height: 28px; border-radius: 7px; }
    .nav-links { display: flex; flex-wrap: wrap; align-items: center; gap: 1rem; font-size: 0.92rem; }
    .nav-links a { color: var(--muted); font-weight: 500; }
    .nav-links a.active, .nav-links a:hover { color: var(--text); text-decoration: none; }
    .wrap { max-width: 1080px; margin: 0 auto; padding: 2rem 1.25rem 3.5rem; }
    .hero-band { background: var(--bg-hero); border-bottom: 1px solid var(--border); }
    .hero {
      max-width: 1080px; margin: 0 auto; padding: 3.25rem 1.25rem 2.75rem;
      display: flex; flex-direction: column; gap: 1.15rem;
    }
    .hero-top { display: flex; align-items: center; gap: 1rem; }
    .hero-top img { width: 64px; height: 64px; border-radius: 14px; }
    .pill {
      display: inline-flex; align-items: center; gap: 0.4rem;
      font-size: 0.78rem; font-weight: 600; color: var(--accent);
      background: var(--surface); border: 1px solid var(--border);
      padding: 0.22rem 0.65rem; border-radius: 999px;
    }
    h1 {
      margin: 0; font-size: clamp(1.9rem, 3.6vw, 2.75rem);
      line-height: 1.12; letter-spacing: -0.025em;
    }
    h2 { margin: 0 0 0.75rem; font-size: 1.4rem; letter-spacing: -0.015em; }
    h3 { margin: 0 0 0.35rem; font-size: 1.05rem; }
    .lead { margin: 0; font-size: 1.08rem; color: var(--muted); max-width: 720px; }
    .cta-row { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-top: 0.4rem; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 0.4rem;
      font-size: 0.92rem; font-weight: 600; padding: 0.62rem 1.1rem;
      border-radius: 8px; border: 1px solid var(--border);
      background: var(--surface); color: var(--text); cursor: pointer;
    }
    .btn:hover { text-decoration: none; border-color: var(--accent); }
    .btn-primary {
      background: var(--primary); border-color: var(--primary); color: #fff;
    }
    .btn-primary:hover { background: var(--primary-hover); border-color: var(--primary-hover); }
    .btn-sm { font-size: 0.82rem; padding: 0.4rem 0.75rem; border-radius: 6px; }
    .section { margin-top: 2.5rem; }
    .section-sub { margin: -0.35rem 0 1.25rem; color: var(--muted); }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 1rem; }
    .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 1rem; }
    .card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 12px; padding: 1.15rem 1.25rem;
    }
    .card p { margin: 0.35rem 0 0; color: var(--muted); font-size: 0.94rem; }
    .card ul { margin: 0.6rem 0 0; padding-left: 1.2rem; color: var(--muted); font-size: 0.92rem; }
    .card li { margin: 0.25rem 0; }
    .tag-dot {
      display: inline-block; width: 9px; height: 9px; border-radius: 3px; margin-right: 0.45rem;
      vertical-align: middle;
    }
    .shot-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 1.25rem; }
    figure.shot {
      margin: 0; background: var(--surface); border: 1px solid var(--border);
      border-radius: 12px; overflow: hidden; box-shadow: var(--shadow);
    }
    figure.shot img {
      width: 100%; height: auto; display: block; cursor: zoom-in;
      border-bottom: 1px solid var(--border);
    }
    figure.shot figcaption {
      padding: 0.7rem 0.95rem; font-size: 0.88rem; color: var(--muted);
    }
    figure.shot figcaption strong { color: var(--text); }
    .copy-row {
      display: flex; flex-wrap: wrap; align-items: center; gap: 0.6rem; margin-top: 0.5rem;
    }
    .copy-row code {
      flex: 1; min-width: 220px; padding: 0.55rem 0.75rem; word-break: break-all;
      background: var(--bg); font-size: 0.86rem;
    }
    .steps { margin: 0.5rem 0 0; padding-left: 1.3rem; }
    .steps li { margin: 0.6rem 0; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; margin-top: 0.5rem; }
    th, td {
      text-align: left; padding: 0.55rem 0.6rem;
      border-bottom: 1px solid var(--border); word-break: break-all;
    }
    th { color: var(--muted); font-weight: 600; font-size: 0.82rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .muted { color: var(--muted); }
    dialog#lightbox {
      max-width: min(94vw, 1280px); padding: 0; border: 1px solid var(--border);
      border-radius: 12px; background: var(--surface); box-shadow: 0 30px 90px rgba(0, 0, 0, 0.55);
    }
    dialog#lightbox::backdrop { background: rgba(2, 6, 23, 0.78); }
    dialog#lightbox img { width: 100%; height: auto; display: block; cursor: zoom-out; }
    footer {
      border-top: 1px solid var(--border); padding: 1.5rem 1.25rem;
      color: var(--muted); font-size: 0.85rem;
    }
    .footer-inner {
      max-width: 1080px; margin: 0 auto;
      display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.75rem;
    }
  </style>
</head>
<body>
  <header class="nav">
    <div class="nav-inner">
      <a class="brand" href="${escapeHtml(rootRel)}">
        <img src="${escapeHtml(rootRel)}assets/store-icon-128.png" alt="" />
        <span>TsProxy</span>
      </a>
      <nav class="nav-links" aria-label="Primary">
        ${navItem(rootRel, "home", "Overview")}
        ${navItem(`${rootRel}iwa/`, "iwa", "Install IWA")}
        ${navItem(`${rootRel}privacy/`, "privacy", "Privacy")}
        <a href="https://github.com/${escapeHtml(repo)}">GitHub</a>
      </nav>
    </div>
  </header>
  ${bodyHtml}
  <footer>
    <div class="footer-inner">
      <span>TsProxy · Open source under BSD-3-Clause</span>
      <span>
        <a href="${escapeHtml(rootRel)}iwa/">IWA Updates</a> ·
        <a href="${escapeHtml(rootRel)}privacy/">Privacy Policy</a> ·
        <a href="https://github.com/${escapeHtml(repo)}/issues">Support</a> ·
        <a href="https://github.com/${escapeHtml(repo)}/releases">Releases</a>
      </span>
    </div>
  </footer>
  <script>
    document.querySelectorAll('[data-copy]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var val = btn.getAttribute('data-copy') || '';
        var orig = btn.textContent;
        navigator.clipboard.writeText(val).then(function () {
          btn.textContent = 'Copied!';
          setTimeout(function () { btn.textContent = orig; }, 1600);
        }).catch(function () {
          btn.textContent = 'Copy manually';
          setTimeout(function () { btn.textContent = orig; }, 2000);
        });
      });
    });
    var lb = document.getElementById('lightbox');
    if (lb && typeof lb.showModal === 'function') {
      var lbImg = lb.querySelector('img');
      document.querySelectorAll('figure.shot img').forEach(function (img) {
        img.addEventListener('click', function () {
          lbImg.src = img.src;
          lbImg.alt = img.alt;
          lb.showModal();
        });
      });
      lb.addEventListener('click', function () { lb.close(); });
    }
  </script>
</body>
</html>
`;
}

export function renderLandingHtml({
  repo,
  prodConfig,
  latestRelease,
}) {
  const extId = typeof prodConfig?.extensionId === "string" ? prodConfig.extensionId : "";
  const hasRealExtId = /^[a-p]{32}$/.test(extId);
  const cwsUrl = hasRealExtId
    ? `https://chromewebstore.google.com/detail/${extId}`
    : `https://github.com/${repo}/releases`;
  const cwsLabel = hasRealExtId ? "Chrome Web Store" : "Releases & Source";
  const versionPill = latestRelease
    ? `<span class="pill">Latest IWA v${escapeHtml(latestRelease.version)}</span>`
    : `<span class="pill">Open Source · BSD-3-Clause</span>`;

  const bodyHtml = `
  <section class="hero-band">
    <div class="hero">
      <div class="hero-top">
        <img src="./assets/store-icon-128.png" alt="TsProxy icon" />
        <div>
          ${versionPill}
        </div>
      </div>
      <h1>Tailscale &amp; Headscale for ChromeOS</h1>
      <p class="lead">
        TsProxy brings peer-to-peer Tailscale and Headscale networking, multi-profile sharing,
        Combined multi-tailnet routing, and a built-in Corp Relay v4 SSH proxy to ChromeOS —
        no Android container or Crostini VM required.
      </p>
      <div class="cta-row">
        <a class="btn btn-primary" href="./iwa/">Install Companion IWA</a>
        <a class="btn" href="${escapeHtml(cwsUrl)}">${escapeHtml(cwsLabel)}</a>
        <a class="btn" href="https://github.com/${escapeHtml(repo)}">View on GitHub</a>
      </div>
    </div>
  </section>

  <main class="wrap">
    <section class="section">
      <h2>Two-Component Architecture</h2>
      <p class="section-sub">Clean separation between socket privileges and browser proxy control.</p>
      <div class="grid-2">
        <div class="card">
          <h3><span class="tag-dot" style="background:var(--accent)"></span>TsProxy Engine (Isolated Web App)</h3>
          <p>Runs a WebAssembly Tailscale/Headscale node locally using Chromium Direct Sockets.</p>
          <ul>
            <li>Local <code>SOCKS5</code> listener on <code>127.0.0.1</code></li>
            <li>Direct peer-to-peer UDP with DERP WebSocket fallback</li>
            <li>Optional Corp Relay v4 SSH/SFTP WebSocket proxy</li>
            <li>Signed Web Bundle (<code>.swbn</code>) with automatic updates</li>
          </ul>
        </div>
        <div class="card">
          <h3><span class="tag-dot" style="background:var(--primary)"></span>TsProxy Controller (MV3 Extension)</h3>
          <p>Popup UI that configures the engine and switches Chrome proxy settings per profile.</p>
          <ul>
            <li>All configuration lives here — the IWA stays minimal</li>
            <li>Supports <code>Default</code>, <code>Direct</code>, <code>Tailnet</code>, <code>Combined</code>, and <code>Exit Node</code></li>
            <li>Zero external telemetry or remote requests from the extension</li>
            <li>Secondary profiles only need the extension (no extra IWA)</li>
          </ul>
        </div>
      </div>
    </section>

    <section class="section">
      <h2>Key Capabilities</h2>
      <div class="grid-3">
        <div class="card">
          <h3><span class="tag-dot" style="background:var(--green)"></span>Multi-Profile Sharing</h3>
          <p>Share one running IWA across Chrome profiles using single-use, 5-minute expiring invite keys exchanged over an AES-256-GCM loopback WebSocket. Revoke individual clients anytime.</p>
        </div>
        <div class="card">
          <h3><span class="tag-dot" style="background:var(--indigo)"></span>Combined Multi-Tailnet Mode</h3>
          <p>Connect to multiple IWAs joined to separate tailnets and route non-conflicting MagicDNS suffixes, Tailscale IPs, and subnet routes simultaneously. Overlapping routes are detected and excluded automatically.</p>
        </div>
        <div class="card">
          <h3><span class="tag-dot" style="background:var(--accent)"></span>Built-In SSH Proxy</h3>
          <p>An optional mode-aware Corp Relay v4 WebSocket server lets ChromeOS Terminal and Secure Shell (<code>nassh</code>) reach SSH/SFTP hosts over your tailnet and subnet routes.</p>
        </div>
        <div class="card">
          <h3><span class="tag-dot" style="background:var(--magenta)"></span>Fail-Closed Protection</h3>
          <p>If an active engine disconnects unexpectedly or a shared client is revoked, targeted traffic fails closed by default with an alert badge, notification, and one-click recovery.</p>
        </div>
        <div class="card">
          <h3><span class="tag-dot" style="background:var(--green)"></span>Direct P2P &amp; PQ WireGuard</h3>
          <p>Includes Direct Sockets UDP traversal with DERP fallback, peer ping (Disco/TSMP), peer search with tailnet display names, and per-peer hybrid post-quantum WireGuard status badges.</p>
        </div>
        <div class="card">
          <h3><span class="tag-dot" style="background:var(--primary)"></span>Tailscale &amp; Headscale</h3>
          <p>Sign in with browser SSO or pre-auth keys against Tailscale or any self-hosted Headscale control server. Completely open source under BSD-3-Clause.</p>
        </div>
      </div>
    </section>

    <section class="section">
      <h2>Screenshots</h2>
      <p class="section-sub">Click any image to enlarge. Rendered from the extension and companion IWA UI using synthetic data.</p>
      <div class="shot-grid">
        <figure class="shot">
          <img src="./assets/screenshot-1-status.png" alt="TsProxy Status tab in light mode with green Tailnet toolbar icon" loading="lazy" />
          <figcaption><strong>Status &amp; Peer Diagnostics</strong> — Tailnet mode active (green toolbar icon), Direct UDP stats, active subnet routes, and exit node controls.</figcaption>
        </figure>
        <figure class="shot">
          <img src="./assets/screenshot-2-sharing.png" alt="TsProxy Clients and Keys tab in light mode with indigo Combined toolbar icon" loading="lazy" />
          <figcaption><strong>Multi-Profile Sharing &amp; Combined Mode</strong> — Combined routing (indigo toolbar icon), single-use 5-minute invite keys, and individual client revocation.</figcaption>
        </figure>
        <figure class="shot">
          <img src="./assets/screenshot-3-settings.png" alt="TsProxy Settings tab in dark mode with magenta Exit Node toolbar icon" loading="lazy" />
          <figcaption><strong>Settings &amp; Dark Mode</strong> — Exit Node mode (magenta toolbar icon), permissions preflight, fail-closed policy, Headscale URL, and theme switcher.</figcaption>
        </figure>
        <figure class="shot">
          <img src="./assets/screenshot-4-iwa.png" alt="Companion TsProxy Engine Isolated Web App window" loading="lazy" />
          <figcaption><strong>Companion IWA Engine</strong> — Passive window showing main-extension presence, SSH relay listener port, connected secondary profiles, and share key control.</figcaption>
        </figure>
      </div>
    </section>

    <section class="section">
      <h2>Quick Start</h2>
      <div class="card">
        <ol class="steps">
          <li>Install the <strong>TsProxy</strong> Chrome extension (${hasRealExtId ? `<a href="${escapeHtml(cwsUrl)}">Chrome Web Store</a>` : `<a href="${escapeHtml(cwsUrl)}">GitHub Releases</a>`}).</li>
          <li>On your host profile, follow the <a href="./iwa/">Companion IWA install guide</a> to install <strong>TsProxy Engine</strong> via <code>chrome://iwa-dev</code> (automatic signed updates from GitHub Pages).</li>
          <li>Open the popup, click <strong>Launch IWA</strong>, sign in to Tailscale or Headscale, and switch to <strong>Tailnet</strong> mode. For secondary profiles, copy a single-use key under <strong>Clients &amp; Keys</strong>.</li>
        </ol>
      </div>
    </section>
  </main>

  <dialog id="lightbox" aria-label="Screenshot preview">
    <img src="" alt="" />
  </dialog>
`;

  return renderPageShell({
    title: "TsProxy — Tailscale & Headscale for ChromeOS",
    description:
      "Tailscale and Headscale proxy controller and Isolated Web App engine for ChromeOS, with multi-profile sharing, Combined multi-tailnet routing, and Corp Relay v4 SSH proxy.",
    activeNav: "home",
    rootRel: "./",
    repo,
    bodyHtml,
  });
}

export function renderIwaHtml({ repo, baseUrl, manifestUrl, prodConfig, latestRelease, manifest }) {
  const iwaOrigin = prodConfig?.iwaOrigin ?? "";
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const mirroredLink = latestRelease
    ? `<a href="../${escapeHtml(latestRelease.swbnName)}">${escapeHtml(latestRelease.swbnName)}</a> (v${escapeHtml(latestRelease.version)})`
    : "No signed releases published yet.";
  const historyRows = (manifest.versions ?? [])
    .map(
      (v, i) =>
        `<tr><td><code>${escapeHtml(v.version)}</code>${i === 0 ? " (latest, mirrored)" : ""}</td><td><a href="${escapeHtml(v.src)}">${escapeHtml(v.src)}</a></td></tr>`
    )
    .join("\n");

  const bodyHtml = `
  <main class="wrap">
    <h1>Companion IWA Install &amp; Updates</h1>
    <p class="lead">
      Install the signed <strong>TsProxy Engine</strong> Isolated Web App once per host profile to run the local WebAssembly Tailscale/Headscale node. Secondary profiles connecting via a share key do not need a local IWA installed.
    </p>

    <section class="section">
      <div class="card">
        <h3>Update Manifest URL</h3>
        <p class="muted">Use this HTTPS endpoint under <strong>Install → Update Manifest</strong> in <code>chrome://iwa-dev</code> so Chrome checks for signed updates automatically.</p>
        <div class="copy-row">
          <code>${escapeHtml(manifestUrl)}</code>
          <button type="button" class="btn btn-primary btn-sm" data-copy="${escapeHtml(manifestUrl)}">Copy Manifest URL</button>
        </div>
        ${
          iwaOrigin
            ? `<h3 style="margin-top:1.15rem">Expected IWA Origin</h3>
        <p class="muted">Confirm the installed bundle matches this permanent Web Bundle identity:</p>
        <div class="copy-row">
          <code>${escapeHtml(iwaOrigin)}</code>
          <button type="button" class="btn btn-sm" data-copy="${escapeHtml(iwaOrigin)}">Copy Origin</button>
        </div>`
            : ""
        }
        <p style="margin-top:1.1rem">
          <strong>Latest Mirrored Bundle:</strong> ${mirroredLink}
          ${latestRelease ? ` · <a href="${escapeHtml(normalizedBase + "/" + latestRelease.swbnName)}">Direct URL</a>` : ""}
        </p>
      </div>
    </section>

    <section class="section">
      <div class="card">
        <h2>Install Steps (ChromeOS / Chrome)</h2>
        <ol class="steps">
          <li>Open <code>chrome://iwa-dev</code> in a browser tab <em>(older Chrome versions: <code>chrome://web-app-internals</code>)</em>.</li>
          <li>Toggle <strong>Developer mode</strong> on in the top-right corner and relaunch Chrome if prompted. <em>(On non-ChromeOS desktop Chrome, enable <code>chrome://flags/#enable-isolated-web-apps</code> first.)</em></li>
          <li>Click <strong>Install</strong>, select the <strong>Update Manifest</strong> tab, paste <code>${escapeHtml(manifestUrl)}</code>, and click <strong>Install</strong>.</li>
          <li>If <strong>Developer mode</strong> is disabled by an administrator, verify <code>IsolatedWebAppUserInstallationEnabled</code> and <code>IsolatedWebAppsDeveloperModeAllowed</code> in <code>chrome://policy</code>.</li>
          <li>Launch the app from the <strong>TsProxy</strong> extension popup (or install offline via the <strong>Signed Bundle</strong> tab with a <code>.swbn</code> from <a href="https://github.com/${escapeHtml(repo)}/releases">GitHub Releases</a>).</li>
        </ol>
      </div>
    </section>

    <section class="section">
      <div class="card">
        <h2>Published Versions</h2>
        ${
          historyRows
            ? `<table><thead><tr><th>Version</th><th>Bundle URL</th></tr></thead><tbody>${historyRows}</tbody></table>`
            : `<p class="muted">No signed releases have been published yet. Check back after the first tagged release on <a href="https://github.com/${escapeHtml(repo)}/releases">GitHub Releases</a>.</p>`
        }
      </div>
    </section>
  </main>
`;

  return renderPageShell({
    title: "Install TsProxy Engine IWA — TsProxy",
    description:
      "Install instructions, update_manifest.json endpoint, expected isolated-app:// origin, and signed Web Bundle releases for TsProxy Engine.",
    activeNav: "iwa",
    rootRel: "../",
    repo,
    bodyHtml,
  });
}

export function renderPrivacyHtml({ repo }) {
  const bodyHtml = `
  <main class="wrap">
    <h1>Privacy Policy</h1>
    <p class="lead">
      TsProxy is an open-source, local-first utility. It collects no telemetry, analytics, crash reports, advertising identifiers, or browsing history.
    </p>

    <section class="section">
      <div class="card">
        <h2>Data Collection &amp; Storage</h2>
        <ul>
          <li><strong>No developer servers:</strong> The TsProxy extension and IWA never transmit data to the project author or any third-party analytics service.</li>
          <li><strong>Local extension storage:</strong> User preferences (proxy mode, fail-safe policy, theme, profile label) and encrypted pairing credentials for shared local profile engines are stored exclusively in <code>chrome.storage.local</code> on your device.</li>
          <li><strong>Local IWA storage:</strong> Tailscale/Headscale node state, preferences, SSH relay settings, and authorized secondary client records are stored locally in the IWA's IndexedDB.</li>
        </ul>
      </div>
    </section>

    <section class="section">
      <div class="card">
        <h2>Network Boundaries</h2>
        <ul>
          <li><strong>Extension:</strong> Communicates strictly locally via Chrome <code>externally_connectable</code> messaging and authenticated, AES-256-GCM encrypted loopback WebSockets (<code>127.0.0.1</code>). It makes no external network requests.</li>
          <li><strong>Companion IWA:</strong> Communicates only with the control server you choose (Tailscale or your configured Headscale URL), Tailscale DERP relays, and your tailnet peers over encrypted WireGuard/DERP connections.</li>
        </ul>
      </div>
    </section>

    <section class="section">
      <div class="card">
        <h2>Chrome Extension Permissions</h2>
        <table>
          <thead><tr><th>Permission</th><th>Purpose</th></tr></thead>
          <tbody>
            <tr><td><code>proxy</code></td><td>Sets browser PAC scripts and direct-mode proxy rules to route selected traffic through the local TsProxy IWA SOCKS5 proxy on <code>127.0.0.1</code> (and enforces fail-closed blocking on unexpected disconnect).</td></tr>
            <tr><td><code>storage</code></td><td>Persists local extension preferences and shared-engine client credentials in <code>chrome.storage.local</code> (and transient fail-closed alert state in <code>chrome.storage.session</code>).</td></tr>
            <tr><td><code>notifications</code></td><td>Displays alerts when fail-closed protection activates after an engine disconnect or client revocation.</td></tr>
            <tr><td><code>alarms</code></td><td>Runs a periodic health-check alarm while an engine is active so the Manifest V3 service worker can detect an unresponsive local IWA, reconnect shared secondary profiles, and resume fail-closed recovery after browser sleep or worker restarts.</td></tr>
            <tr><td><code>http://127.0.0.1/*</code></td><td>Connects secondary Chrome profiles to a host profile's TsProxy IWA over authenticated loopback WebSockets. No external hosts are accessed.</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="section">
      <div class="card">
        <h2>Source Code &amp; Questions</h2>
        <p>
          TsProxy is licensed under BSD-3-Clause. You can inspect the complete source code at
          <a href="https://github.com/${escapeHtml(repo)}">github.com/${escapeHtml(repo)}</a>
          or open an issue at
          <a href="https://github.com/${escapeHtml(repo)}/issues">github.com/${escapeHtml(repo)}/issues</a>.
        </p>
      </div>
    </section>
  </main>
`;

  return renderPageShell({
    title: "Privacy Policy — TsProxy",
    description: "Privacy policy and permission justifications for the TsProxy Chrome extension and companion Isolated Web App.",
    activeNav: "privacy",
    rootRel: "../",
    repo,
    bodyHtml,
  });
}

function defaultBaseUrlForRepo(repo) {
  if (typeof repo !== "string" || !REPO_SLUG_RE.test(repo)) {
    throw new Error(`Invalid repository "${repo}"; expected owner/name.`);
  }
  const [owner, name] = repo.split("/");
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
  if (typeof repo !== "string" || !REPO_SLUG_RE.test(repo)) {
    throw new Error(`Invalid repository "${repo}"; expected owner/name.`);
  }
  const normalizedBase = (baseUrl || defaultBaseUrlForRepo(repo)).replace(/\/+$/, "");
  if (!isValidHttpsUrl(normalizedBase)) {
    throw new Error(`Invalid base URL "${normalizedBase}"; expected an https:// URL.`);
  }
  const manifestUrl = `${normalizedBase}/update_manifest.json`;

  const swbnReleases = extractSwbnReleases(releases);
  const manifest = buildUpdateManifest(swbnReleases, normalizedBase);
  const latestRelease = swbnReleases[0] ?? null;

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, "iwa"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "privacy"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "assets"), { recursive: true });

  // Copy static brand & screenshot assets when present
  const copiedAssets = [];
  const srcAssetsDir = path.join(repoRoot, "assets", "cws");
  for (const name of SITE_ASSETS) {
    const src = path.join(srcAssetsDir, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(outDir, "assets", name));
      copiedAssets.push(name);
    }
  }

  if (latestRelease && !skipDownload) {
    const swbnDest = path.join(outDir, latestRelease.swbnName);
    await downloadAsset(latestRelease.swbnDownloadUrl, swbnDest);

    if (latestRelease.sumsDownloadUrl) {
      const sumsDest = path.join(outDir, ".SHA256SUMS.tmp");
      try {
        await downloadAsset(latestRelease.sumsDownloadUrl, sumsDest);
        const sumsText = fs.readFileSync(sumsDest, "utf-8");
        const expectedSha = parseExpectedSha256(sumsText, latestRelease.swbnName);
        if (!expectedSha) {
          throw new Error(`SHA256SUMS.txt is missing an entry for ${latestRelease.swbnName}`);
        }
        const actualSha = crypto
          .createHash("sha256")
          .update(fs.readFileSync(swbnDest))
          .digest("hex");
        if (actualSha !== expectedSha) {
          throw new Error(
            `SHA-256 mismatch for ${latestRelease.swbnName}: got ${actualSha}, expected ${expectedSha}`
          );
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

  // Root machine-consumed endpoints (keep paths permanent)
  fs.writeFileSync(
    path.join(outDir, "update_manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf-8"
  );
  fs.writeFileSync(path.join(outDir, ".nojekyll"), "", "utf-8");

  // Human-facing pages (auto light/dark theme + Search Console tag)
  fs.writeFileSync(
    path.join(outDir, "index.html"),
    renderLandingHtml({ repo, prodConfig, latestRelease }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(outDir, "iwa", "index.html"),
    renderIwaHtml({
      repo,
      baseUrl: normalizedBase,
      manifestUrl,
      prodConfig,
      latestRelease,
      manifest,
    }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(outDir, "privacy", "index.html"),
    renderPrivacyHtml({ repo }),
    "utf-8"
  );

  return { outDir, manifestUrl, manifest, latestRelease, swbnReleases, copiedAssets };
}

function parseCliArgs(argv) {
  const opts = {
    outDir: path.join(rootDir, "_site"),
    repo: "chhamilton/tsproxy",
    baseUrl: "",
    releasesJsonPath: "",
    skipDownload: false,
  };
  const takeValue = (flag, idx) => {
    const val = argv[idx + 1];
    if (idx + 1 >= argv.length || !val || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") {
      opts.outDir = path.resolve(takeValue(arg, i++));
    } else if (arg === "--repo") {
      opts.repo = takeValue(arg, i++);
    } else if (arg === "--base-url") {
      opts.baseUrl = takeValue(arg, i++);
    } else if (arg === "--releases-json") {
      opts.releasesJsonPath = path.resolve(takeValue(arg, i++));
    } else if (arg === "--skip-download") {
      opts.skipDownload = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!REPO_SLUG_RE.test(opts.repo)) {
    throw new Error(`Invalid repository "${opts.repo}"; expected owner/name.`);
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
  console.log(`  Assets:       ${result.copiedAssets.length} copied`);
  if (result.latestRelease) {
    console.log(
      `  Latest:       ${result.latestRelease.swbnName} (${opts.skipDownload ? "download skipped" : "mirrored"})`
    );
  }
}
