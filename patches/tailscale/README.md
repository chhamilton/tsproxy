# Pinned Tailscale Source & Patch Series

`packages/iwa-wasm` builds against a pinned upstream `tailscale/tailscale` commit with a checked-in patch series applied automatically by [`scripts/prepare-tailscale.mjs`](../../scripts/prepare-tailscale.mjs) into the gitignored directory `packages/iwa-wasm/.tailscale-src`.

## Pinned Upstream Revision

- **Repository:** `https://github.com/tailscale/tailscale.git`
- **Commit:** `6f3a7a0da92249fbf42880a18bb4649567fda9cb` (`VERSION.txt`: `1.107.0`)
- **Manifest:** [`tailscale.json`](./tailscale.json)

## Patches

1. **`0001-wgengine-wgengine-magicsock-rename-TestOnlyPacketLis.patch`**
   Renames `TestOnlyPacketListener` to `PacketListener` across `wgengine` and `wgengine/magicsock` so non-test callers can inject a custom UDP `nettype.PacketListener`.
2. **`0002-wgengine-magicsock-net-netcheck-enable-UDP-transport.patch`**
   Enables UDP transport in `wgengine/magicsock` and `net/netcheck` on `js/wasm` when a `PacketListener` is supplied (used by TsProxy's Direct Sockets `UDPSocket` bridge for P2P WireGuard connections).
3. **`0003-derp-derphttp-wgengine-magicsock-keep-WebSocket-DERP.patch`**
   Preserves WebSocket DERP connections across magicsock rebinds so UDP socket errors/rebinds do not unnecessarily drop the control/DERP fallback path on `js/wasm`.
4. **`0004-net-wsconn-nonblocking-close-and-read-on-js-wasm.patch`**
   Makes `wsconn.NetConn`'s `Close()` non-blocking and unblocks `Read()`/`Write()`/deadlines immediately on `js/wasm` so black-holed WebSockets during Wi-Fi switches cannot stall `DisconnectControl()` or DERP reconnects waiting on `coder/websocket`'s close handshake.

## How It Works

Running `npm run prepare:tailscale` (invoked automatically by `build:wasm`, `build:dev`, `build:prod`, and `test:e2e`):

1. Validates `tailscale.json` and hashes `repo`, `ref`, and the exact contents of every listed `.patch` file.
2. Checks `packages/iwa-wasm/.tailscale-src/.tsproxy-patch-stamp`; if the hash matches, exits immediately with no network call.
3. Otherwise, fetches the pinned commit (`git fetch --depth 1 <repo> <ref>`), resets the working tree cleanly, applies each patch in order with `git apply --check` + `git apply`, and writes the new stamp file.

Pass `--force` (`node scripts/prepare-tailscale.mjs --force`) to reset and re-apply patches even when the stamp matches.

## Updating the Pinned Tailscale Commit

1. In a separate clone of `tailscale/tailscale`, fetch the new upstream commit and rebase the 3 patch commits onto it (`git rebase <new-ref>`).
2. Re-export the patches into this directory:
   ```bash
   rm -f patches/tailscale/*.patch
   git -C <tailscale-clone> format-patch --no-signature -o <tsproxy-repo>/patches/tailscale <new-ref>..HEAD
   ```
3. Update `ref`, `version` (matching upstream `VERSION.txt`), and `patches` in `tailscale.json`.
4. Run `npm run prepare:tailscale`, `npm run build:dev`, `npm test`, and `npm run test:e2e`.
