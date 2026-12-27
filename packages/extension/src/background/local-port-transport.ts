import {
  ADMIN_PROTOCOL_VERSION,
  AdminCapability,
  AdminPortInbound,
  AdminPortOutbound,
  AdminRpcRequest,
  EXTENSION_ADMIN_CAPABILITIES,
  EngineStatus,
  MIN_SUPPORTED_IWA_PROTOCOL_VERSION,
  ProtocolIncompatibility,
  evaluateAdminProtocolCompatibility,
  randomIdHex,
} from "@tsproxy/shared";
import { AdminRpcBody, LocalIwaLaunchState } from "../shared-types.js";
import { persistSessionKey } from "./config-store.js";

export interface LocalTransportCallbacks {
  onAnnounce: (status: EngineStatus) => void;
  onStatusUpdate: (status: EngineStatus) => void;
  onDisconnected: (reason: string, intentional: boolean) => void;
  onIncompatible?: (incompatibility: ProtocolIncompatibility) => void;
  onLaunchStateChange: (state: LocalIwaLaunchState) => void;
  onLaunchNotInstalled: () => void;
  onWakeDetected?: () => void;
}

export interface LocalPortTransportOptions {
  disconnectGraceMs?: number;
  launchVerifyTimeoutMs?: number;
  watchdogIntervalMs?: number;
  staleThresholdMs?: number;
  pingTimeoutMs?: number;
  wakeGapMs?: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_DISCONNECT_GRACE_MS = 2500;
const DEFAULT_LAUNCH_VERIFY_TIMEOUT_MS = 8000;
const LOCAL_IWA_WIN_ID_STORAGE_KEY = "tsproxyLocalIwaWindowId";
// Keep worst-case watchdog detection (17s + 8s + 3s = 28s) strictly under Chrome's 30s MV3 SW idle limit.
const DEFAULT_WATCHDOG_INTERVAL_MS = 8_000;
const DEFAULT_STALE_THRESHOLD_MS = 17_000;
const DEFAULT_PING_TIMEOUT_MS = 3000;
const DEFAULT_WAKE_GAP_MS = 15_000;

export class LocalPortTransport {
  private port: chrome.runtime.Port | null = null;
  private status: EngineStatus | null = null;
  private incompatibility: ProtocolIncompatibility | null = null;
  private announcedProtocolVersion: number | null = null;
  private announcedCapabilities: AdminCapability[] | null = null;
  private windowId: number | null = null;
  private tabId: number | null = null;
  private lastKnownWindowId: number | null = null;
  private lastWindowMinimized = false;
  private lastInboundAt = 0;
  private launchState: LocalIwaLaunchState = "idle";
  private pendingLaunchWinId: number | null = null;
  private pendingLaunchPromise: Promise<{ ok: boolean; windowId?: number; error?: string }> | null = null;
  private launchVerifyTimer: ReturnType<typeof setTimeout> | null = null;
  private intentionalShutdown = false;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private livenessProbe: Promise<boolean> | null = null;
  private pendingRpcs = new Map<string, PendingRpc>();

  private readonly disconnectGraceMs: number;
  private readonly launchVerifyTimeoutMs: number;
  private readonly watchdogIntervalMs: number;
  private readonly staleThresholdMs: number;
  private readonly pingTimeoutMs: number;
  private readonly wakeGapMs: number;

  constructor(
    private readonly expectedIwaOrigin: string,
    private readonly callbacks: LocalTransportCallbacks,
    options?: LocalPortTransportOptions
  ) {
    this.disconnectGraceMs = options?.disconnectGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS;
    this.launchVerifyTimeoutMs = options?.launchVerifyTimeoutMs ?? DEFAULT_LAUNCH_VERIFY_TIMEOUT_MS;
    this.watchdogIntervalMs = options?.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
    this.staleThresholdMs = options?.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
    this.pingTimeoutMs = options?.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    this.wakeGapMs = options?.wakeGapMs ?? DEFAULT_WAKE_GAP_MS;

    chrome.runtime.onConnectExternal.addListener((port) => {
      this.handleExternalConnect(port);
    });
    if (typeof chrome.runtime?.onMessageExternal?.addListener === "function") {
      chrome.runtime.onMessageExternal.addListener((raw, sender, sendResponse) => {
        const msg = raw as { type?: string } | null;
        if (sender.origin !== this.expectedIwaOrigin || msg?.type !== "DUPLICATE_IWA_CLOSE") {
          return;
        }
        const winId = typeof sender.tab?.windowId === "number" ? sender.tab.windowId : null;
        const tabId = typeof sender.tab?.id === "number" ? sender.tab.id : null;
        const isPrimaryWindow =
          winId === this.windowId || (this.windowId === null && winId === this.lastKnownWindowId);
        if (winId !== null && !isPrimaryWindow) {
          if (tabId !== null && typeof chrome.tabs?.remove === "function") {
            void Promise.resolve(chrome.tabs.remove(tabId)).catch(() => {});
            sendResponse?.({ closed: true });
            return;
          }
          if (typeof chrome.windows?.remove === "function") {
            void Promise.resolve(chrome.windows.remove(winId)).catch(() => {});
            sendResponse?.({ closed: true });
            return;
          }
        }
        sendResponse?.({ closed: false });
      });
    }
    chrome.windows.onRemoved.addListener((closedId) => {
      if (closedId === this.windowId) {
        this.windowId = null;
        this.tabId = null;
      }
      if (closedId === this.lastKnownWindowId) {
        this.lastKnownWindowId = null;
        this.persistLastKnownWindowId(null);
      }
      if (closedId === this.pendingLaunchWinId) {
        this.clearLaunchVerifyTimer();
        this.pendingLaunchWinId = null;
        if (!this.port && this.launchState === "launching") {
          this.setLaunchState("idle");
        }
      }
    });
  }

  isConnected(): boolean {
    return this.port !== null && this.incompatibility === null;
  }

  getIncompatibility(): ProtocolIncompatibility | null {
    return this.incompatibility;
  }

  getStatus(): EngineStatus | null {
    return this.status;
  }

  getWindowId(): number | null {
    return this.windowId;
  }

  getLaunchState(): LocalIwaLaunchState {
    return this.launchState;
  }

  clearLaunchState(): void {
    if (this.launchState === "not_installed") {
      this.setLaunchState("idle");
    }
  }

  wasLastWindowMinimized(): boolean {
    return this.lastWindowMinimized;
  }

  private persistLastKnownWindowId(id: number | null): void {
    persistSessionKey(LOCAL_IWA_WIN_ID_STORAGE_KEY, id);
  }

  async loadPersistedWindowId(): Promise<void> {
    if (this.lastKnownWindowId !== null) return;
    const session = chrome.storage?.session;
    if (!session?.get) return;
    try {
      const data = await session.get([LOCAL_IWA_WIN_ID_STORAGE_KEY]);
      const stored = data?.[LOCAL_IWA_WIN_ID_STORAGE_KEY];
      if (typeof stored === "number" && Number.isFinite(stored)) {
        this.lastKnownWindowId = stored;
      }
    } catch {
      // Ignore storage errors in restricted/mock environments
    }
  }

  private setLaunchState(state: LocalIwaLaunchState): void {
    if (this.launchState !== state) {
      this.launchState = state;
      this.callbacks.onLaunchStateChange(state);
    }
  }

  private clearLaunchVerifyTimer(): void {
    if (this.launchVerifyTimer !== null) {
      clearTimeout(this.launchVerifyTimer);
      this.launchVerifyTimer = null;
    }
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private syncWindowMinimizedState(windowId: number): void {
    if (typeof chrome.windows?.get !== "function") {
      return;
    }
    try {
      void Promise.resolve(chrome.windows.get(windowId))
        .then((win) => {
          if (win && typeof win.state === "string" && (this.windowId === windowId || this.lastKnownWindowId === windowId)) {
            this.lastWindowMinimized = win.state === "minimized";
          }
        })
        .catch(() => {
          // Ignore unavailable/closed window
        });
    } catch {
      // Ignore sync errors in mock/restricted environments
    }
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    this.watchdogTimer = setInterval(() => {
      if (!this.port) {
        this.stopWatchdog();
        return;
      }
      if (this.windowId !== null) {
        this.syncWindowMinimizedState(this.windowId);
      }
      if (Date.now() - this.lastInboundAt >= this.staleThresholdMs) {
        void this.verifyLiveness("Heartbeat timeout");
      }
    }, this.watchdogIntervalMs);
  }

  async checkLivenessIfStale(staleMs = 12_000): Promise<boolean> {
    if (!this.port) {
      return false;
    }
    if (Date.now() - this.lastInboundAt < staleMs) {
      return true;
    }
    return this.verifyLiveness("Stale connection on check");
  }

  private async verifyLiveness(reason: string): Promise<boolean> {
    if (!this.port) {
      return false;
    }
    if (this.livenessProbe) {
      return this.livenessProbe;
    }

    const probePort = this.port;
    const staleGapMs = Date.now() - this.lastInboundAt;
    this.livenessProbe = (async () => {
      try {
        await this.sendRpc({ method: "control.ping" }, this.pingTimeoutMs);
        if (this.port !== probePort) {
          return false;
        }
        this.lastInboundAt = Date.now();
        if (staleGapMs >= this.wakeGapMs) {
          this.callbacks.onWakeDetected?.();
        }
        return true;
      } catch {
        if (this.port === probePort) {
          this.forceDisconnectDeadPort(`Local IWA unresponsive (${reason})`);
        }
        return false;
      } finally {
        this.livenessProbe = null;
      }
    })();

    return this.livenessProbe;
  }

  private forceDisconnectDeadPort(reason: string): void {
    this.stopWatchdog();
    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    if (this.windowId !== null) {
      this.lastKnownWindowId = this.windowId;
      this.persistLastKnownWindowId(this.windowId);
    }
    const oldPort = this.port;
    this.port = null;
    this.status = null;
    this.windowId = null;
    this.tabId = null;
    this.intentionalShutdown = false;
    try {
      oldPort?.disconnect();
    } catch {
      // Ignore already-dead port
    }
    this.rejectAllPending(reason);
    this.callbacks.onDisconnected(reason, false);
  }

  private handleExternalConnect(port: chrome.runtime.Port): void {
    const senderOrigin = port.sender?.origin;
    if (senderOrigin !== this.expectedIwaOrigin || port.name !== "tsproxy-admin") {
      try {
        port.disconnect();
      } catch {
        // Ignore
      }
      return;
    }

    const prevWindowId = this.windowId;
    const prevTabId = this.tabId;
    const nextWindowId =
      typeof port.sender?.tab?.windowId === "number" ? port.sender.tab.windowId : null;
    const nextTabId = typeof port.sender?.tab?.id === "number" ? port.sender.tab.id : null;

    const oldPort = this.port && this.port !== port ? this.port : null;
    this.port = port;
    if (oldPort) {
      this.rejectAllPending("Local engine port replaced");
      try {
        oldPort.disconnect();
      } catch {
        // Ignore
      }
      if (prevWindowId !== null && nextWindowId !== null && prevWindowId !== nextWindowId) {
        if (prevTabId !== null && typeof chrome.tabs?.remove === "function") {
          void Promise.resolve(chrome.tabs.remove(prevTabId)).catch(() => {});
        } else if (typeof chrome.windows?.remove === "function") {
          void Promise.resolve(chrome.windows.remove(prevWindowId)).catch(() => {});
        }
      }
    }

    this.lastInboundAt = Date.now();
    this.intentionalShutdown = false;
    this.announcedProtocolVersion = null;
    this.announcedCapabilities = null;
    this.windowId = nextWindowId;
    if (nextWindowId !== null) {
      this.lastKnownWindowId = nextWindowId;
      this.persistLastKnownWindowId(nextWindowId);
      this.syncWindowMinimizedState(nextWindowId);
    }
    if (nextTabId !== null) {
      this.tabId = nextTabId;
    } else if (nextWindowId !== prevWindowId) {
      this.tabId = null;
    }

    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    this.clearLaunchVerifyTimer();
    this.pendingLaunchWinId = null;
    this.setLaunchState("idle");

    this.startWatchdog();

    const hello: AdminPortOutbound = {
      type: "HELLO",
      appVersion:
        typeof __TSPROXY_CONFIG__ !== "undefined" ? __TSPROXY_CONFIG__.appVersion : "unknown",
      protocolVersion: ADMIN_PROTOCOL_VERSION,
      minIwaProtocolVersion: MIN_SUPPORTED_IWA_PROTOCOL_VERSION,
      capabilities: [...EXTENSION_ADMIN_CAPABILITIES],
    };
    try {
      port.postMessage(hello);
    } catch {
      // Ignore if port closed immediately
    }

    port.onMessage.addListener((raw: unknown) => {
      this.handleMessage(port, raw as AdminPortInbound);
    });

    port.onDisconnect.addListener(() => {
      if (this.port !== port) return;
      this.stopWatchdog();
      if (this.windowId !== null) {
        this.lastKnownWindowId = this.windowId;
        this.persistLastKnownWindowId(this.windowId);
      }
      this.port = null;
      this.tabId = null;
      this.rejectAllPending("Local engine port disconnected");

      if (this.incompatibility !== null) {
        this.status = null;
        return;
      }

      if (this.intentionalShutdown) {
        this.status = null;
        this.incompatibility = null;
        this.windowId = null;
        this.lastKnownWindowId = null;
        this.persistLastKnownWindowId(null);
        this.callbacks.onDisconnected("IWA window closed", true);
        return;
      }

      // Grace window avoids proxy flaps on rapid reload or MV3 reconnect
      this.graceTimer = setTimeout(() => {
        this.graceTimer = null;
        if (!this.port) {
          this.status = null;
          this.callbacks.onDisconnected("Local IWA connection lost", false);
        }
      }, this.disconnectGraceMs);
    });
  }

  private handleMessage(port: chrome.runtime.Port, msg: AdminPortInbound): void {
    if (this.port !== port) return;
    if (!msg || typeof msg !== "object") return;
    this.lastInboundAt = Date.now();
    switch (msg.type) {
      case "ANNOUNCE": {
        const iwaProto =
          typeof msg.protocolVersion === "number"
            ? msg.protocolVersion
            : typeof msg.status.protocolVersion === "number"
              ? msg.status.protocolVersion
              : 1;
        const minExtProto =
          typeof msg.minExtensionProtocolVersion === "number"
            ? msg.minExtensionProtocolVersion
            : 1;
        const extVersion =
          typeof __TSPROXY_CONFIG__ !== "undefined" ? __TSPROXY_CONFIG__.appVersion : undefined;
        const incompat = evaluateAdminProtocolCompatibility({
          iwaVersion: msg.status.appVersion,
          extensionVersion: extVersion,
          iwaProtocolVersion: iwaProto,
          minExtensionProtocolVersion: minExtProto,
          extensionProtocolVersion: ADMIN_PROTOCOL_VERSION,
          minIwaProtocolVersion: MIN_SUPPORTED_IWA_PROTOCOL_VERSION,
          evaluator: "extension",
        });
        if (incompat) {
          this.incompatibility = incompat;
          this.status = null;
          this.stopWatchdog();
          this.rejectAllPending(incompat.reason);
          this.callbacks.onIncompatible?.(incompat);
          break;
        }
        this.incompatibility = null;
        this.announcedProtocolVersion = iwaProto;
        this.announcedCapabilities = Array.isArray(msg.capabilities)
          ? [...msg.capabilities]
          : Array.isArray(msg.status.capabilities)
            ? [...msg.status.capabilities]
            : null;
        const normalized: EngineStatus = {
          ...msg.status,
          ...(this.announcedProtocolVersion !== null
            ? { protocolVersion: this.announcedProtocolVersion }
            : {}),
          ...(this.announcedCapabilities !== null
            ? { capabilities: [...this.announcedCapabilities] }
            : {}),
        };
        this.status = normalized;
        this.callbacks.onAnnounce(normalized);
        break;
      }
      case "INCOMPATIBLE": {
        const extVersion =
          typeof __TSPROXY_CONFIG__ !== "undefined" ? __TSPROXY_CONFIG__.appVersion : undefined;
        const incompat: ProtocolIncompatibility = {
          source: "iwa",
          action: msg.action === "update_iwa" ? "update_iwa" : "update_extension",
          reason:
            typeof msg.reason === "string" && msg.reason.trim().length > 0
              ? msg.reason
              : "TsProxy IWA and Chrome extension versions are incompatible.",
          iwaVersion: msg.iwaVersion,
          extensionVersion: extVersion,
          iwaProtocolVersion:
            typeof msg.iwaProtocolVersion === "number" ? msg.iwaProtocolVersion : 1,
          extensionProtocolVersion: ADMIN_PROTOCOL_VERSION,
          minRequiredProtocolVersion:
            typeof msg.minExtensionProtocolVersion === "number"
              ? msg.minExtensionProtocolVersion
              : ADMIN_PROTOCOL_VERSION + 1,
        };
        this.incompatibility = incompat;
        this.status = null;
        this.stopWatchdog();
        this.rejectAllPending(incompat.reason);
        this.callbacks.onIncompatible?.(incompat);
        break;
      }
      case "STATUS_UPDATE": {
        if (this.incompatibility !== null) {
          break;
        }
        const normalized: EngineStatus = {
          ...msg.status,
          ...(msg.status.protocolVersion === undefined && this.announcedProtocolVersion !== null
            ? { protocolVersion: this.announcedProtocolVersion }
            : {}),
          ...(msg.status.capabilities === undefined && this.announcedCapabilities !== null
            ? { capabilities: [...this.announcedCapabilities] }
            : {}),
        };
        this.status = normalized;
        this.callbacks.onStatusUpdate(normalized);
        break;
      }
      case "RPC_RESPONSE": {
        const pending = this.pendingRpcs.get(msg.reqId);
        if (!pending) break;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(msg.reqId);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(new Error(msg.error));
        }
        break;
      }
      case "HEARTBEAT": {
        const ack: AdminPortOutbound = { type: "HEARTBEAT_ACK", ts: msg.ts };
        try {
          port.postMessage(ack);
        } catch {
          // Ignore
        }
        break;
      }
      case "SHUTTING_DOWN": {
        this.intentionalShutdown = true;
        break;
      }
    }
  }

  async sendRpc(body: AdminRpcBody, timeoutMs = 10_000): Promise<unknown> {
    if (this.incompatibility !== null) {
      throw new Error(this.incompatibility.reason);
    }
    if (!this.port) {
      throw new Error("Local IWA engine is not connected");
    }
    const reqId = randomIdHex(8);
    const req = { ...body, reqId } as AdminRpcRequest;
    const outbound: AdminPortOutbound = { type: "RPC_REQUEST", req };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(reqId);
        reject(new Error(`RPC timeout: ${body.method}`));
        if (body.method !== "control.ping") {
          void this.verifyLiveness(`RPC timeout: ${body.method}`);
        }
      }, timeoutMs);

      this.pendingRpcs.set(reqId, { resolve, reject, timer });
      try {
        this.port!.postMessage(outbound);
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async relaunchCrashedIwa(
    options?: { background?: boolean }
  ): Promise<{ ok: boolean; windowId?: number; error?: string }> {
    if (this.pendingLaunchWinId !== null) {
      return { ok: true, windowId: this.pendingLaunchWinId };
    }
    if (this.lastKnownWindowId === null) {
      await this.loadPersistedWindowId();
    }
    const staleWinId = this.lastKnownWindowId;
    if (staleWinId !== null && staleWinId === this.pendingLaunchWinId) {
      return { ok: true, windowId: staleWinId };
    }
    this.lastKnownWindowId = null;
    this.persistLastKnownWindowId(null);
    if (staleWinId !== null && typeof chrome.windows?.remove === "function") {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          Promise.resolve(chrome.windows.remove(staleWinId)),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2000);
          }),
        ]);
      } catch {
        // Ignore if already closed or removal failed
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
        }
      }
    }
    return this.launchOrFocusIwa(options);
  }

  async launchOrFocusIwa(
    options?: { background?: boolean }
  ): Promise<{ ok: boolean; windowId?: number; error?: string }> {
    if (this.port !== null && this.windowId !== null) {
      if (options?.background) {
        return { ok: true, windowId: this.windowId };
      }
      try {
        const updated = await chrome.windows.update(this.windowId, {
          focused: true,
          state: "normal",
        });
        this.lastWindowMinimized = false;
        return { ok: true, windowId: updated.id };
      } catch {
        this.windowId = null;
      }
    }

    if (this.pendingLaunchPromise) {
      return this.pendingLaunchPromise;
    }

    if (this.pendingLaunchWinId !== null) {
      return { ok: true, windowId: this.pendingLaunchWinId };
    }

    this.pendingLaunchPromise = (async () => {
      try {
        this.clearLaunchVerifyTimer();
        const win = await chrome.windows.create({
          url: `${this.expectedIwaOrigin}/`,
          type: "normal",
          focused: false,
          width: 500,
          height: 455,
        });
        const winId = win?.id ?? null;
        if (this.port !== null) {
          if (winId !== null && winId !== this.windowId && typeof chrome.windows?.remove === "function") {
            void Promise.resolve(chrome.windows.remove(winId)).catch(() => {});
          }
          return { ok: true, windowId: this.windowId ?? winId ?? undefined };
        }
        if (winId === null) {
          this.setLaunchState("not_installed");
          this.callbacks.onLaunchNotInstalled();
          return {
            ok: false,
            error: "Could not launch IWA (window id unavailable). Ensure the TsProxy IWA is installed in this profile.",
          };
        }
        this.windowId = winId;
        this.lastKnownWindowId = winId;
        this.persistLastKnownWindowId(winId);
        if (options?.background && typeof chrome.windows?.update === "function") {
          void Promise.resolve(chrome.windows.update(winId, { state: "minimized" })).catch(() => {});
          this.lastWindowMinimized = true;
        }
        this.pendingLaunchWinId = winId;
        this.setLaunchState("launching");

        this.launchVerifyTimer = setTimeout(() => {
          void this.handleLaunchTimeout(winId);
        }, this.launchVerifyTimeoutMs);
        return { ok: true, windowId: winId };
      } catch (err) {
        this.setLaunchState("not_installed");
        this.callbacks.onLaunchNotInstalled();
        return {
          ok: false,
          error: `Could not launch IWA (${(err as Error).message}). Ensure the TsProxy IWA is installed in this profile.`,
        };
      } finally {
        this.pendingLaunchPromise = null;
      }
    })();

    return this.pendingLaunchPromise;
  }

  private async handleLaunchTimeout(winId: number): Promise<void> {
    this.launchVerifyTimer = null;
    if (this.port !== null || this.pendingLaunchWinId !== winId) {
      return;
    }
    this.pendingLaunchWinId = null;
    if (this.windowId === winId) {
      this.windowId = null;
    }
    try {
      await chrome.windows.remove(winId);
    } catch {
      // Ignore if already closed
    }
    this.setLaunchState("not_installed");
    this.callbacks.onLaunchNotInstalled();
  }

  async minimizeIwa(): Promise<boolean> {
    if (this.windowId === null) return false;
    try {
      await chrome.windows.update(this.windowId, { state: "minimized" });
      this.lastWindowMinimized = true;
      return true;
    } catch {
      return false;
    }
  }

  private rejectAllPending(reason: string): void {
    for (const [id, pending] of this.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingRpcs.delete(id);
    }
  }
}
