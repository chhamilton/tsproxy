import {
  DIR_CLIENT_TO_SERVER,
  DIR_SERVER_TO_CLIENT,
  EngineStatus,
  ReadonlyClientCommand,
  ReadonlyClientEvent,
  WsHandshakeMessage,
  computeHandshakeMac,
  computePairHandshakeMac,
  decryptJsonFrame,
  deriveSessionKeys,
  encryptJsonFrame,
  fromBase64Url,
  randomBytes,
  toBase64Url,
  validateRemoteEngineStatus,
  verifyHandshakeMac,
  verifyPairHandshakeMac,
} from "@tsproxy/shared";
import { ImportedEngineRecord } from "../shared-types.js";

export interface RemoteTransportCallbacks {
  getProfileLabel: () => string;
  onPairCredentials: (engineId: string, clientId: string, clientSecret: string) => Promise<void>;
  onStatusUpdate: (engineId: string, status: EngineStatus) => void;
  onAuthError: (engineId: string, error: string) => void;
  onDisconnected: (engineId: string, reason: string) => void;
  onStateChange?: (engineId: string) => void;
}

export interface RemoteWsTransportOptions {
  keepAliveIntervalMs?: number;
  staleTimeoutMs?: number;
  handshakeTimeoutMs?: number;
}

const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 15_000;
const DEFAULT_STALE_TIMEOUT_MS = 25_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;

export class RemoteWsTransport {
  private ws: WebSocket | null = null;
  private status: EngineStatus | null = null;
  private connected = false;
  private authError: string | null = null;
  private lastConnectError: string | null = null;
  private lastInboundAt = 0;
  private attemptCount = 0;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = 1000;
  private readonly keepAliveIntervalMs: number;
  private readonly staleTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;

  constructor(
    private readonly record: ImportedEngineRecord,
    private readonly callbacks: RemoteTransportCallbacks,
    options?: RemoteWsTransportOptions
  ) {
    this.keepAliveIntervalMs = options?.keepAliveIntervalMs ?? DEFAULT_KEEP_ALIVE_INTERVAL_MS;
    this.staleTimeoutMs = options?.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS;
    this.handshakeTimeoutMs = options?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  }

  getRecord(): ImportedEngineRecord {
    return this.record;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getAuthError(): string | null {
    return this.authError;
  }

  getLastConnectError(): string | null {
    return this.lastConnectError;
  }

  getStatus(): EngineStatus | null {
    return this.status;
  }

  start(): void {
    this.stopped = false;
    this.authError = null;
    this.lastConnectError = null;
    this.attemptCount = 0;
    this.connectNow();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, "Removed");
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    this.connected = false;
  }

  reconnectForLabelUpdate(): void {
    if (!this.connected || this.stopped || this.authError) {
      return;
    }
    const oldWs = this.ws;
    // Clear active reference first so oldWs.onclose skips disconnect/fail-closed triggers
    this.ws = null;
    this.clearTimers();
    this.connected = false;
    try {
      oldWs?.close(1000, "Label updated");
    } catch {
      // Ignore
    }
    this.connectNow();
  }

  ensureConnected(): void {
    if (this.stopped || this.authError) {
      return;
    }
    if (this.connected && this.ws) {
      if (Date.now() - this.lastInboundAt > this.staleTimeoutMs) {
        try {
          this.ws.close(4000, "Remote engine unresponsive");
        } catch {
          // Ignore close errors
        }
      }
      return;
    }
    if (!this.ws && this.reconnectTimer === null) {
      this.connectNow();
    }
  }

  private startKeepAlive(
    ws: WebSocket,
    sendEncryptedCommand: (cmd: ReadonlyClientCommand) => Promise<void>
  ): void {
    if (this.keepAliveTimer !== null) {
      clearInterval(this.keepAliveTimer);
    }
    this.keepAliveTimer = setInterval(() => {
      if (this.ws !== ws || this.stopped) {
        return;
      }
      if (Date.now() - this.lastInboundAt > this.staleTimeoutMs) {
        try {
          ws.close(4000, "Remote engine unresponsive");
        } catch {
          // Ignore close errors
        }
        return;
      }
      void sendEncryptedCommand({ type: "control.ping", ts: Date.now() }).catch(() => {});
    }, this.keepAliveIntervalMs);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.keepAliveTimer !== null) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private failAuth(ws: WebSocket, reason: string): void {
    this.authError = reason;
    this.lastConnectError = null;
    try {
      ws.close(4003, reason);
    } catch {
      // Ignore close errors
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.authError) return;
    if (this.reconnectTimer !== null) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(15_000, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectNow();
    }, delay);
  }

  private connectNow(): void {
    if (this.stopped) return;
    this.clearTimers();

    const isPairing =
      typeof this.record.pendingInviteSeq === "number" &&
      typeof this.record.pendingInviteExpiresAt === "number";
    if (isPairing && Date.now() > this.record.pendingInviteExpiresAt!) {
      this.authError = "This key has expired — generate a new key from the host profile.";
      this.lastConnectError = null;
      this.callbacks.onAuthError(this.record.id, this.authError);
      return;
    }

    let secretBytes: Uint8Array;
    try {
      if (typeof this.record.secret !== "string" || this.record.secret.length === 0) {
        throw new Error("Missing secret");
      }
      secretBytes = fromBase64Url(this.record.secret);
      if (secretBytes.length !== 32) {
        throw new Error("Invalid secret length");
      }
    } catch {
      this.authError =
        this.record.authError || "Revoked or unauthorized key — generate a new key from the host profile.";
      this.lastConnectError = null;
      this.callbacks.onAuthError(this.record.id, this.authError);
      return;
    }

    this.attemptCount += 1;

    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${this.record.port}/ws`);
      ws.binaryType = "arraybuffer";
    } catch (err) {
      this.lastConnectError = (err as Error).message;
      this.callbacks.onStateChange?.(this.record.id);
      this.callbacks.onDisconnected(this.record.id, this.lastConnectError);
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.ws === ws && !this.connected && !this.stopped) {
        try {
          ws.close(4000, "Handshake timed out");
        } catch {
          // Ignore close errors
        }
      }
    }, this.handshakeTimeoutMs);

    const inviteSeq = isPairing ? this.record.pendingInviteSeq! : 0;
    const inviteExpiresAt = isPairing ? this.record.pendingInviteExpiresAt! : 0;
    let awaitingCredentials = isPairing;
    let handshakePhase: "hello" | "auth_ok" | "session" = "hello";
    let clientNonce: Uint8Array | null = null;
    let serverNonce: Uint8Array | null = null;
    let c2sKey: CryptoKey | null = null;
    let s2cKey: CryptoKey | null = null;
    let clientSeq = 0;
    let expectedServerSeq = 0;

    // Serialize async message processing and outbound commands so sequence numbers stay strictly ordered.
    let msgQueue: Promise<void> = Promise.resolve();
    let sendQueue: Promise<void> = Promise.resolve();

    const sendEncryptedCommand = (cmd: ReadonlyClientCommand): Promise<void> => {
      const next = sendQueue.then(async () => {
        if (!c2sKey || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        const seq = clientSeq;
        clientSeq += 1;
        const frame = await encryptJsonFrame(c2sKey, DIR_CLIENT_TO_SERVER, seq, cmd);
        ws.send(frame);
      });
      sendQueue = next.catch(() => {});
      return next;
    };

    ws.onmessage = (event: MessageEvent) => {
      msgQueue = msgQueue
        .then(async () => {
          if (this.ws !== ws || this.stopped) return;

          if (handshakePhase !== "session") {
            if (typeof event.data !== "string") {
              ws.close(4003, "Expected handshake JSON");
              return;
            }
            const msg = JSON.parse(event.data) as WsHandshakeMessage;

            if (handshakePhase === "hello") {
              if (msg.type !== "hello" || msg.v !== 1 || msg.instanceId !== this.record.id) {
                this.failAuth(ws, "Port occupied by unexpected engine instance");
                return;
              }
              if (typeof msg.serverNonce !== "string") {
                this.failAuth(ws, "Invalid server nonce");
                return;
              }
              try {
                serverNonce = fromBase64Url(msg.serverNonce);
              } catch {
                this.failAuth(ws, "Invalid server nonce");
                return;
              }
              if (serverNonce.length !== 32) {
                this.failAuth(ws, "Invalid server nonce");
                return;
              }
              clientNonce = randomBytes(32);
              let authMsg: WsHandshakeMessage;
              if (isPairing) {
                const mac = await computePairHandshakeMac(
                  secretBytes,
                  "tsproxy-v2-pair-client",
                  clientNonce,
                  serverNonce,
                  this.record.id,
                  inviteSeq,
                  inviteExpiresAt
                );
                authMsg = {
                  type: "pair",
                  instanceId: this.record.id,
                  inviteSeq,
                  expiresAt: inviteExpiresAt,
                  label: this.callbacks.getProfileLabel(),
                  clientNonce: toBase64Url(clientNonce),
                  mac: toBase64Url(mac),
                };
              } else {
                const mac = await computeHandshakeMac(
                  secretBytes,
                  "tsproxy-v1-client-auth",
                  clientNonce,
                  serverNonce,
                  this.record.id,
                  this.record.clientId
                );
                authMsg = {
                  type: "auth",
                  instanceId: this.record.id,
                  clientId: this.record.clientId,
                  label: this.callbacks.getProfileLabel(),
                  clientNonce: toBase64Url(clientNonce),
                  mac: toBase64Url(mac),
                };
              }
              if (this.ws !== ws || this.stopped) return;
              handshakePhase = "auth_ok";
              ws.send(JSON.stringify(authMsg));
              return;
            }

            if (handshakePhase === "auth_ok") {
              if (msg.type !== "auth_ok" || !clientNonce || !serverNonce) {
                ws.close(4003, "Unexpected handshake response");
                return;
              }
              if (typeof msg.serverMac !== "string") {
                this.failAuth(ws, "Server identity check failed");
                return;
              }
              let serverMac: Uint8Array;
              try {
                serverMac = fromBase64Url(msg.serverMac);
              } catch {
                this.failAuth(ws, "Server identity check failed");
                return;
              }
              if (serverMac.length !== 32) {
                this.failAuth(ws, "Server identity check failed");
                return;
              }
              const valid = isPairing
                ? await verifyPairHandshakeMac(
                    secretBytes,
                    "tsproxy-v2-pair-server",
                    clientNonce,
                    serverNonce,
                    this.record.id,
                    inviteSeq,
                    inviteExpiresAt,
                    serverMac
                  )
                : await verifyHandshakeMac(
                    secretBytes,
                    "tsproxy-v1-server-auth",
                    clientNonce,
                    serverNonce,
                    this.record.id,
                    this.record.clientId,
                    serverMac
                  );
              if (this.ws !== ws || this.stopped) return;
              if (!valid) {
                this.failAuth(ws, "Server identity check failed");
                return;
              }
              // Future improvement: upgrade pairing to use ephemeral ML-KEM (or hybrid
              // P-384 + ML-KEM) for forward secrecy of the delivered clientSecret against
              // a passive localhost observer. Avoid bare 256-bit curves (P-256 / X25519).
              const keys = await deriveSessionKeys(secretBytes, clientNonce, serverNonce);
              if (this.ws !== ws || this.stopped) return;
              c2sKey = keys.c2sKey;
              s2cKey = keys.s2cKey;
              handshakePhase = "session";
              this.lastInboundAt = Date.now();
              if (!isPairing) {
                if (this.handshakeTimer !== null) {
                  clearTimeout(this.handshakeTimer);
                  this.handshakeTimer = null;
                }
                this.connected = true;
                this.authError = null;
                this.lastConnectError = null;
                this.attemptCount = 0;
                this.backoffMs = 1000;
                this.callbacks.onStateChange?.(this.record.id);
                this.startKeepAlive(ws, sendEncryptedCommand);
              }
              return;
            }
            return;
          }

          // Encrypted session phase
          if (!(event.data instanceof ArrayBuffer) || !s2cKey) {
            ws.close(1003, "Expected encrypted binary frame");
            return;
          }
          let ev: ReadonlyClientEvent;
          try {
            ev = await decryptJsonFrame<ReadonlyClientEvent>(
              s2cKey,
              DIR_SERVER_TO_CLIENT,
              expectedServerSeq,
              new Uint8Array(event.data)
            );
          } catch {
            ws.close(4003, "Session decryption failed");
            return;
          }
          if (this.ws !== ws || this.stopped) return;
          expectedServerSeq += 1;
          this.lastInboundAt = Date.now();
          if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
            ws.close(4003, "Malformed encrypted event");
            return;
          }
          if (awaitingCredentials) {
            if (ev.type !== "pair.credentials") {
              ws.close(4003, "Expected pair credentials");
              return;
            }
            let decodedSecretLen = 0;
            if (typeof ev.clientSecret === "string") {
              try {
                decodedSecretLen = fromBase64Url(ev.clientSecret).length;
              } catch {
                decodedSecretLen = 0;
              }
            }
            if (
              typeof ev.clientId !== "string" ||
              ev.clientId.length === 0 ||
              typeof ev.clientSecret !== "string" ||
              decodedSecretLen !== 32
            ) {
              ws.close(4003, "Invalid pair credentials");
              return;
            }
            try {
              await this.callbacks.onPairCredentials(this.record.id, ev.clientId, ev.clientSecret);
            } catch (err) {
              if (this.ws !== ws || this.stopped) return;
              this.lastConnectError = `Failed to persist pair credentials: ${(err as Error).message || String(err)}`;
              this.callbacks.onStateChange?.(this.record.id);
              try {
                ws.close(1011, "Failed to persist pair credentials");
              } catch {
                // Ignore
              }
              return;
            }
            if (this.ws !== ws || this.stopped) return;
            if (this.handshakeTimer !== null) {
              clearTimeout(this.handshakeTimer);
              this.handshakeTimer = null;
            }
            awaitingCredentials = false;
            this.connected = true;
            this.authError = null;
            this.lastConnectError = null;
            this.attemptCount = 0;
            this.backoffMs = 1000;
            this.callbacks.onStateChange?.(this.record.id);
            this.startKeepAlive(ws, sendEncryptedCommand);
            return;
          }
          if (ev.type === "status.update") {
            const validated = validateRemoteEngineStatus(ev.status, this.record.id);
            if (!validated) {
              ws.close(4003, "Invalid status payload");
              return;
            }
            this.status = validated;
            this.callbacks.onStatusUpdate(this.record.id, validated);
          }
        })
        .catch((err) => {
          if (this.ws !== ws || this.stopped) return;
          this.lastConnectError = `Handshake error: ${(err as Error).message || String(err)}`;
          this.callbacks.onStateChange?.(this.record.id);
          try {
            ws.close(1011, "Client error");
          } catch {
            // Ignore
          }
        });
    };

    ws.onclose = (ev: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimers();
      const wasConnected = this.connected;
      this.connected = false;
      this.status = null;

      if (this.stopped) return;

      if (ev.code === 4003) {
        this.authError = ev.reason || "Revoked or unauthorized key";
        this.lastConnectError = null;
        this.callbacks.onAuthError(this.record.id, this.authError);
        return;
      }

      const reasonPart = ev.reason ? `: ${ev.reason}` : "";
      this.lastConnectError = `Closed (code ${ev.code}${reasonPart}) · retry #${this.attemptCount}. Check if a proxy intercepts 127.0.0.1.`;
      this.callbacks.onStateChange?.(this.record.id);

      if (wasConnected) {
        this.callbacks.onDisconnected(this.record.id, ev.reason || "Remote engine disconnected");
      }
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      // Handled in onclose
    };
  }
}
