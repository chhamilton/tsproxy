# Future Workstream: ChromeOS `vpnProvider` & DERP-Only Modes

> **Status:** Deferred / exploratory (not scheduled). Recorded for future design reference; no runtime changes exist yet.

## Target Scope & Policy Constraint

- ChromeOS restricts `chrome.vpnProvider` to the **first signed-in (primary) profile** and routes matching L3 traffic from **all signed-in profiles** through the shared `chronos` network namespace and `shill` routing table.
- Corporate policy prohibits running a personal VPN inside a corp primary profile, even though `vpnProvider` is technically permitted there.
- Accordingly, `vpnProvider` modes apply **only when a personal ChromeOS profile is the primary login**. Proxy Mode (`chrome.proxy` + SOCKS5) remains the universal path when corp is primary, on secondary profiles, or when multi-tailnet `Combined` routing is needed.

## Candidate Modes

| Mode | Runtime | Transport | ChromeOS Scope | Priority |
| --- | --- | --- | --- | --- |
| **Proxy (current)** | Extension + IWA | Direct UDP P2P (+ DERP) | Any profile, multi-profile sharing, `Combined` tailnets | Active |
| **Mode 2: System VPN + P2P** | Extension (`vpnProvider`) + IWA (`/tun` WS) | Direct UDP P2P (+ DERP) | Personal primary profile; system-wide L3 + native DNS | Preferred candidate |
| **Mode 3: Standalone DERP VPN** | Extension only (`vpnProvider` + bundled WASM) | DERP-over-WebSocket only | Personal primary profile; zero-IWA install | Lower priority |

### Mode 2 — Native `vpnProvider` + IWA P2P (Preferred)

- **Data plane:** Replace the fake TUN + gVisor `netstack` binding in `tsproxy-wasm` with a Go `tun.Device` adapter wired to `wgengine.Config.Tun`. Stream raw L3 IPv4/IPv6 packets between `chrome.vpnProvider` (`onPacketReceived` / `sendPacket`) and the IWA worker over an **authenticated binary loopback WebSocket** (`ws://127.0.0.1:<port>/tun`).
  - Do **not** use `chrome.runtime.Port` (`externally_connectable`) for packets — it is JSON-only and forces Base64 overhead per packet.
  - Keepalive heartbeats (`<25s`) on the active WebSocket natively keep the MV3 service worker awake in Chrome 116+.
- **Native DNS & SSH:** Pass Tailscale DNS configuration via `chrome.vpnProvider.setParameters({ dnsServers: ["100.100.100.100"], domainSearch: [...] })`. Native Terminal SSH and non-browser tools traverse L3 directly, removing the need for the Corp Relay v4 SSH workaround while System VPN is active.
- **Exit Node routing-loop caveat (no `SO_MARK`):**
  - Split-tunnel Tailnet + Subnet routes (`inclusionList: ["100.64.0.0/10", "fd7a:115c:a1e0::/48", <subnets>]`) avoid loops naturally.
  - In Exit Node mode (`inclusionList: ["0.0.0.0/0"]`), Direct Sockets `UDPSocket` and browser `WebSocket`/`fetch` cannot set `fwmark`/`SO_MARK`. `exclusionList` must explicitly exclude control server IPs, DERP/STUN IPs, the exit node's direct endpoint IP, and LAN CIDRs when `allowLan` is enabled.
  - Dynamic `setParameters` updates for roaming peers reset the `shill` interface and disrupt active flows, so expect reliable direct UDP to the exit node itself while arbitrary public peers may remain on DERP unless pre-excluded.

### Mode 3 — Extension-Only DERP `vpnProvider` (MeshBook-Style, Lower Priority)

- **Build:** Bundle a separate DERP-only Go WASM binary inside the extension (`ts_omit_udptransport,ts_omit_nattraversal`, omitting `netstack` if strictly L3 TUN; ~5–5.5 MB gzipped). Proxy Mode is unavailable without an IWA because extensions cannot open `TCPServerSocket`.
- **MV3 lifecycle & review friction:**
  - Extension service workers cannot spawn nested `Worker`s and terminate after 30s idle (shorter than Tailscale's 60s DERP keepalive). Avoiding single-thread contention requires an explicit `<20s` keepalive or a `chrome.offscreen` document hosting a `DedicatedWorker`.
  - Offscreen documents cannot access `chrome.vpnProvider` directly, requiring the service worker to shuttle transferable `ArrayBuffer`s over `BroadcastChannel` or `MessageChannel`.
  - Chrome Web Store scrutinizes `offscreen` justifications and `wasm-unsafe-eval`.
- **Node identity split:** If Extension-only mode stores keys in `chrome.storage.local` and the IWA stores keys in `IndexedDB`, installing the IWA later registers a duplicate Tailscale device unless `ipn.StateStore` is centralized in the extension and proxied to the IWA.
- **Trade-off:** High engineering, review, and maintenance cost for incremental value over Mode 2 (zero-IWA convenience already covered by MeshBook).

## Rejected Approach: Sharing One Compressed WASM from Extension to IWA

Do **not** host a single `tsproxy.wasm.gz` inside the extension and serve it to the IWA:

1. **CSP blocks direct fetch:** `isolated-app://` enforces `default-src 'self'`, `script-src 'self' 'wasm-unsafe-eval'`, and COEP `require-corp`, blocking `fetch("chrome-extension://<id>/...")`. Transfer would require chunking ~6.8 MB over loopback WS (or Base64 over `chrome.runtime.Port`).
2. **Go `wasm_exec.js` ABI skew:** `wasm_exec.js` must stay inside the signed `.swbn` and match the exact Go toolchain and JS↔Go bridge ABI of the `.wasm`. Asynchronous Chrome Web Store vs. GitHub `.swbn` updates would break engine startup on version mismatch.
3. **Trust-boundary erosion:** Executing dynamically injected WASM undermines the Signed Web Bundle integrity model that justifies `direct-sockets` privileges.
4. **Different optimal builds:** The IWA requires `udptransport`, `nattraversal`, and `netstack` (`6.76 MB` gzipped); a standalone DERP L3 extension build does not.

## UX & Multi-Profile Signaling Design

Avoid a flat 3-way mode switcher that collides L7 proxy routing, L3 `shill` routing, and runtime location.

1. **Collapse to two Integration Modes (Settings → Integration Mode, gated by Preflight):**
   - **Browser Proxy Mode** *(default on secondary profiles, non-ChromeOS, or when `vpnProvider` is blocked)*: Existing 5-mode switcher (`Default`, `Direct`, `Tailnet`, `Combined`, `Exit Node`), multi-engine selector, `Clients & Keys`, `SSH / SFTP Relay`, and PAC Fail-Closed alert.
   - **System VPN Mode** *(ChromeOS personal primary profile with `vpnProvider` passing preflight)*:
     - Clean **Connect / Disconnect** toggle synced with ChromeOS Quick Settings VPN.
     - **Exit Node** selector and `Allow LAN` toggle.
     - Optional secondary pill only when a competing proxy is detected: `Browser Proxy: Default | Direct` (since `chrome.proxy` executes above `shill`).
     - Hide proxy-only UI: `Combined`, remote engine import/sharing (other than signaling), `SSH / SFTP Relay`, and PAC Fail-Closed.
2. **Surface P2P vs. DERP as a transport tier, not a mode:**
   - Local IWA connected → `Transport: Direct P2P (IWA)`.
   - If Mode 3 is ever added and IWA is absent → `Transport: DERP Relay (Extension)` with an optional link to install the IWA companion.
3. **Cross-profile `systemVpn` signaling via `ReadonlyWsServer`:**
   - Extend `EngineStatus` with optional `systemVpn?: { active: boolean; mode: "tailnet" | "exit_node"; tailnetName?: string; includedCidrs: string[] }` emitted by the primary profile's engine when `vpnProvider` is active.
   - Paired secondary-profile extensions adapt automatically:
     - Display *"Routed via System VPN (Primary Profile)"* instead of tunneling redundantly over SOCKS5 to the same engine.
     - Simplify their proxy control to **`Default (Corp Proxy)` vs. `Direct (Use System VPN)`**.
     - If running an independent second local IWA on the secondary profile, retain SOCKS5 `Tailnet` mode for the second tailnet while warning on `includedCidrs` overlap or primary `exit_node` nesting.

### Platform Caveats

- **Paired-only visibility:** ChromeOS exposes no `vpnProvider` inspection API to secondary profiles; a secondary profile only receives `systemVpn` if paired to the primary IWA via a `tsproxy://` share URI.
- **Per-profile Secure DNS (DoH):** If a secondary profile enables DoH to a public resolver, browser DNS queries bypass `shill`'s `100.100.100.100` resolver and break `*.ts.net` lookups (unlike SOCKS5h remote DNS).
- **Pre-implementation check:** Verify `typeof chrome.vpnProvider !== "undefined"` and confirm `createConfig` succeeds without policy rejection on the target personal primary ChromeOS profile before starting Mode 2.
