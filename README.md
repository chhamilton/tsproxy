# TsProxy

WASM Tailscale/Headscale Isolated Web App (IWA) engine + MV3 Chrome Extension proxy switcher for ChromeOS.

## Installation

- **Homepage & Install Guide:** https://chhamilton.github.io/tsproxy/
- **Chrome Web Store Extension:** https://chromewebstore.google.com/detail/mbiepipaplbijmeomgnooeihkmcalchl
- **Companion IWA (host profiles only):** Open `chrome://iwa-dev`, enable **Developer mode**, and click **Install → Update Manifest** with `https://chhamilton.github.io/tsproxy/update_manifest.json`. Secondary profiles connecting via a share key only need the extension.

## Architecture Overview

- **`packages/shared` (`@tsproxy/shared`)**: Shared TypeScript RPC schemas, WebCrypto mutual HMAC + HKDF + AES-256-GCM framing (`crypto.ts`), single-use 5-minute TTL `tsproxy://v2/...` rendezvous token codec (`rendezvous.ts`), and pure-JS PAC script generator + Combined Tailnet conflict analyzer (`pac.ts`).
- **`packages/iwa` (`@tsproxy/iwa`)**: Minimal passive Isolated Web App (`isolated-app://...`) packaged as a Signed Web Bundle (`.swbn`) via `wbn` + `wbn-sign`:
  - **Passive Stub Window**: Displays only main-extension presence, engine state, SSH relay status, secondary connected client count/labels, and an on-demand single-use 5-minute client key generator/copy button with live countdown (respects system light/dark mode). All configuration lives in the extension.
  - **Engine Dedicated Worker**: Hosts IndexedDB state, Go/WASM Tailscale runtime (`tsproxy.wasm.gz`), Direct Sockets RFC 1928 `SOCKS5` listener (`127.0.0.1:<ephemeral>`), Direct Sockets `UDPSocket` P2P bridge (with DERP fallback), optional Corp Relay v4 SSH/SFTP relay listener, and strict RFC 6455 encrypted read-only WebSocket server (`127.0.0.1:61000–64999`) with per-client individual revocation and explicit `403` rejection for mutating commands.
  - **Clock Worker**: Uses `SharedArrayBuffer` + `Atomics.wait` to avoid Chrome's minimized-window `setTimeout` throttling.
- **`packages/iwa-wasm`**: Go `GOOS=js GOARCH=wasm` Tailscale engine (`ipnlocal` + `wgengine` + hybrid PQ WireGuard + gVisor `netstack` + MagicDNS + exit-node DNS + TSMP ping + Headscale/custom control URL + SSO/pre-auth key auth + preference-retaining logout). Automatically built against a pinned upstream Tailscale commit plus the checked-in patches in `patches/tailscale/` (materialized into gitignored `packages/iwa-wasm/.tailscale-src`). Also contains the non-JS `cmd/e2e-harness` binary used by the Docker E2E suite.
- **`patches/tailscale/`**: Pinned upstream Tailscale manifest (`tailscale.json`) and checked-in patch series enabling `PacketListener` UDP transport on `js/wasm` and preserving WebSocket DERP across rebinds. See [`patches/tailscale/README.md`](patches/tailscale/README.md).
- **`packages/extension` (`@tsproxy/extension`)**: MV3 Preact + TypeScript Popup Extension:
  - Auto-pairs with the same-profile IWA over `externally_connectable` (`chrome.runtime.Port`, admin role).
  - Launches (`chrome.windows.create`), probes install state, and minimizes the IWA window.
  - Switches `chrome.proxy.settings` across 5 modes: `Default`, `Direct`, `Tailnet`, `Combined`, `Exit Node`.
  - Runs deterministic proxy/permission preflight checks (`chrome.proxy.settings`, `proxy` + `http://127.0.0.1/*` permissions, incognito lock, `LOCK`/`OVR` toolbar badges, ChromeOS/desktop IWA eligibility notes).
  - Fails closed by default on unexpected engine disconnect (`SOCKS5 127.0.0.1:1`, red `!` badge, actionable OS notification + popup recovery banner), with an optional `Fail-Open` setting reverting to `Default`.
  - Displays device MagicDNS/IPs, active **Subnet Routes**, searchable/sorted **Machines** (tailnet display names, OS, exit-node status, hybrid PQ WireGuard badges `PQ`/`PQ ready`/`WG v1`, routes, tags, TSMP ping), **Combined** conflict details, and `System`/`Light`/`Dark` themes.
  - Supports connecting to additional profile IWAs as read-only engines via single-use 5-minute TTL `tsproxy://v2/...` keys (exchanged for dedicated persistent client credentials) with live client labels and individual revocation.

## Versioning & Secret Hygiene

- **`VERSION`**: Single source of truth synced into `package.json` files and injected into the extension, IWA manifest/UI, and Go WASM binary (`<tailscaleVersion>-tsproxy-<VERSION>-wasm`) via `npm run sync:version`.
- **Private keys live exclusively under `secrets/`** (mode `0700`, `.gitignored`, never committed):
  - `secrets/dev-iwa-ed25519.pem`: Dev IWA signing key.
  - `secrets/dev-ext-rsa.pem`: Dev extension key whose public SPKI is injected into `dist-dev/manifest.json` so unpacked installs use a deterministic `extensionId` across profiles.
  - `secrets/prod-iwa-ed25519.pem`: Permanent production IWA Ed25519 signing key (back up securely offline; never uploaded to GitHub).
  - `secrets/prod-ext-rsa.pem`: Production RSA-2048 signing key for Chrome Web Store Verified CRX3 Uploads (public SPKI written to `secrets/prod-ext-rsa.pub.pem`; back up securely offline, not in Google Drive).
- **Public IDs live in `config/dev.json` (gitignored) and `config/prod.json` (tracked for reproducible CI release builds; see `config/prod.example.json`).**

## Local Commands

```bash
npm install
npm run gen:dev-keys      # Idempotent: creates dev secrets/ keys (0600) + config/dev.json
npm run gen:prod-keys     # Idempotent: creates secrets/prod-iwa-ed25519.pem (0600) + config/prod.json
npm run gen:icons         # Generates PNG icons
npm run sync:version      # Syncs VERSION across workspaces & package-lock.json
npm run prepare:tailscale # Fetches pinned tailscale/tailscale commit & applies patches/tailscale/
npm run build:wasm        # Runs prepare:tailscale + compiles packages/iwa-wasm/cmd/tsproxy-wasm -> tsproxy.wasm.gz
npm test                  # Runs Vitest unit tests (shared + iwa + extension)
npm run typecheck         # Runs tsc --noEmit across all workspaces
npm run build:dev         # Builds packages/iwa/dist/tsproxy-dev.swbn + packages/extension/dist-dev/
npm run build:cws         # Builds packages/extension/dist-cws/ (key stripped, prod IWA ID) + tsproxy-cws.zip
npm run build:prod:unsigned # Builds unsigned packages/iwa/dist/tsproxy-<VERSION>.wbn + tsproxy-cws.zip
npm run build:prod        # Builds signed packages/iwa/dist/tsproxy-<VERSION>.swbn + tsproxy-cws.zip
npm run release:bump -- X.Y.Z --push  # Syncs VERSION, tests, commits, creates & pushes vX.Y.Z tag
npm run release:sign -- vX.Y.Z        # Downloads CI draft assets, signs .swbn + .crx locally, publishes release
npm run test:e2e          # Runs air-gapped Docker Compose browser E2E suite (TEST 1–11)
```

## Production Release Flow (Local Signing + GitHub Pages Mirror)

1. **One-time bootstrap:**
   - Run `npm run gen:prod-keys` to generate `secrets/prod-iwa-ed25519.pem` (back it up offline!) and write the public `iwaBundleId` / `updateManifestUrl` to `config/prod.json`.
   - Run `npm run build:cws` and upload `packages/extension/tsproxy-cws.zip` as a Chrome Web Store draft item to lock in its permanent 32-character Extension ID.
   - Run `npm run gen:prod-keys -- --extension-id <cws-extension-id>`, then commit and push `config/prod.json`.
2. **Cut a release:**
   - Complete the backwards-compatibility & version-shear checklist in [`docs/release-preflight.md`](docs/release-preflight.md) first (CWS extensions and IWA `.swbn` bundles update asynchronously, so both skew directions must remain compatible).
   - Run `npm run release:bump -- <X.Y.Z> --push`. Pushing `v<X.Y.Z>` triggers `.github/workflows/release.yml`, which validates tests + Docker E2E and creates an **unsigned Draft GitHub Release** containing `tsproxy-<X.Y.Z>.wbn` and `tsproxy-cws-<X.Y.Z>.zip`.
   - Run `npm run release:sign -- v<X.Y.Z>` locally. It downloads the draft assets, validates origins/version/manifest URL, signs `tsproxy-<X.Y.Z>.swbn` with `secrets/prod-iwa-ed25519.pem` and `tsproxy-cws-<X.Y.Z>.crx` with `secrets/prod-ext-rsa.pem`, verifies signatures, uploads `.swbn` + `.crx` + `SHA256SUMS.txt`, removes the unsigned `.wbn`, saves local copies under `packages/iwa/dist/` and `packages/extension/`, and publishes the release.
   - Publishing automatically triggers `.github/workflows/pages.yml`, which updates `https://chhamilton.github.io/tsproxy/update_manifest.json` and mirrors the latest `.swbn` on GitHub Pages. Do not manually dispatch `pages.yml` on the same commit SHA that will be tagged for a release: GitHub Pages keys deployments by commit SHA and skips unpacking a second artifact for the same SHA (let release publication trigger `pages.yml`, or push a new commit before dispatching). Upload `packages/extension/tsproxy-cws-<X.Y.Z>.crx` to the Chrome Web Store Developer Dashboard (with Verified CRX Uploads opted in using `secrets/prod-ext-rsa.pub.pem`).

## Local Development & Chromebook Verification

1. **Install the Dev Extension (`dist-dev/`):**
   - Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `packages/extension/dist-dev`.
   - Verify the loaded extension ID matches `extensionId` in `config/dev.json`.
   - Open the popup **Settings → Permissions & Environment** and verify `Proxy Control` reports `Ready` or `Active` and `Loopback (127.0.0.1)` reports `Granted`.
   - *(Multi-profile)*: Load the exact same `packages/extension/dist-dev` folder in a secondary ChromeOS profile; both get the identical pinned Extension ID.

2. **Install the Dev IWA (`tsproxy-dev.swbn`):**
   - Open `chrome://iwa-dev` (older Chrome: `chrome://web-app-internals`), enable **Developer mode**, click **Install → Signed Bundle**, and select `packages/iwa/dist/tsproxy-dev.swbn`.
   - If blocked by enterprise policy, check `IsolatedWebAppUserInstallationEnabled` and `IsolatedWebAppsDeveloperModeAllowed` in `chrome://policy`.

3. **Sign In & Verify Tailnet / Exit Node Routing:**
   - Open the **TsProxy** popup → click **Launch IWA**. Verify the passive IWA window shows `Main Profile Extension: Connected` and matching `Ext v<VERSION>` / `IWA v<VERSION>` in **Settings**.
   - *(Optional Headscale)*: Enter your Headscale URL under **Settings → Control Server URL** (leave blank for standard Tailscale) and click **Save Preferences**.
   - On **Status**, click **Sign In with Browser** (or **Use Pre-Auth Key**) and complete authentication. Verify `This Device`, **Subnet Routes**, and **Machines** populate, and run **Ping** on a peer.
   - Switch to **Tailnet** (green toolbar icon) and verify `*.ts.net`, short hostnames, and advertised subnet CIDRs route through Tailscale while public sites stay direct.
   - Select an exit node and switch to **Exit Node** (magenta toolbar icon). Toggle **Allow local network (LAN) access** and confirm RFC1918 IP literals bypass direct only when enabled.

4. **Verify Multi-Profile Sharing, Combined Mode, & Fail-Safe:**
   - Copy the client key from **Clients & Keys** in the host profile (or from the passive IWA window) and import it in the secondary profile's **Clients & Keys** tab.
   - Set **Client Name for This Profile** in the secondary profile and confirm it updates live in the host profile's **Authorized Clients** list and passive IWA window.
   - Verify the secondary profile can independently switch its own proxy modes (`Default`, `Direct`, `Tailnet`, `Exit Node`) while having no admin controls.
   - *(Optional multi-tailnet)*: Host a second IWA on a second profile connected to a different tailnet, import its key into the primary profile, switch to **Combined** (indigo toolbar icon), verify non-conflicting routes across both tailnets, and inspect any excluded overlaps in the conflict banner.
   - Click **Revoke** on the secondary client from the host profile and verify the secondary profile immediately enters **Fail-Closed** (`!` badge).
   - Close the host IWA window manually (`×`) in **Tailnet**/**Exit Node** mode to confirm **Fail-Closed** blocks targeted traffic until **Relaunch Engine** / **Switch to Default**; test **Fail-Open** in **Settings** to confirm automatic fallback to `Default`.
