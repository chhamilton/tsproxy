import "../wasm/wasm_exec.js";
import {
  AdminPortInbound,
  AdminRpcRequest,
  ClockStats,
  EngineStatus,
  LocalNetworkPermissionState,
  PeerInfo,
  ProxyMode,
  TailscalePrefs,
  UdpBridgeDiagnostics,
  resolveControlUrl,
} from "@tsproxy/shared";
import { CorpRelayV4Server } from "../net/corp-relay-v4.js";
import { LocalNetworkPermissionMonitor } from "../net/local-network-permission.js";
import { ModeAwareDialer } from "../net/mode-dialer.js";
import {
  NetworkRecoveryScheduler,
  NetworkRefreshResult,
} from "../net/network-recovery.js";
import { DirectTcpDialer, Socks5Server } from "../net/socks5.js";
import { DirectSocketsUdpBridge } from "../net/udp-bridge.js";
import { WasmTailscaleDialer } from "../net/wasm-dialer.js";
import { ReadonlyWsServer } from "../net/ws-server.js";
import { IwaStateStore } from "../storage/state.js";
import { combineErrorMessages, resolveBackendState, retryPreferredPort } from "./status-helpers.js";

type WorkerRpcSource = "window" | "admin";

type WorkerInbound =
  | { type: "init"; clockSab: SharedArrayBuffer | null; extensionId: string }
  | { type: "rpc"; req: AdminRpcRequest; source?: WorkerRpcSource }
  | { type: "network-event"; reason: string }
  | { type: "local-network-permission"; state: LocalNetworkPermissionState }
  | { type: "shutdown" };

type WorkerOutbound =
  | Exclude<AdminPortInbound, { type: "RPC_RESPONSE" }>
  | (Extract<AdminPortInbound, { type: "RPC_RESPONSE" }> & { source?: WorkerRpcSource });

interface WasmSnapshotPayload {
  backendState: EngineStatus["backendState"];
  controlUrl: string;
  tailscaleVersion?: string;
  tailnetName?: string;
  magicDnsSuffix: string;
  searchDomains: string[];
  splitDnsDomains?: string[];
  derpHosts: string[];
  selfNode: PeerInfo | null;
  peers: PeerInfo[];
  acceptedSubnets: string[];
  activeExitNode: { id: string; label: string } | null;
  browseToUrl: string | null;
  healthWarnings?: string[];
  errorMessage: string | null;
}

const store = new IwaStateStore({
  onStorageErrorChange: () => {
    broadcastAll();
  },
});
let clockSab: SharedArrayBuffer | null = null;
let socksServer: Socks5Server | null = null;
let wsServer: ReadonlyWsServer | null = null;
let sshRelayServer: CorpRelayV4Server | null = null;
let udpBridge: DirectSocketsUdpBridge | null = null;
let wasmEngine: WasmTailscaleEngineHandle | null = null;
let latestWasmSnapshot: WasmSnapshotPayload | null = null;
let syncedProxyMode: ProxyMode = "default";
let syncedFailClosed = false;

let wsBindError: string | null = null;
let socksBindError: string | null = null;
let wasmError: string | null = null;
let udpProbeError: string | null = null;
let localNetworkPermission: LocalNetworkPermissionState = "unknown";
let networkOffline = typeof navigator !== "undefined" && navigator.onLine === false;
let pendingUdpUpgrade = false;
let storeInitialized = false;
let isShuttingDown = false;
let wasmRuntimeLoadPromise: Promise<void> | null = null;
let networkListenersAttached = false;
let engineGen = 0;
let engineStartChain: Promise<void> = Promise.resolve();
let wasmReadyPromise: Promise<void> | null = null;
let inviteExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let lastSeenWakeJumps = 0;
let lastHeartbeatIntervalWall = Date.now();

function setNetworkOffline(next: boolean): void {
  if (networkOffline === next) {
    return;
  }
  networkOffline = next;
  broadcastAll();
}

const localNetPermMonitor = new LocalNetworkPermissionMonitor({
  onChange: (next) => {
    handleLocalNetworkPermissionUpdate(next);
  },
});

const networkRecovery = new NetworkRecoveryScheduler({
  refresh: async (reason, forceReset): Promise<NetworkRefreshResult | null> => {
    if (reason === "offline") {
      setNetworkOffline(true);
    } else if (reason !== "poll") {
      udpBridge?.kickRecovery();
    }
    const eng = wasmEngine;
    if (!eng?.refreshNetwork) {
      return null;
    }
    try {
      const raw = await eng.refreshNetwork(reason, forceReset);
      if (typeof raw !== "string" || !raw) {
        return null;
      }
      const res = JSON.parse(raw) as NetworkRefreshResult;
      const browserOffline = typeof navigator !== "undefined" && navigator.onLine === false;
      if (reason === "offline" || browserOffline || (!res.hasIP && !res.healthy)) {
        setNetworkOffline(true);
      } else if (res.hasIP || res.healthy) {
        setNetworkOffline(false);
      }
      return res;
    } catch {
      return null;
    }
  },
  isRunning: () => Boolean(wasmEngine && latestWasmSnapshot?.backendState === "Running"),
});

function attachNetworkListenersOnce(): void {
  if (networkListenersAttached || typeof self.addEventListener !== "function") {
    return;
  }
  networkListenersAttached = true;
  self.addEventListener("online", () => {
    setNetworkOffline(false);
    networkRecovery.triggerRecovery("online");
  });
  self.addEventListener("offline", () => {
    setNetworkOffline(true);
    networkRecovery.notifyOffline();
  });
  self.navigator?.connection?.addEventListener("change", () => {
    networkRecovery.triggerRecovery("connection-change");
  });
}

function combinedErrorMessage(): string | null {
  return combineErrorMessages([
    wsBindError,
    socksBindError,
    wasmError,
    store.getLastWriteError(),
    latestWasmSnapshot?.errorMessage,
  ]);
}

function postInbound(msg: WorkerOutbound): void {
  self.postMessage(msg);
}

function readClockStats(): ClockStats | undefined {
  if (!clockSab) return undefined;
  const i32 = new Int32Array(clockSab, 0, 4);
  const i64 = new BigInt64Array(clockSab, 16, 2);
  const lastTick = Number(Atomics.load(i64, 0));
  return {
    ticks: Atomics.load(i32, 1),
    maxDriftMs: Atomics.load(i32, 2),
    lastTickAt: lastTick || Date.now(),
  };
}

function handleLocalNetworkPermissionUpdate(next: LocalNetworkPermissionState): void {
  localNetworkPermission = next;
  if (isShuttingDown || !storeInitialized) {
    return;
  }
  const directUdpPref = store.getState().prefs.directUdp ?? true;
  if (next === "granted") {
    udpProbeError = null;
    if (directUdpPref && !udpBridge && !pendingUdpUpgrade && wasmReadyPromise !== null) {
      pendingUdpUpgrade = true;
      wasmReadyPromise = startWasmEngineInstance(store.getState().prefs);
    }
  } else if (next === "denied") {
    if (directUdpPref) {
      udpProbeError = "Local network permission denied";
      if (udpBridge !== null) {
        wasmReadyPromise = startWasmEngineInstance(store.getState().prefs);
      }
    }
  } else if (next === "prompt") {
    if (directUdpPref && !udpBridge) {
      udpProbeError = "Local network permission required for direct P2P";
    }
  }
  broadcastAll();
}

function buildUdpDiag(): UdpBridgeDiagnostics {
  if (udpBridge) {
    return { ...udpBridge.getDiagnostics(), enabled: true, localNetworkPermission };
  }
  const directUdpPref = store.getState().prefs.directUdp ?? true;
  return {
    available: typeof UDPSocket === "function",
    enabled: false,
    activeSockets: 0,
    txPackets: 0,
    rxPackets: 0,
    txDropped: 0,
    rxDropped: 0,
    txErrors: 0,
    rebinds: 0,
    localNetworkPermission,
    lastError: directUdpPref
      ? (udpProbeError ??
        (localNetworkPermission === "prompt"
          ? "Local network permission required for direct P2P"
          : localNetworkPermission === "denied"
            ? "Local network permission denied"
            : null))
      : null,
  };
}

function buildStatus(): EngineStatus {
  const st = store.getState();
  const snap = latestWasmSnapshot;

  const backendState = resolveBackendState({
    snapshotState: snap?.backendState,
    wasmError,
    socksBindError,
  });
  const socksStats = socksServer?.getStats();

  return {
    instanceId: st.instanceId,
    label: st.label,
    appVersion: __TSPROXY_CONFIG__.appVersion,
    tailscaleVersion: snap?.tailscaleVersion || undefined,
    engineMode: "tailscale",
    backendState,
    networkOffline,
    controlUrl: snap?.controlUrl || resolveControlUrl(st.prefs.controlUrl),
    tailnetName: snap?.tailnetName || undefined,
    magicDnsSuffix: snap?.magicDnsSuffix ?? "",
    searchDomains: snap?.searchDomains ?? [],
    splitDnsDomains: snap?.splitDnsDomains ?? [],
    derpHosts: snap?.derpHosts ?? [],
    socksPort: socksServer?.getPort() ?? null,
    controlPort: wsServer?.getPort() ?? null,
    selfNode: snap?.selfNode ?? null,
    peers: snap?.peers ?? [],
    acceptedSubnets: snap?.acceptedSubnets ?? [],
    activeExitNode: snap?.activeExitNode ?? null,
    prefs: { ...st.prefs },
    browseToUrl: snap?.browseToUrl ?? null,
    healthWarnings: snap?.healthWarnings,
    errorMessage: combinedErrorMessage(),
    clockStats: readClockStats(),
    wsDiag: wsServer?.getDiagnostics(),
    socksDiag: socksStats
      ? {
          totalConnections: socksStats.totalConnections,
          activeConnections: socksStats.activeConnections,
          lastError: socksStats.lastError,
          lastErrorAt: socksStats.lastErrorAt,
        }
      : undefined,
    udpDiag: buildUdpDiag(),
    sshRelayConfig: { ...st.sshRelay },
    sshRelayDiag: sshRelayServer?.getDiagnostics(),
    effectiveProxyMode: syncedProxyMode,
    sharedClients: store.listSharedClients(),
    pendingInvite: store.getPendingInviteStatus(),
  };
}

function broadcastAll(): void {
  const snapshot = buildStatus();
  postInbound({ type: "STATUS_UPDATE", status: snapshot });
  void wsServer?.broadcastStatus(snapshot);
}

async function fetchDecompressedWasmResponse(): Promise<Response> {
  const resp = await fetch("/wasm/tsproxy.wasm.gz");
  if (!resp.ok) {
    throw new Error(`Failed to fetch /wasm/tsproxy.wasm.gz: HTTP ${resp.status}`);
  }
  if (!resp.body) {
    throw new Error("Response body missing for /wasm/tsproxy.wasm.gz");
  }
  const decompressed = resp.body.pipeThrough(new DecompressionStream("gzip"));
  return new Response(decompressed, {
    status: 200,
    headers: { "Content-Type": "application/wasm" },
  });
}

async function instantiateGoWasm(
  importObject: WebAssembly.Imports
): Promise<WebAssembly.WebAssemblyInstantiatedSource> {
  try {
    // Do not call resp.clone() on a DecompressionStream response; that tees
    // and retains the entire ~27 MB uncompressed stream in JS heap.
    const streamedResp = await fetchDecompressedWasmResponse();
    return await WebAssembly.instantiateStreaming(streamedResp, importObject);
  } catch {
    const fallbackResp = await fetchDecompressedWasmResponse();
    const bytes = await fallbackResp.arrayBuffer();
    return await WebAssembly.instantiate(bytes, importObject);
  }
}

function ensureWasmRuntimeLoaded(): Promise<void> {
  if (!wasmRuntimeLoadPromise) {
    wasmRuntimeLoadPromise = (async () => {
      const go = new Go();
      const { instance } = await instantiateGoWasm(go.importObject);

      const loadedPromise = new Promise<void>((resolve) => {
        if (globalThis.__tsproxyWasmReady && globalThis.__tsproxyCreateEngine) {
          resolve();
          return;
        }
        globalThis.__tsproxyOnWasmLoaded = () => {
          resolve();
        };
      });

      void go.run(instance).catch((err) => {
        wasmError = `WASM runtime exited: ${(err as Error).message || String(err)}`;
        wasmEngine = null;
        wasmRuntimeLoadPromise = null;
        networkRecovery.stop();
        broadcastAll();
      });

      await loadedPromise;
      if (!globalThis.__tsproxyCreateEngine) {
        throw new Error("WASM runtime started without registering __tsproxyCreateEngine");
      }

      attachNetworkListenersOnce();
    })().catch((err) => {
      wasmRuntimeLoadPromise = null;
      throw err;
    });
  }
  return wasmRuntimeLoadPromise;
}

function startWasmEngineInstance(prefs: TailscalePrefs): Promise<void> {
  if (isShuttingDown) {
    return Promise.resolve();
  }
  const gen = ++engineGen;
  const next = engineStartChain
    .catch(() => {})
    .then(() => runStartWasmEngineInstance(gen, prefs));
  engineStartChain = next;
  return next;
}

async function runStartWasmEngineInstance(gen: number, prefs: TailscalePrefs): Promise<void> {
  if (gen !== engineGen || isShuttingDown) {
    return;
  }
  const prevEngine = wasmEngine;
  wasmEngine = null;
  if (prevEngine) {
    await prevEngine.shutdown().catch(() => {});
  }
  if (udpBridge) {
    udpBridge.closeAll();
    udpBridge = null;
  }
  if (gen !== engineGen || isShuttingDown) {
    return;
  }

  let activeUdpBridge: DirectSocketsUdpBridge | undefined;
  try {
    await ensureWasmRuntimeLoaded();
    if (gen !== engineGen || isShuttingDown) {
      return;
    }

    udpProbeError = null;
    if (prefs.directUdp !== false) {
      const candidateUdp = new DirectSocketsUdpBridge({
        onDiagnosticChange: () => {
          if (gen === engineGen && !isShuttingDown) {
            broadcastAll();
          }
        },
        onRebindNeeded: () => {
          if (gen === engineGen && !isShuttingDown) {
            networkRecovery.triggerRecovery("udp-rebind");
          }
        },
      });
      if (await candidateUdp.probeAvailability()) {
        if (gen !== engineGen || isShuttingDown) {
          candidateUdp.closeAll();
          return;
        }
        const probedPerm = candidateUdp.getDiagnostics().localNetworkPermission;
        if (probedPerm && probedPerm !== "unknown") {
          localNetworkPermission = probedPerm;
        }
        udpBridge = candidateUdp;
        activeUdpBridge = candidateUdp;
      } else {
        if (gen !== engineGen || isShuttingDown) {
          candidateUdp.closeAll();
          return;
        }
        const probedPerm = candidateUdp.getDiagnostics().localNetworkPermission;
        if (probedPerm && probedPerm !== "unknown") {
          localNetworkPermission = probedPerm;
        }
        udpBridge = null;
        udpProbeError = candidateUdp.getDiagnostics().lastError;
        console.warn(
          "Direct Sockets UDPSocket unavailable; falling back to DERP-only mode:",
          udpProbeError
        );
      }
    }
    if (gen !== engineGen || isShuttingDown) {
      activeUdpBridge?.closeAll();
      if (udpBridge === activeUdpBridge) {
        udpBridge = null;
      }
      activeUdpBridge = undefined;
      return;
    }

    const handle = await globalThis.__tsproxyCreateEngine!({
      stateStorage: {
        getState: (key: string) => store.getTailscaleState(key),
        setState: (key: string, valHex: string) => store.setTailscaleState(key, valHex),
      },
      prefsJson: JSON.stringify({
        ...prefs,
        controlUrl: resolveControlUrl(prefs.controlUrl),
      }),
      callbacks: {
        onSnapshot: (rawJson: string) => {
          if (gen !== engineGen || isShuttingDown) {
            return;
          }
          try {
            latestWasmSnapshot = JSON.parse(rawJson) as WasmSnapshotPayload;
            wasmError = null;
            broadcastAll();
          } catch (err) {
            wasmError = `Invalid WASM snapshot: ${(err as Error).message}`;
            broadcastAll();
          }
        },
        onPanic: (errMsg: string) => {
          if (gen !== engineGen || isShuttingDown) {
            return;
          }
          wasmError = `Tailscale WASM panic: ${errMsg}`;
          wasmEngine = null;
          networkRecovery.stop();
          broadcastAll();
        },
      },
      udpBridge: activeUdpBridge,
    });

    if (gen !== engineGen || isShuttingDown) {
      await handle.shutdown?.().catch(() => {});
      activeUdpBridge?.closeAll();
      if (udpBridge === activeUdpBridge) {
        udpBridge = null;
      }
      activeUdpBridge = undefined;
      return;
    }
    if (handle.error) {
      throw new Error(handle.error);
    }
    wasmEngine = handle;
    wasmError = null;
    networkRecovery.start();
    broadcastAll();
  } catch (err) {
    activeUdpBridge?.closeAll();
    if (activeUdpBridge && udpBridge === activeUdpBridge) {
      udpBridge = null;
    }
    if (gen !== engineGen || isShuttingDown) {
      return;
    }
    wasmError = `WASM engine init failed: ${(err as Error).message || String(err)}`;
    broadcastAll();
  } finally {
    if (gen === engineGen) {
      pendingUdpUpgrade = false;
    }
  }
}

async function handleInit(msg: Extract<WorkerInbound, { type: "init" }>): Promise<void> {
  clockSab = msg.clockSab;
  const st = await store.init();
  storeInitialized = true;
  syncedProxyMode = st.lastProxyMode;
  syncedFailClosed = false;

  wsServer = new ReadonlyWsServer(
    msg.extensionId,
    () => store.getState().instanceId,
    () => buildStatus(),
    {
      authenticateClient: (params) => store.authenticateClient(params),
      authenticatePair: (params) => store.authenticatePair(params),
      isClientAuthorized: (clientId) => store.isClientAuthorized(clientId),
      onClientConnected: (clientId) => {
        store.setClientConnected(clientId, true);
        broadcastAll();
      },
      onClientDisconnected: (clientId) => {
        store.setClientConnected(clientId, false);
        broadcastAll();
      },
      onDiagnosticChange: () => {
        broadcastAll();
      },
    }
  );

  try {
    const boundPort =
      st.controlPort >= 32768 && st.controlPort <= 65535
        ? await retryPreferredPort(
            6,
            250,
            () => wsServer!.start(st.controlPort, { allowFallback: false }),
            () => wsServer!.start(st.controlPort)
          )
        : await wsServer.start(st.controlPort);
    await store.setControlPort(boundPort);
    wsBindError = null;
  } catch (err) {
    wsBindError = `Control WS bind failed: ${(err as Error).message}`;
  }

  const tailscaleDialer = new WasmTailscaleDialer(() => wasmEngine);
  const directDialer = new DirectTcpDialer({
    getForbiddenSelfPorts: () =>
      [wsServer?.getPort(), socksServer?.getPort(), sshRelayServer?.getPort()].filter(
        (p): p is number => typeof p === "number" && p > 0
      ),
  });
  socksServer = new Socks5Server(tailscaleDialer, undefined, () => broadcastAll());
  try {
    await socksServer.start();
    socksBindError = null;
  } catch (err) {
    socksBindError = `SOCKS5 bind failed: ${(err as Error).message}`;
  }

  const modeDialer = new ModeAwareDialer({
    tailscaleDialer,
    directDialer,
    getRouteContext: () => {
      const cur = buildStatus();
      return {
        proxyMode: syncedProxyMode,
        failClosed: syncedFailClosed,
        engine: cur,
      };
    },
    onRouteSelected: (host, port, decision) => {
      sshRelayServer?.recordRoute(`${decision.action} -> ${host}:${port} (${decision.reason})`);
    },
  });
  sshRelayServer = new CorpRelayV4Server(modeDialer, {
    onDiagnosticChange: () => {
      broadcastAll();
    },
  });
  sshRelayServer.setEnabledState(st.sshRelay.enabled);
  if (st.sshRelay.enabled) {
    try {
      const controlPort = wsServer?.getPort() ?? st.controlPort;
      const excludePorts = controlPort ? [controlPort] : [];
      const boundPort = await retryPreferredPort(
        6,
        250,
        () =>
          sshRelayServer!.start(st.sshRelay.port, {
            allowFallback: false,
            excludePorts,
          }),
        () =>
          sshRelayServer!.start(st.sshRelay.port, {
            allowFallback: true,
            excludePorts,
          })
      );
      if (boundPort !== st.sshRelay.port) {
        await store.updateSshRelayConfig({ port: boundPort });
      }
    } catch {
      // Diagnostic error already recorded on sshRelayServer
    }
  }

  const monitoredPerm = await localNetPermMonitor.start();
  if (monitoredPerm !== "unknown" || localNetworkPermission === "unknown") {
    localNetworkPermission = monitoredPerm;
  }

  // Announce immediately so the extension launch handshake completes well within its timeout
  // while Go/WASM loads and initializes asynchronously.
  postInbound({ type: "ANNOUNCE", status: buildStatus() });

  wasmReadyPromise = startWasmEngineInstance(st.prefs);
  networkRecovery.start();

  lastHeartbeatIntervalWall = Date.now();
  if (clockSab) {
    lastSeenWakeJumps = Atomics.load(new Int32Array(clockSab, 0, 4), 3);
  }
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
  }
  heartbeatTimer = setInterval(() => {
    const nowWall = Date.now();
    let wakeJump = nowWall - lastHeartbeatIntervalWall > 15_000;
    lastHeartbeatIntervalWall = nowWall;
    if (clockSab) {
      const wakeCount = Atomics.load(new Int32Array(clockSab, 0, 4), 3);
      if (wakeCount !== lastSeenWakeJumps) {
        lastSeenWakeJumps = wakeCount;
        wakeJump = true;
      }
    }
    if (wakeJump) {
      networkRecovery.triggerRecovery("wake-jump");
    }
    broadcastAll();
  }, 5000);
}

async function requireEngine(): Promise<WasmTailscaleEngineHandle> {
  if (!wasmEngine && wasmReadyPromise) {
    await wasmReadyPromise;
  }
  if (!wasmEngine) {
    throw new Error(wasmError ?? "Tailscale WASM engine is unavailable");
  }
  return wasmEngine;
}

async function handleRpc(req: AdminRpcRequest, source?: WorkerRpcSource): Promise<void> {
  try {
    let result: unknown = undefined;
    switch (req.method) {
      case "engine.up": {
        const eng = await requireEngine();
        await eng.up();
        result = buildStatus();
        break;
      }
      case "engine.down": {
        const eng = await requireEngine();
        await eng.down();
        result = buildStatus();
        break;
      }
      case "engine.login": {
        const eng = await requireEngine();
        await eng.login(req.params?.authKey ?? "");
        result = { ok: true };
        break;
      }
      case "engine.logout": {
        const eng = await requireEngine();
        await eng.logout();
        result = { ok: true };
        break;
      }
      case "engine.setPrefs": {
        const prevDirectUdp = store.getState().prefs.directUdp ?? true;
        const updated = await store.updatePrefs(req.params);
        const nextDirectUdp = updated.directUdp ?? true;
        if (prevDirectUdp !== nextDirectUdp) {
          wasmReadyPromise = startWasmEngineInstance(updated);
          await wasmReadyPromise;
          if (!wasmEngine || wasmError) {
            throw new Error(wasmError ?? "Tailscale WASM engine failed to restart");
          }
        } else {
          const eng = await requireEngine();
          await eng.setPrefs(
            JSON.stringify({
              ...updated,
              controlUrl: resolveControlUrl(updated.controlUrl),
            })
          );
        }
        broadcastAll();
        result = updated;
        break;
      }
      case "engine.setLabel": {
        const label = await store.setLabel(req.params.label);
        broadcastAll();
        result = { label };
        break;
      }
      case "engine.ping": {
        const eng = await requireEngine();
        const raw = await eng.ping(req.params.peerId);
        result = JSON.parse(raw) as unknown;
        break;
      }
      case "engine.refreshNetwork": {
        await requireEngine();
        result = await networkRecovery.triggerImmediate(
          req.params?.reason ?? "rpc",
          req.params?.forceReset ?? true
        );
        break;
      }
      case "engine.revokeClient": {
        const removed = await store.revokeClient(req.params.clientId);
        await wsServer?.disconnectClient(req.params.clientId, "Revoked by host profile");
        broadcastAll();
        result = { removed };
        break;
      }
      case "engine.revokeAllClients": {
        if (inviteExpiryTimer !== null) {
          clearTimeout(inviteExpiryTimer);
          inviteExpiryTimer = null;
        }
        await store.revokeAllClients();
        await wsServer?.disconnectAll("All clients revoked by host profile");
        broadcastAll();
        result = { pendingInvite: null };
        break;
      }
      case "engine.createInvite": {
        const invite = await store.createInvite();
        if (inviteExpiryTimer !== null) {
          clearTimeout(inviteExpiryTimer);
          inviteExpiryTimer = null;
        }
        const delayMs = Math.max(50, invite.expiresAt - Date.now() + 50);
        inviteExpiryTimer = setTimeout(() => {
          inviteExpiryTimer = null;
          broadcastAll();
        }, delayMs);
        broadcastAll();
        result = { invite };
        break;
      }
      case "engine.getStatus": {
        result = buildStatus();
        break;
      }
      case "engine.minimize": {
        result = { handledByExtension: true };
        break;
      }
      case "engine.requestLocalNetworkPermission": {
        const state = await localNetPermMonitor.refresh();
        handleLocalNetworkPermissionUpdate(state);
        result = { state };
        break;
      }
      case "sshRelay.setConfig": {
        const cur = store.getState().sshRelay;
        const nextEnabled =
          req.params.enabled !== undefined ? Boolean(req.params.enabled) : cur.enabled;
        const explicitPort = req.params.port;
        if (nextEnabled) {
          const requestedPort = explicitPort ?? cur.port;
          const allowFallback = explicitPort === undefined;
          const controlPort = wsServer?.getPort() ?? store.getState().controlPort;
          const excludePorts = controlPort ? [controlPort] : [];
          let boundPort = requestedPort;
          if (sshRelayServer) {
            try {
              boundPort = await sshRelayServer.start(requestedPort, {
                allowFallback,
                excludePorts,
              });
            } catch (err) {
              sshRelayServer.setEnabledState(cur.enabled);
              broadcastAll();
              throw err;
            }
          }
          let updated;
          try {
            updated = await store.updateSshRelayConfig({
              enabled: true,
              port: boundPort,
            });
          } catch (err) {
            if (!cur.enabled && sshRelayServer) {
              sshRelayServer.setEnabledState(false);
              await sshRelayServer.stop().catch(() => {});
            }
            broadcastAll();
            throw err;
          }
          broadcastAll();
          result = { config: updated, diag: sshRelayServer?.getDiagnostics() };
        } else {
          const updated = await store.updateSshRelayConfig({
            enabled: false,
            ...(explicitPort !== undefined ? { port: explicitPort } : {}),
          });
          if (sshRelayServer) {
            sshRelayServer.setEnabledState(false);
            await sshRelayServer.stop();
          }
          broadcastAll();
          result = { config: updated, diag: sshRelayServer?.getDiagnostics() };
        }
        break;
      }
      case "proxy.syncMode": {
        syncedProxyMode = req.params.mode;
        syncedFailClosed = Boolean(req.params.failClosed);
        await store.setLastProxyMode(req.params.mode);
        broadcastAll();
        result = { ok: true };
        break;
      }
      case "control.ping": {
        result = { ts: Date.now(), clockStats: readClockStats() };
        break;
      }
    }
    postInbound({ type: "RPC_RESPONSE", reqId: req.reqId, ok: true, result, source });
  } catch (err) {
    postInbound({
      type: "RPC_RESPONSE",
      reqId: req.reqId,
      ok: false,
      error: (err as Error).message || String(err),
      source,
    });
  }
}

async function handleShutdown(): Promise<void> {
  isShuttingDown = true;
  ++engineGen;
  localNetPermMonitor.stop();
  networkRecovery.stop();
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (inviteExpiryTimer !== null) {
    clearTimeout(inviteExpiryTimer);
    inviteExpiryTimer = null;
  }
  udpBridge?.closeAll();
  await engineStartChain.catch(() => {});
  await Promise.allSettled([
    socksServer?.stop(),
    sshRelayServer?.stop(),
    wsServer?.stop(),
    wasmEngine?.shutdown(),
  ]);
  await store.flushTailscaleState();
}

self.onmessage = (ev: MessageEvent<WorkerInbound>) => {
  const msg = ev.data;
  if (msg.type === "init") {
    void handleInit(msg);
  } else if (msg.type === "rpc") {
    void handleRpc(msg.req, msg.source);
  } else if (msg.type === "network-event") {
    if (msg.reason === "offline") {
      setNetworkOffline(true);
      networkRecovery.notifyOffline();
    } else if (msg.reason === "online") {
      setNetworkOffline(false);
      networkRecovery.triggerRecovery("online", true);
    } else if (msg.reason === "visible") {
      if (typeof navigator !== "undefined") {
        setNetworkOffline(navigator.onLine === false);
      }
      networkRecovery.triggerRecovery("visible", false);
    } else {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        setNetworkOffline(true);
      }
      networkRecovery.triggerRecovery(msg.reason, true);
    }
  } else if (msg.type === "local-network-permission") {
    handleLocalNetworkPermissionUpdate(msg.state);
  } else if (msg.type === "shutdown") {
    void handleShutdown();
  }
};
