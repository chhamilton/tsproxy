# Release Preflight Checklist (Version Shear & Backwards Compatibility)

Run this checklist **before** initiating any release (`npm run release:bump`, `.swbn` publish, or CWS upload).

Chrome Web Store extension updates and IWA `.swbn` update-manifest rollouts happen on **independent, asynchronous schedules** (and an already-open IWA window only reloads the new bundle on restart). Secondary profiles (`RemoteWsTransport`) also update independently. Both skew directions must keep working without severing tunnels or triggering `fail_closed` loops.

---

## 1. New Extension + Old IWA (CWS updates first)

- [ ] **Capability-gate new features:** Any new RPC method, RPC param (e.g., `port: null`, `syncedDefaultPort`), or UI affordance must be gated via `hasAdminCapability()` (`packages/shared/src/types.ts`).
- [ ] **Treat missing handshake metadata as legacy `v1`:** Older IWAs (e.g., `v0.4.4`) omit `protocolVersion` and `capabilities` on `ANNOUNCE` / `EngineStatus` and ignore `HELLO`.
- [ ] **Keep `tsproxy-admin` port name unchanged:** Never encode versions in `chrome.runtime.connect(..., { name: "tsproxy-admin" })`.
- [ ] **Verify unit tests cover legacy `v0.4.4` IWA payloads** (missing `capabilities` and new optional fields).

## 2. New IWA + Old Extension (IWA updates first)

- [ ] **Keep `ANNOUNCE` / `STATUS_UPDATE` strictly additive:** Only add optional fields to `EngineStatus` and `AdminPortInbound`; never rename, remove, or change the type of existing fields.
- [ ] **Do not require `HELLO` from the extension:** Legacy `v0.4.4` extensions never send `HELLO`; absent `HELLO` must be treated as compatible legacy `v1`.
- [ ] **Accept legacy RPC payloads:** Older extension RPC shapes (`sshRelay.setConfig`, `engine.*`, `proxy.syncMode`) must continue working without throwing or corrupting state.
- [ ] **Protect secondary-profile WebSocket clients (`v: 1`):** Ensure `sanitizeStatusForReadonly()` strips any new admin-only fields and keep `WsHandshakeMessage` `hello.v === 1` backwards-compatible.

## 3. Storage & State Migrations

- [ ] **IWA IndexedDB (`packages/iwa/src/storage/state.ts`):** Existing persisted records from prior releases normalize cleanly without losing tailnet keys, clients, or user settings.
- [ ] **Extension storage (`chrome.storage.local`, `chrome.storage.session`, `chrome.storage.sync`):** Missing or older shapes sanitize cleanly without crashing SW boot.
- [ ] **Manifest permissions:** Avoid adding new CWS permissions unless strictly necessary (new permissions trigger re-approval prompts that disable existing installs).

## 4. Breaking Protocol Changes (Last Resort Only)

- [ ] **Never hard-lock exact `appVersion` equality** between IWA and Extension.
- [ ] **Use protocol floors only for true wire breaks:** Bump `ADMIN_PROTOCOL_VERSION` and raise `MIN_SUPPORTED_IWA_PROTOCOL_VERSION` or `MIN_SUPPORTED_EXTENSION_PROTOCOL_VERSION` only when compatibility cannot be preserved.
- [ ] **Ensure incompatibility is meaningfully surfaced before shipping a floor bump:** Both sides must handle incompatibility without entering an auto-restart / reconnect loop, and surface an explicit *"Update TsProxy IWA / Extension"* message via toolbar badge, popup banner, and IWA window callout.

## 5. Verification Before `release:bump`

- [ ] `npm run typecheck` passes across all workspaces.
- [ ] `npm test` passes (including version-shear regression tests).
- [ ] `npm run test:e2e` passes (or verified in CI before signing).
