import {
  AdminPortInbound,
  AdminPortOutbound,
  AdminRpcRequest,
  EngineStatus,
  randomIdHex,
} from "@tsproxy/shared";
import { AdminRpcBody, LocalIwaLaunchState } from "../shared-types.js";

export interface LocalTransportCallbacks {
  onAnnounce: (status: EngineStatus) => void;
  onStatusUpdate: (status: EngineStatus) => void;
  onDisconnected: (reason: string, intentional: boolean) => void;
  onLaunchStateChange: (state: LocalIwaLaunchState) => void;
  onLaunchNotInstalled: () => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DISCONNECT_GRACE_MS = 2500;
const LAUNCH_VERIFY_TIMEOUT_MS = 4000;

export class LocalPortTransport {
  private port: chrome.runtime.Port | null = null;
  private status: EngineStatus | null = null;
  private windowId: number | null = null;
  private launchState: LocalIwaLaunchState = "idle";
  private pendingLaunchWinId: number | null = null;
  private launchVerifyTimer: ReturnType<typeof setTimeout> | null = null;
  private intentionalShutdown = false;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRpcs = new Map<string, PendingRpc>();

  constructor(
    private readonly expectedIwaOrigin: string,
    private readonly callbacks: LocalTransportCallbacks
  ) {
    chrome.runtime.onConnectExternal.addListener((port) => {
      this.handleExternalConnect(port);
    });
    chrome.windows.onRemoved.addListener((closedId) => {
      if (closedId === this.windowId) {
        this.windowId = null;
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
    return this.port !== null;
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

  setTrackedWindowId(id: number | null): void {
    this.windowId = id;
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

    this.clearLaunchVerifyTimer();
    this.pendingLaunchWinId = null;
    this.setLaunchState("idle");

    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }

    if (this.port && this.port !== port) {
      try {
        this.port.disconnect();
      } catch {
        // Ignore
      }
    }

    this.port = port;
    this.intentionalShutdown = false;
    if (typeof port.sender?.tab?.windowId === "number") {
      this.windowId = port.sender.tab.windowId;
    }

    port.onMessage.addListener((raw: unknown) => {
      this.handleMessage(port, raw as AdminPortInbound);
    });

    port.onDisconnect.addListener(() => {
      if (this.port !== port) return;
      this.port = null;
      this.rejectAllPending("Local engine port disconnected");

      if (this.intentionalShutdown) {
        this.status = null;
        this.windowId = null;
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
      }, DISCONNECT_GRACE_MS);
    });
  }

  private handleMessage(port: chrome.runtime.Port, msg: AdminPortInbound): void {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "ANNOUNCE": {
        this.status = msg.status;
        this.callbacks.onAnnounce(msg.status);
        break;
      }
      case "STATUS_UPDATE": {
        this.status = msg.status;
        this.callbacks.onStatusUpdate(msg.status);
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

  async sendRpc(body: AdminRpcBody): Promise<unknown> {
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
      }, 10_000);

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

  async launchOrFocusIwa(): Promise<{ ok: boolean; windowId?: number; error?: string }> {
    if (this.port !== null && this.windowId !== null) {
      try {
        const updated = await chrome.windows.update(this.windowId, {
          focused: true,
          state: "normal",
        });
        return { ok: true, windowId: updated.id };
      } catch {
        this.windowId = null;
      }
    }

    if (this.pendingLaunchWinId !== null) {
      return { ok: true, windowId: this.pendingLaunchWinId };
    }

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
      this.windowId = winId;
      this.pendingLaunchWinId = winId;
      this.launchState = "launching";
      this.callbacks.onLaunchStateChange("launching");

      if (winId !== null) {
        this.launchVerifyTimer = setTimeout(() => {
          void this.handleLaunchTimeout(winId);
        }, LAUNCH_VERIFY_TIMEOUT_MS);
      }
      return { ok: true, windowId: win?.id };
    } catch (err) {
      this.setLaunchState("not_installed");
      this.callbacks.onLaunchNotInstalled();
      return {
        ok: false,
        error: `Could not launch IWA (${(err as Error).message}). Ensure the TsProxy IWA is installed in this profile.`,
      };
    }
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
    this.launchState = "not_installed";
    this.callbacks.onLaunchStateChange("not_installed");
    this.callbacks.onLaunchNotInstalled();
  }

  async minimizeIwa(): Promise<boolean> {
    if (this.windowId === null) return false;
    try {
      await chrome.windows.update(this.windowId, { state: "minimized" });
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
