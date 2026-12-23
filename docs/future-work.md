# Future Work (Post-Release Backlog)

Deferred code health, refactoring, and tooling items intentionally left out of the pre-CWS release batches to minimize regression risk.

## Extension (`packages/extension`)

- **Fold `fail-closed-manager.ts` into `fail-closed-notifier.ts` (or a unified `fail-closed.ts`)**: `packages/extension/src/background/fail-closed-manager.ts` (65 lines) is a thin shell whose `DEFAULT_FAIL_CLOSED_NOTIFY_GRACE_MS` constant is only consumed by `fail-closed-notifier.ts`, and `notifyFailOpen()` duplicates `safeNotifCall()`. Unify `FailClosedRecoveryAction` in `packages/extension/src/shared-types.ts` (currently repeated in `fail-closed-notifier.ts`, `App.tsx`, and `config-store.ts`) and share a single `FAIL_CLOSED_ALERT_STORAGE_KEY` constant instead of repeating `"failClosedAlert"` in `fail-closed-manager.ts` and `proxy-controller.ts`.
- **Decompose `RemoteWsTransport.connectNow()`** (`packages/extension/src/background/remote-ws-transport.ts`): Extract `decodeBase64Url32()`, `safeClose()`, `markConnected()` (duplicated for `auth_ok` and `pair.credentials`), and phase handlers (`handleHello`, `handleAuthOk`, `handleSessionEvent`). Standardize `this.failAuth(ws, reason)` on every `4003` close so `authError` is always set before `onclose`. Also extract the stale-timeout close helper duplicated between `ensureConnected()` and `startKeepAlive()`.
- **Validate persisted enum fields** in `packages/extension/src/background/config-store.ts` (`sanitizePersistedConfig`) against `VALID_PROXY_MODES`, `VALID_FAIL_SAFE_MODES`, and `VALID_THEMES`. Move `VALID_RECOVER_ACTIONS` out of `config-store.ts` into command validation.
- **Clear `combinedConflicts` on fail-closed entry** in `packages/extension/src/background/proxy-applier.ts` so stale combined-mode conflict badges do not linger while fail-closed is active.
- **Popup cleanup**:
  - Extract `<AppBanners />` and `formatAutoRestartBanner()` from `packages/extension/src/popup/App.tsx`.
  - Reuse a `TABS` array for the three `<button role="tab">` elements in `App.tsx` (matching `MODES`).
  - Consolidate repeated `style={{ fontSize: "11px" }}` and `.input`-like inline styles (`SshRelayCard.tsx:178-190`) into CSS classes, and reorder `.banner-card` above `.banner-danger`/`.banner-warn` in `packages/extension/src/popup/styles.css`.
  - **Constraint**: Keep the duplicated light-theme CSS token block in `styles.css` until `MIN_IWA_CHROME_VERSION` (`preflight.ts`) is >= 123 (`light-dark()` requires Chrome 123+).
- **Do not unify `LocalPortTransport` and `RemoteWsTransport`**: They use fundamentally different protocols (bidirectional `chrome.runtime.Port` RPC + window lifecycle vs. unidirectional encrypted loopback WebSocket streaming) with no shared pending-RPC map.

## IWA & Shared (`packages/iwa`, `packages/shared`)

- **Modularize `packages/iwa/src/window/main.ts` and add unit tests**: Split DOM view builders, worker RPC/lifecycle management, and admin-port reconnect logic into focused modules.
- **Split long protocol handlers**: `ReadonlyWsServer.handleClient()` (`packages/iwa/src/net/ws-server.ts`) and `CorpRelayV4Server.handleClient()` (`packages/iwa/src/net/corp-relay-v4.ts`) are readable but long; keep `ws-server.ts`'s AES-GCM `serverSeq` monotonicity and status coalescing intact when splitting.
- **Consolidate HTTP/WS upgrade response builders** between `ws-server.ts`, `corp-relay-v4.ts`, and `corp-relay-protocol.ts` into `packages/iwa/src/net/ws-framing.ts`.
- **Small cleanups**:
  - Remove unused `onStatsChange` constructor parameter on `Socks5Server` (`packages/iwa/src/net/socks5.ts`) and unused `dstUsername` parsing in `packages/iwa/src/net/corp-relay-protocol.ts`.
  - Extract `handleSetSshRelayConfig()` from `engine-worker.ts`'s `handleRpc()` switch, and canonicalize duplicated local-network permission error strings in `packages/iwa/src/net/local-network-permission.ts`.
  - Lighten `ModeAwareDialer.getRouteContext` (`packages/iwa/src/worker/engine-worker.ts`) to avoid building full `EngineStatus` on every SSH dial.
  - Centralize the Direct Sockets minimum port constant (`32768..65535`) and `randomControlPort()`.
  - Share an engine-target collector (domains/shortNames/FQDNs) and `matchDomainOrSub` between `packages/shared/src/pac.ts` and `packages/shared/src/routing.ts`, preserving `pac.ts`'s defensive runtime type checks for partially hydrated persisted engines in `fail_closed` mode.
  - Fix `IwaStateStore.init()` dirty-check (`packages/iwa/src/storage/state.ts`) to detect corrupted non-empty `lastProxyMode` strings and re-persist repaired `label`/`clients`.
  - Align `WasmDialer` port validation (`packages/iwa/src/net/wasm-dialer.ts`) with `Number.isInteger` and consistent SOCKS reply codes.

## Go / WASM (`packages/iwa-wasm`)

- Split `createWasmEngine()` (`packages/iwa-wasm/cmd/tsproxy-wasm/main.go`) by extracting `buildJSMethods()`.
- In `packages/iwa-wasm/cmd/tsproxy-wasm/snapshot.go`, deduplicate the repeated `"Machine awaiting approval..."` message and error `json.Marshal` path in `pingPeer()`.
- In `packages/iwa-wasm/cmd/e2e-harness/main.go`, bind `:443` synchronously before `go httpSrv.ServeTLS` instead of sleeping 400ms, and replace the manual slice scan with `slices.Contains`.

## Build, Typecheck, Scripts & CI

- **Enable `tsc` typechecking on test files**: `packages/extension/tsconfig.json` excludes `test/` (and pins `"types": ["chrome"]`) and `packages/shared/tsconfig.json` excludes `test/` (because it doubles as the `rootDir: "src"` build config). Add `tsconfig.typecheck.json` for `shared` and include `test/` + `"node"` types for `extension`.
- **Migrate script CLI parsers to Node 22 `node:util` `parseArgs`**: Hand-rolled arg loops currently live in `build-pages-site.mjs`, `sign-wbn.mjs`, `gen-prod-keys.mjs`, `package-cws.mjs`, `release-bump.mjs`, and `release-sign.mjs` with minor `--flag=val` inconsistencies.
- **Decouple sourcemap check from `--update-manifest-url`** in `packages/iwa/scripts/sign-wbn.mjs` via an explicit `forbidSourcemaps` option.
- **Deduplicate build script plumbing**:
  - Root `package.json` `build:prod` / `build:prod:unsigned` run `sync:version` and `@tsproxy/shared` build twice via `build:cws`.
  - Share the version target list across `scripts/sync-version.mjs`, `scripts/release-bump.mjs`, and `packages/shared/test/version.test.ts`.
  - Merge overlapping assertions between `scripts/test/release-scripts.test.mjs` and `packages/iwa/test/release-signing.test.ts`.
  - Optionally share PNG chunk/CRC32 helpers between offline tools `scripts/gen-icons.mjs` and `scripts/gen-cws-assets.mjs`.
- **E2E & CI ergonomics**:
  - Extract the duplicated IWA install/connect polling loop in `e2e/tests/run-suite.mjs` and decouple sequential test state where practical.
  - Reuse compiled WASM/build artifacts across jobs in `.github/workflows/ci.yml` and `.github/workflows/release.yml` (and mention `.crx` in `release.yml`'s draft notice text).
