import {
  CONTROL_PORT_MAX,
  CONTROL_PORT_MIN,
  DIR_CLIENT_TO_SERVER,
  DIR_SERVER_TO_CLIENT,
  EngineStatus,
  ReadonlyClientCommand,
  ReadonlyClientEvent,
  WsHandshakeMessage,
  WsServerDiagnostics,
  computeHandshakeMac,
  computePairHandshakeMac,
  decryptJsonFrame,
  deriveSessionKeys,
  encryptJsonFrame,
  fromBase64Url,
  randomBytes,
  sanitizeStatusForReadonly,
  toBase64Url,
} from "@tsproxy/shared";
import { BufferedStreamReader } from "./buffered-reader.js";
import { withTimeout } from "./net-utils.js";
import {
  MAX_HTTP_HEADER_BYTES,
  MAX_WS_PAYLOAD_BYTES,
  WS_OPCODE_BINARY,
  WS_OPCODE_CLOSE,
  WS_OPCODE_CONT,
  WS_OPCODE_PING,
  WS_OPCODE_PONG,
  WS_OPCODE_TEXT,
  WsFrameDecodeResult,
  computeWebSocketAccept,
  createWriteQueue,
  encodeWsCloseFrame,
  encodeWsFrame,
  parseHttpRequestHead,
  readNextWsMessage,
  tryDecodeWsClientFrame,
  validateWsUpgradeHeaders,
} from "./ws-framing.js";

export {
  WS_OPCODE_BINARY,
  WS_OPCODE_CLOSE,
  WS_OPCODE_CONT,
  WS_OPCODE_PING,
  WS_OPCODE_PONG,
  WS_OPCODE_TEXT,
  computeWebSocketAccept,
  encodeWsCloseFrame,
  encodeWsFrame,
  tryDecodeWsClientFrame,
};
export type { WsFrameDecodeResult };

const MAX_PRE_AUTH_WS_BYTES = 16 * 1024;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type HttpUpgradeParseResult =
  | { status: "need_more" }
  | { status: "reject"; httpStatus: number; reason: string }
  | { status: "ok"; secWebSocketKey: string; bytesConsumed: number };

export function parseHttpUpgradeRequest(
  buf: Uint8Array,
  expectedHost: string,
  expectedOrigin: string
): HttpUpgradeParseResult {
  const head = parseHttpRequestHead(buf, MAX_HTTP_HEADER_BYTES);
  if (head.status !== "ok") {
    return head;
  }
  const { method, target, headers, bytesConsumed } = head;

  if (method !== "GET" || target !== "/ws") {
    return { status: "reject", httpStatus: 404, reason: "Only GET /ws HTTP/1.1 is permitted" };
  }

  const host = headers.get("host");
  if (host !== expectedHost) {
    return { status: "reject", httpStatus: 403, reason: `Unexpected Host header: ${host ?? "<missing>"}` };
  }

  const origin = headers.get("origin");
  if (origin !== expectedOrigin) {
    return { status: "reject", httpStatus: 403, reason: `Forbidden Origin: ${origin ?? "<missing>"}` };
  }

  const wsCheck = validateWsUpgradeHeaders(headers);
  if (!wsCheck.ok) {
    return { status: "reject", httpStatus: 400, reason: wsCheck.reason };
  }

  return {
    status: "ok",
    secWebSocketKey: wsCheck.secWebSocketKey,
    bytesConsumed,
  };
}

export interface WsAuthResult {
  ok: true;
  secretBytes: Uint8Array;
}

export interface WsPairResult {
  ok: true;
  clientId: string;
  clientSecret: string;
  handshakeSecretBytes: Uint8Array;
}

function httpReasonPhrase(status: number): string {
  switch (status) {
    case 400:
      return "Bad Request";
    case 403:
      return "Forbidden";
    case 404:
      return "Not Found";
    case 431:
      return "Request Header Fields Too Large";
    default:
      return "Error";
  }
}

export interface WsAuthDelegate {
  authenticateClient(params: {
    clientId: string;
    label: string;
    clientNonce: Uint8Array;
    serverNonce: Uint8Array;
    macBytes: Uint8Array;
  }): Promise<WsAuthResult | { ok: false; reason: string }>;
  authenticatePair?(params: {
    inviteSeq: number;
    expiresAt: number;
    label: string;
    clientNonce: Uint8Array;
    serverNonce: Uint8Array;
    macBytes: Uint8Array;
  }): Promise<WsPairResult | { ok: false; reason: string }>;
  isClientAuthorized?(clientId: string): boolean;
  onClientConnected(clientId: string): void;
  onClientDisconnected(clientId: string): void;
  onDiagnosticChange?: () => void;
}

interface ActiveWsSession {
  clientId: string;
  readyForBroadcast: boolean;
  sendStatus: (event: ReadonlyClientEvent) => Promise<void>;
  closeWithCode: (code: number, reason: string) => Promise<void>;
}

const DEFAULT_WS_MAX_CONNECTIONS = 32;
const DEFAULT_WS_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_WS_WRITE_TIMEOUT_MS = 10_000;
const MAX_WS_CONTROL_QUEUE = 32;

export interface ReadonlyWsServerOptions {
  maxConnections?: number;
  handshakeTimeoutMs?: number;
  writeTimeoutMs?: number;
}

export class ReadonlyWsServer {
  private serverSocket: TCPServerSocket | null = null;
  private acceptReader: ReadableStreamDefaultReader<TCPSocket> | null = null;
  private acceptDone: Promise<void> | null = null;
  private running = false;
  private port: number | null = null;
  private sessions = new Set<ActiveWsSession>();
  private sockets = new Set<TCPSocket>();
  private activeClosers = new Map<TCPSocket, () => Promise<void>>();
  private revocationEpoch = 0;
  private totalAccepted = 0;
  private lastReject: string | null = null;
  private lastError: string | null = null;
  private readonly maxConnections: number;
  private readonly handshakeTimeoutMs: number;
  private readonly writeTimeoutMs: number;

  constructor(
    private readonly expectedExtensionId: string,
    private readonly getInstanceId: () => string,
    private readonly getStatusSnapshot: () => EngineStatus,
    private readonly authDelegate: WsAuthDelegate,
    options?: ReadonlyWsServerOptions
  ) {
    this.maxConnections = options?.maxConnections ?? DEFAULT_WS_MAX_CONNECTIONS;
    this.handshakeTimeoutMs = options?.handshakeTimeoutMs ?? DEFAULT_WS_HANDSHAKE_TIMEOUT_MS;
    this.writeTimeoutMs = options?.writeTimeoutMs ?? DEFAULT_WS_WRITE_TIMEOUT_MS;
  }

  getPort(): number | null {
    return this.port;
  }

  getConnectedClientCount(): number {
    return this.sessions.size;
  }

  getDiagnostics(): WsServerDiagnostics {
    return {
      listening: this.running,
      port: this.port,
      lastError: this.lastError,
      lastReject: this.lastReject,
      totalAccepted: this.totalAccepted,
    };
  }

  /** Exposed for unit/integration testing with mock TCPSockets when not bound via start(). */
  setPortForTest(port: number): void {
    this.port = port;
  }

  async start(preferredPort: number, options?: { allowFallback?: boolean }): Promise<number> {
    if (this.running && this.port !== null) {
      return this.port;
    }

    const hasValidPreferred = preferredPort >= 32768 && preferredPort <= 65535;
    const allowFallback = options?.allowFallback !== false || !hasValidPreferred;

    const candidates: number[] = [];
    if (hasValidPreferred) {
      candidates.push(preferredPort);
    }
    if (allowFallback) {
      for (let i = 0; i < 12; i++) {
        const rand =
          CONTROL_PORT_MIN + Math.floor(Math.random() * (CONTROL_PORT_MAX - CONTROL_PORT_MIN + 1));
        if (!candidates.includes(rand)) {
          candidates.push(rand);
        }
      }
    }

    let lastErr: unknown = null;
    for (const candidate of candidates) {
      try {
        const srv = new TCPServerSocket("127.0.0.1", { localPort: candidate });
        const { readable, localPort } = await srv.opened;
        this.serverSocket = srv;
        this.port = localPort ?? candidate;
        this.running = true;
        this.lastError = null;
        this.authDelegate.onDiagnosticChange?.();
        this.acceptDone = this.acceptLoop(readable, srv);
        return this.port;
      } catch (err) {
        lastErr = err;
      }
    }

    if (allowFallback) {
      // Final fallback: let OS pick an ephemeral port (omit localPort)
      try {
        const srv = new TCPServerSocket("127.0.0.1");
        const { readable, localPort } = await srv.opened;
        if (!localPort) {
          throw new Error("TCPServerSocket opened without localPort");
        }
        this.serverSocket = srv;
        this.port = localPort;
        this.running = true;
        this.lastError = null;
        this.authDelegate.onDiagnosticChange?.();
        this.acceptDone = this.acceptLoop(readable, srv);
        return this.port;
      } catch (err) {
        lastErr = err;
      }
    }

    this.lastError = (lastErr as Error)?.message ?? String(lastErr);
    this.authDelegate.onDiagnosticChange?.();
    throw new Error(`Failed to bind control WS server: ${this.lastError}`);
  }

  async broadcastStatus(status: EngineStatus): Promise<void> {
    const sanitized = sanitizeStatusForReadonly(status);
    const promises: Promise<void>[] = [];
    for (const session of this.sessions) {
      if (session.readyForBroadcast) {
        promises.push(session.sendStatus({ type: "status.update", status: sanitized }));
      }
    }
    await Promise.allSettled(promises);
  }

  async disconnectClient(clientId: string, reason = "Client revoked"): Promise<void> {
    const targets = [...this.sessions].filter((s) => s.clientId === clientId);
    await Promise.allSettled(targets.map((s) => s.closeWithCode(4003, reason)));
  }

  async disconnectAll(reason = "All clients revoked"): Promise<void> {
    this.revocationEpoch += 1;
    await Promise.allSettled([...this.sessions].map((s) => s.closeWithCode(4003, reason)));
  }

  async stop(): Promise<void> {
    this.running = false;
    this.port = null;
    const srv = this.serverSocket;
    this.serverSocket = null;
    const reader = this.acceptReader;
    this.acceptReader = null;
    const acceptDone = this.acceptDone;
    this.acceptDone = null;

    if (reader) {
      try {
        await reader.cancel();
      } catch {
        // Ignore
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore
      }
    }
    if (acceptDone) {
      await acceptDone.catch(() => {});
    }

    await this.disconnectAll("Server stopping");
    const closers = [...this.activeClosers.values()];
    this.activeClosers.clear();
    await Promise.allSettled(closers.map((fn) => fn()));

    for (const sock of this.sockets) {
      try {
        await sock.close();
      } catch {
        // Ignore
      }
    }
    this.sockets.clear();
    if (srv) {
      try {
        await srv.close();
      } catch {
        // Ignore
      }
    }
  }

  private async acceptLoop(readable: ReadableStream<TCPSocket>, srv: TCPServerSocket): Promise<void> {
    const reader = readable.getReader();
    this.acceptReader = reader;
    try {
      while (this.running && this.serverSocket === srv) {
        const { value: sock, done } = await reader.read();
        if (done || !sock || !this.running || this.serverSocket !== srv) break;
        if (this.sockets.size >= this.maxConnections) {
          this.lastReject = `Too many control WS connections (${this.maxConnections})`;
          this.authDelegate.onDiagnosticChange?.();
          void sock.close().catch(() => {});
          continue;
        }
        this.totalAccepted += 1;
        this.sockets.add(sock);
        this.authDelegate.onDiagnosticChange?.();
        void this.handleClient(sock).finally(() => {
          this.sockets.delete(sock);
        });
      }
    } catch (err) {
      if (this.running && this.serverSocket === srv) {
        this.lastError = (err as Error)?.message || String(err);
        this.authDelegate.onDiagnosticChange?.();
      }
    } finally {
      if (this.acceptReader === reader) {
        this.acceptReader = null;
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore
      }
    }
  }

  async handleClient(sock: TCPSocket): Promise<void> {
    let buffered: BufferedStreamReader | null = null;
    let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
    let activeSession: ActiveWsSession | null = null;
    let authenticatedClientId: string | null = null;
    let notifiedConnected = false;
    let closed = false;
    let writeFailed = false;
    let teardownPromise: Promise<void> | null = null;
    let resolveQueued: () => void = () => {};

    // Serialize all socket writes per connection to keep seq ordering strict
    let enqueueWrite: (bytes: Uint8Array) => Promise<void> = async () => {};

    const teardownClient = (closeFrame?: { code: number; reason: string }): Promise<void> => {
      closed = true;
      resolveQueued();
      if (teardownPromise) return teardownPromise;
      teardownPromise = (async () => {
        if (closeFrame && writer && !writeFailed) {
          try {
            await withTimeout(
              enqueueWrite(encodeWsCloseFrame(closeFrame.code, closeFrame.reason)),
              1000,
              "WS close frame"
            );
          } catch {
            writeFailed = true;
          }
        }
        if (writer) {
          const w = writer;
          writer = null;
          if (!writeFailed) {
            try {
              await withTimeout(w.close(), 1000, "WS writer close");
            } catch {
              try {
                await withTimeout(w.abort(), 1000, "WS writer abort");
              } catch {
                // Ignore
              }
            }
          } else {
            try {
              await withTimeout(w.abort(), 1000, "WS writer abort");
            } catch {
              // Ignore
            }
          }
          try {
            w.releaseLock();
          } catch {
            // Ignore
          }
        }
        if (buffered) {
          const b = buffered;
          buffered = null;
          await b.cancelAndRelease();
        }
        try {
          await sock.close();
        } catch {
          // Ignore
        }
      })();
      return teardownPromise;
    };

    this.activeClosers.set(sock, () => teardownClient());

    const deadline = Date.now() + this.handshakeTimeoutMs;
    const startRevocationEpoch = this.revocationEpoch;
    try {
      const opened = await withTimeout(
        sock.opened,
        this.handshakeTimeoutMs,
        "Control WS socket open"
      );
      buffered = new BufferedStreamReader(opened.readable.getReader());
      writer = opened.writable.getWriter();
      const rawWrite = createWriteQueue(writer).write;
      enqueueWrite = (bytes: Uint8Array) =>
        rawWrite(bytes).catch((err) => {
          writeFailed = true;
          throw err;
        });

      const expectedHost = `127.0.0.1:${this.port}`;
      const expectedOrigin = `chrome-extension://${this.expectedExtensionId}`;

      // 1. HTTP Upgrade handshake
      while (true) {
        const res = parseHttpUpgradeRequest(buffered.peek(), expectedHost, expectedOrigin);
        if (res.status === "need_more") {
          if (!(await buffered.fillMore(MAX_HTTP_HEADER_BYTES, deadline))) return;
          continue;
        }
        if (res.status === "reject") {
          this.lastReject = `HTTP ${res.httpStatus}: ${res.reason}`;
          this.authDelegate.onDiagnosticChange?.();
          const bodyBytes = textEncoder.encode(res.reason);
          const headerBytes = textEncoder.encode(
            `HTTP/1.1 ${res.httpStatus} ${httpReasonPhrase(res.httpStatus)}\r\nConnection: close\r\nContent-Length: ${bodyBytes.byteLength}\r\n\r\n`
          );
          const msg = new Uint8Array(headerBytes.byteLength + bodyBytes.byteLength);
          msg.set(headerBytes, 0);
          msg.set(bodyBytes, headerBytes.byteLength);
          await enqueueWrite(msg);
          return;
        }
        buffered.consume(res.bytesConsumed);
        const acceptKey = await computeWebSocketAccept(res.secWebSocketKey);
        const upgradeResp = textEncoder.encode(
          [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${acceptKey}`,
            "",
            "",
          ].join("\r\n")
        );
        await enqueueWrite(upgradeResp);
        break;
      }

      // 2. Send Hello challenge
      const instanceId = this.getInstanceId();
      const serverNonce = randomBytes(32);
      const helloMsg: WsHandshakeMessage = {
        type: "hello",
        v: 1,
        instanceId,
        serverNonce: toBase64Url(serverNonce),
      };
      await enqueueWrite(encodeWsFrame(WS_OPCODE_TEXT, textEncoder.encode(JSON.stringify(helloMsg))));

      const readNextWsFrame = (
        deadlineAtMs?: number,
        maxPayloadBytes = MAX_WS_PAYLOAD_BYTES
      ): Promise<{ opcode: number; payload: Uint8Array } | null> =>
        readNextWsMessage({
          buffered: buffered!,
          sendFrame: enqueueWrite,
          sendClose: (code, reason) => enqueueWrite(encodeWsCloseFrame(code, reason)),
          maxPayloadBytes,
          deadlineAtMs,
          closeReason: "bye",
        });

      // 3. Receive & verify Auth frame
      const recordReject = (reason: string) => {
        this.lastReject = reason;
        this.authDelegate.onDiagnosticChange?.();
      };

      const authFrame = await readNextWsFrame(deadline, MAX_PRE_AUTH_WS_BYTES);
      if (!authFrame || authFrame.opcode !== WS_OPCODE_TEXT) {
        recordReject("Expected auth frame");
        await enqueueWrite(encodeWsCloseFrame(4003, "Expected auth frame"));
        return;
      }

      let rawAuth: unknown;
      try {
        rawAuth = JSON.parse(textDecoder.decode(authFrame.payload));
      } catch {
        recordReject("Malformed auth JSON");
        await enqueueWrite(encodeWsCloseFrame(4003, "Malformed auth JSON"));
        return;
      }
      if (!rawAuth || typeof rawAuth !== "object" || Array.isArray(rawAuth)) {
        recordReject("Malformed auth JSON");
        await enqueueWrite(encodeWsCloseFrame(4003, "Malformed auth JSON"));
        return;
      }
      const parsedAuth = rawAuth as WsHandshakeMessage;

      if ((parsedAuth.type !== "auth" && parsedAuth.type !== "pair") || parsedAuth.instanceId !== instanceId) {
        recordReject("Instance mismatch");
        await enqueueWrite(encodeWsCloseFrame(4003, "Instance mismatch"));
        return;
      }

      if (typeof parsedAuth.clientNonce !== "string" || typeof parsedAuth.mac !== "string") {
        recordReject("Invalid auth encoding");
        await enqueueWrite(encodeWsCloseFrame(4003, "Invalid auth encoding"));
        return;
      }

      let clientNonce: Uint8Array;
      let macBytes: Uint8Array;
      try {
        clientNonce = fromBase64Url(parsedAuth.clientNonce);
        macBytes = fromBase64Url(parsedAuth.mac);
      } catch {
        recordReject("Invalid auth encoding");
        await enqueueWrite(encodeWsCloseFrame(4003, "Invalid auth encoding"));
        return;
      }
      if (clientNonce.length !== 32 || macBytes.length !== 32) {
        recordReject("Invalid nonce/MAC length");
        await enqueueWrite(encodeWsCloseFrame(4003, "Invalid nonce/MAC length"));
        return;
      }

      const safeLabel =
        typeof parsedAuth.label === "string" && parsedAuth.label.trim()
          ? parsedAuth.label.trim().slice(0, 64)
          : "Secondary Profile";

      let sessionClientId: string;
      let handshakeSecretBytes: Uint8Array;
      let serverMac: Uint8Array;
      let issuedCredentials: { clientId: string; clientSecret: string } | null = null;

      if (parsedAuth.type === "auth") {
        if (
          typeof parsedAuth.clientId !== "string" ||
          parsedAuth.clientId.length === 0 ||
          parsedAuth.clientId.length > 128
        ) {
          recordReject("Invalid clientId");
          await enqueueWrite(encodeWsCloseFrame(4003, "Invalid clientId"));
          return;
        }
        const authRes = await this.authDelegate.authenticateClient({
          clientId: parsedAuth.clientId,
          label: safeLabel,
          clientNonce,
          serverNonce,
          macBytes,
        });

        if (!authRes.ok) {
          recordReject(authRes.reason);
          await enqueueWrite(encodeWsCloseFrame(4003, authRes.reason));
          return;
        }

        sessionClientId = parsedAuth.clientId;
        handshakeSecretBytes = authRes.secretBytes;

        serverMac = await computeHandshakeMac(
          handshakeSecretBytes,
          "tsproxy-v1-server-auth",
          clientNonce,
          serverNonce,
          instanceId,
          sessionClientId
        );
      } else {
        if (!this.authDelegate.authenticatePair) {
          recordReject("Pairing is not supported");
          await enqueueWrite(encodeWsCloseFrame(4003, "Pairing is not supported"));
          return;
        }
        if (
          !Number.isSafeInteger(parsedAuth.inviteSeq) ||
          parsedAuth.inviteSeq < 1 ||
          !Number.isInteger(parsedAuth.expiresAt) ||
          !Number.isFinite(parsedAuth.expiresAt) ||
          parsedAuth.expiresAt <= 0
        ) {
          recordReject("Invalid pairing parameters");
          await enqueueWrite(encodeWsCloseFrame(4003, "Invalid pairing parameters"));
          return;
        }

        const pairRes = await this.authDelegate.authenticatePair({
          inviteSeq: parsedAuth.inviteSeq,
          expiresAt: parsedAuth.expiresAt,
          label: safeLabel,
          clientNonce,
          serverNonce,
          macBytes,
        });

        if (!pairRes.ok) {
          recordReject(pairRes.reason);
          await enqueueWrite(encodeWsCloseFrame(4003, pairRes.reason));
          return;
        }

        sessionClientId = pairRes.clientId;
        handshakeSecretBytes = pairRes.handshakeSecretBytes;
        issuedCredentials = {
          clientId: pairRes.clientId,
          clientSecret: pairRes.clientSecret,
        };

        serverMac = await computePairHandshakeMac(
          handshakeSecretBytes,
          "tsproxy-v2-pair-server",
          clientNonce,
          serverNonce,
          instanceId,
          parsedAuth.inviteSeq,
          parsedAuth.expiresAt
        );
      }

      let serverSeq = 0;
      let expectedClientSeq = 0;
      let c2sKey: CryptoKey;
      let s2cKey: CryptoKey;

      type QueuedControl = { event: ReadonlyClientEvent; resolve: () => void };
      const controlQueue: QueuedControl[] = [];
      let pendingStatus: { event: ReadonlyClientEvent; resolve: () => void } | null = null;
      let pumping = false;

      resolveQueued = () => {
        while (controlQueue.length > 0) {
          controlQueue.shift()!.resolve();
        }
        if (pendingStatus) {
          const p = pendingStatus;
          pendingStatus = null;
          p.resolve();
        }
      };

      const startPump = () => {
        if (pumping || closed) return;
        pumping = true;
        void (async () => {
          try {
            while (!closed) {
              let item: { event: ReadonlyClientEvent; resolve: () => void } | null = null;
              if (controlQueue.length > 0) {
                item = controlQueue.shift()!;
              } else if (pendingStatus) {
                item = pendingStatus;
                pendingStatus = null;
              } else {
                break;
              }
              try {
                const seq = serverSeq;
                serverSeq += 1;
                const enc = await encryptJsonFrame(s2cKey, DIR_SERVER_TO_CLIENT, seq, item.event);
                if (!closed) {
                  await withTimeout(
                    enqueueWrite(encodeWsFrame(WS_OPCODE_BINARY, enc)),
                    this.writeTimeoutMs,
                    "Control WS write"
                  );
                }
              } catch {
                writeFailed = true;
                item.resolve();
                void teardownClient();
                break;
              }
              item.resolve();
            }
          } finally {
            pumping = false;
            if (!closed && (controlQueue.length > 0 || pendingStatus !== null)) {
              startPump();
            }
          }
        })();
      };

      const sendControlEvent = (event: ReadonlyClientEvent): Promise<void> => {
        if (closed) return Promise.resolve();
        if (controlQueue.length >= MAX_WS_CONTROL_QUEUE) {
          void teardownClient({ code: 1011, reason: "Outbound queue overflow" });
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          controlQueue.push({ event, resolve });
          startPump();
        });
      };

      const sendStatusEvent = (event: ReadonlyClientEvent): Promise<void> => {
        if (closed) return Promise.resolve();
        if (pendingStatus) {
          pendingStatus.resolve();
        }
        return new Promise<void>((resolve) => {
          pendingStatus = { event, resolve };
          startPump();
        });
      };

      // Register immediately post-auth so concurrent revokeClient/disconnectAll cannot miss this session.
      activeSession = {
        clientId: sessionClientId,
        readyForBroadcast: false,
        sendStatus: sendStatusEvent,
        closeWithCode: async (code: number, reason: string) => {
          await teardownClient({ code, reason });
        },
      };
      authenticatedClientId = sessionClientId;
      this.sessions.add(activeSession);

      const isStillAuthorized = (): boolean =>
        !closed &&
        this.revocationEpoch === startRevocationEpoch &&
        (!this.authDelegate.isClientAuthorized ||
          this.authDelegate.isClientAuthorized(sessionClientId));

      if (!isStillAuthorized()) {
        await activeSession.closeWithCode(4003, "Client revoked");
        return;
      }

      // 4. Derive AES-256-GCM session keys before sending auth_ok.
      // Future improvement: upgrade initial pairing to use ephemeral ML-KEM (or hybrid
      // P-384 + ML-KEM) so pair.credentials gains forward secrecy if the invite URI is
      // recovered later. Avoid bare 256-bit curves (P-256 / X25519).
      ({ c2sKey, s2cKey } = await deriveSessionKeys(
        handshakeSecretBytes,
        clientNonce,
        serverNonce
      ));

      if (!isStillAuthorized()) {
        await activeSession.closeWithCode(4003, "Client revoked");
        return;
      }

      const authOkMsg: WsHandshakeMessage = {
        type: "auth_ok",
        serverMac: toBase64Url(serverMac),
      };
      await withTimeout(
        enqueueWrite(encodeWsFrame(WS_OPCODE_TEXT, textEncoder.encode(JSON.stringify(authOkMsg)))),
        this.writeTimeoutMs,
        "Control WS auth_ok write"
      );

      if (issuedCredentials) {
        await sendControlEvent({
          type: "pair.credentials",
          clientId: issuedCredentials.clientId,
          clientSecret: issuedCredentials.clientSecret,
        });
      }

      // Push initial encrypted status snapshot before opening session to broadcasts.
      await sendControlEvent({
        type: "status.update",
        status: sanitizeStatusForReadonly(this.getStatusSnapshot()),
      });

      if (!isStillAuthorized()) {
        await activeSession.closeWithCode(4003, "Client revoked");
        return;
      }

      activeSession.readyForBroadcast = true;
      notifiedConnected = true;
      this.authDelegate.onClientConnected(authenticatedClientId);

      // 5. Encrypted read-only command loop (ONLY control.ping allowed; zero mutating RPCs exist)
      while (!closed) {
        const frame = await readNextWsFrame();
        if (!frame) break;
        if (frame.opcode !== WS_OPCODE_BINARY) {
          await activeSession.closeWithCode(1003, "Expected encrypted binary frame");
          break;
        }
        let rawCmd: unknown;
        try {
          rawCmd = await decryptJsonFrame<unknown>(
            c2sKey,
            DIR_CLIENT_TO_SERVER,
            expectedClientSeq,
            frame.payload
          );
          expectedClientSeq += 1;
        } catch {
          await activeSession.closeWithCode(4003, "Decryption or replay error");
          break;
        }

        if (!rawCmd || typeof rawCmd !== "object" || Array.isArray(rawCmd)) {
          await activeSession.closeWithCode(1003, "Malformed command payload");
          break;
        }
        const cmd = rawCmd as { type?: unknown; ts?: unknown };

        if (cmd.type === "control.ping") {
          if (typeof cmd.ts !== "number" || !Number.isFinite(cmd.ts)) {
            await activeSession.closeWithCode(1002, "Invalid control.ping timestamp");
            break;
          }
          await sendControlEvent({ type: "control.pong", ts: cmd.ts });
        } else {
          recordReject(
            `Forbidden command on read-only WS: ${String(cmd.type ?? "unknown")}`
          );
          await sendControlEvent({
            type: "error",
            code: 403,
            message: "Read-only session: mutating commands are forbidden",
          });
        }
      }
    } catch (err) {
      if (!closed) {
        this.lastError = (err as Error)?.message || String(err);
        this.authDelegate.onDiagnosticChange?.();
      }
    } finally {
      this.activeClosers.delete(sock);
      if (activeSession) {
        this.sessions.delete(activeSession);
      }
      if (notifiedConnected && authenticatedClientId) {
        const stillConnected = [...this.sessions].some(
          (s) => s.clientId === authenticatedClientId && s.readyForBroadcast
        );
        if (!stillConnected) {
          this.authDelegate.onClientDisconnected(authenticatedClientId);
        }
      }
      await teardownClient();
    }
  }
}
