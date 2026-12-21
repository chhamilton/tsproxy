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

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HTTP_HEADER_BYTES = 16 * 1024;
const MAX_PRE_AUTH_WS_BYTES = 16 * 1024;
const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
const WS_MAX_HEADER_OVERHEAD = 14;

export const WS_OPCODE_CONT = 0x0;
export const WS_OPCODE_TEXT = 0x1;
export const WS_OPCODE_BINARY = 0x2;
export const WS_OPCODE_CLOSE = 0x8;
export const WS_OPCODE_PING = 0x9;
export const WS_OPCODE_PONG = 0xa;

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
  const limit = Math.min(buf.length, MAX_HTTP_HEADER_BYTES);
  let headerEnd = -1;
  for (let i = 0; i <= limit - 4; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
      headerEnd = i;
      break;
    }
  }
  if (headerEnd === -1) {
    if (buf.length >= MAX_HTTP_HEADER_BYTES) {
      return { status: "reject", httpStatus: 431, reason: "HTTP headers too large" };
    }
    return { status: "need_more" };
  }

  const headerText = textDecoder.decode(buf.subarray(0, headerEnd));
  const lines = headerText.split("\r\n");
  if (lines.length === 0) {
    return { status: "reject", httpStatus: 400, reason: "Empty HTTP request" };
  }
  const reqParts = lines[0]!.split(" ");
  if (reqParts.length !== 3 || reqParts[0] !== "GET" || reqParts[1] !== "/ws" || reqParts[2] !== "HTTP/1.1") {
    return { status: "reject", httpStatus: 404, reason: "Only GET /ws HTTP/1.1 is permitted" };
  }

  const headers = new Map<string, string>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const colon = line.indexOf(":");
    if (colon <= 0) {
      return { status: "reject", httpStatus: 400, reason: "Malformed HTTP header line" };
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers.set(name, val);
  }

  const host = headers.get("host");
  if (host !== expectedHost) {
    return { status: "reject", httpStatus: 403, reason: `Unexpected Host header: ${host ?? "<missing>"}` };
  }

  const origin = headers.get("origin");
  if (origin !== expectedOrigin) {
    return { status: "reject", httpStatus: 403, reason: `Forbidden Origin: ${origin ?? "<missing>"}` };
  }

  const upgrade = headers.get("upgrade")?.toLowerCase();
  const connTokens = (headers.get("connection") ?? "")
    .toLowerCase()
    .split(",")
    .map((s) => s.trim());
  if (upgrade !== "websocket" || !connTokens.includes("upgrade")) {
    return { status: "reject", httpStatus: 400, reason: "Missing WebSocket upgrade headers" };
  }

  if (headers.get("sec-websocket-version") !== "13") {
    return { status: "reject", httpStatus: 400, reason: "Unsupported Sec-WebSocket-Version" };
  }

  const wsKey = headers.get("sec-websocket-key");
  if (!wsKey || !/^[A-Za-z0-9+/]{22}==$/.test(wsKey)) {
    return { status: "reject", httpStatus: 400, reason: "Invalid Sec-WebSocket-Key" };
  }

  return {
    status: "ok",
    secWebSocketKey: wsKey,
    bytesConsumed: headerEnd + 4,
  };
}

export async function computeWebSocketAccept(secWebSocketKey: string): Promise<string> {
  const input = textEncoder.encode(secWebSocketKey + WS_MAGIC_GUID);
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-1", input));
  let binary = "";
  for (let i = 0; i < digest.length; i++) {
    binary += String.fromCharCode(digest[i]!);
  }
  return btoa(binary);
}

export function encodeWsFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) {
    headerLen = 4;
  } else if (len > 0xffff) {
    headerLen = 10;
  }

  const out = new Uint8Array(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = len;
  } else if (len <= 0xffff) {
    out[1] = 126;
    new DataView(out.buffer).setUint16(2, len, false);
  } else {
    out[1] = 127;
    const view = new DataView(out.buffer);
    view.setUint32(2, 0, false);
    view.setUint32(6, len, false);
  }
  out.set(payload, headerLen);
  return out;
}

function truncateUtf8(input: string, maxBytes: number): Uint8Array {
  const clean = input.replace(/[\r\n]+/g, " ").trim();
  const chunks: Uint8Array[] = [];
  let used = 0;
  for (const ch of clean) {
    const encoded = textEncoder.encode(ch);
    if (used + encoded.byteLength > maxBytes) {
      break;
    }
    chunks.push(encoded);
    used += encoded.byteLength;
  }
  const out = new Uint8Array(used);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export function encodeWsCloseFrame(code: number, reason = ""): Uint8Array {
  // RFC 6455 §5.5: control frame payload must be <= 125 bytes (2-byte code + <= 123-byte reason).
  const reasonBytes = truncateUtf8(reason, 123);
  const payload = new Uint8Array(2 + reasonBytes.byteLength);
  new DataView(payload.buffer).setUint16(0, code, false);
  payload.set(reasonBytes, 2);
  return encodeWsFrame(WS_OPCODE_CLOSE, payload);
}

export type WsFrameDecodeResult =
  | { status: "need_more" }
  | { status: "error"; reason: string }
  | {
      status: "ok";
      frame: { fin: boolean; opcode: number; payload: Uint8Array };
      bytesConsumed: number;
    };

export function tryDecodeWsClientFrame(
  buf: Uint8Array,
  maxPayloadBytes = MAX_WS_PAYLOAD_BYTES
): WsFrameDecodeResult {
  if (buf.length < 2) return { status: "need_more" };
  const b0 = buf[0]!;
  const b1 = buf[1]!;
  if ((b0 & 0x70) !== 0) {
    return { status: "error", reason: "Reserved WebSocket bits must be zero" };
  }
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  if (!masked) {
    return { status: "error", reason: "RFC 6455 client frames must be masked" };
  }

  let payloadLen = b1 & 0x7f;
  let offset = 2;
  if (payloadLen === 126) {
    if (buf.length < 4) return { status: "need_more" };
    payloadLen = new DataView(buf.buffer, buf.byteOffset + 2, 2).getUint16(0, false);
    offset = 4;
  } else if (payloadLen === 127) {
    if (buf.length < 10) return { status: "need_more" };
    const view = new DataView(buf.buffer, buf.byteOffset + 2, 8);
    const high = view.getUint32(0, false);
    const low = view.getUint32(4, false);
    if (high !== 0 || low > maxPayloadBytes) {
      return { status: "error", reason: "WebSocket frame exceeds max allowed size" };
    }
    payloadLen = low;
    offset = 10;
  }

  if ((opcode & 0x08) !== 0) {
    if (!fin) {
      return { status: "error", reason: "Control frames must not be fragmented" };
    }
    if (payloadLen > 125) {
      return { status: "error", reason: "Control frame payload exceeds 125 bytes" };
    }
  }

  if (payloadLen > maxPayloadBytes) {
    return { status: "error", reason: "WebSocket frame exceeds max allowed size" };
  }

  const totalLen = offset + 4 + payloadLen;
  if (buf.length < totalLen) {
    return { status: "need_more" };
  }

  const maskKey = buf.subarray(offset, offset + 4);
  const maskedData = buf.subarray(offset + 4, totalLen);
  const payload = new Uint8Array(payloadLen);
  for (let i = 0; i < payloadLen; i++) {
    payload[i] = maskedData[i]! ^ maskKey[i & 3]!;
  }

  return {
    status: "ok",
    frame: { fin, opcode, payload },
    bytesConsumed: totalLen,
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
  onClientConnected(clientId: string): void;
  onClientDisconnected(clientId: string): void;
  onDiagnosticChange?: () => void;
}

interface ActiveWsSession {
  clientId: string;
  sendEvent: (event: ReadonlyClientEvent) => Promise<void>;
  closeWithCode: (code: number, reason: string) => Promise<void>;
}

const DEFAULT_WS_MAX_CONNECTIONS = 32;
const DEFAULT_WS_HANDSHAKE_TIMEOUT_MS = 10_000;

export interface ReadonlyWsServerOptions {
  maxConnections?: number;
  handshakeTimeoutMs?: number;
}

export class ReadonlyWsServer {
  private serverSocket: TCPServerSocket | null = null;
  private running = false;
  private port: number | null = null;
  private sessions = new Set<ActiveWsSession>();
  private sockets = new Set<TCPSocket>();
  private totalAccepted = 0;
  private lastReject: string | null = null;
  private lastError: string | null = null;
  private readonly maxConnections: number;
  private readonly handshakeTimeoutMs: number;

  constructor(
    private readonly expectedExtensionId: string,
    private readonly getInstanceId: () => string,
    private readonly getStatusSnapshot: () => EngineStatus,
    private readonly authDelegate: WsAuthDelegate,
    options?: ReadonlyWsServerOptions
  ) {
    this.maxConnections = options?.maxConnections ?? DEFAULT_WS_MAX_CONNECTIONS;
    this.handshakeTimeoutMs = options?.handshakeTimeoutMs ?? DEFAULT_WS_HANDSHAKE_TIMEOUT_MS;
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
        void this.acceptLoop(readable);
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
        void this.acceptLoop(readable);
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
      promises.push(session.sendEvent({ type: "status.update", status: sanitized }));
    }
    await Promise.allSettled(promises);
  }

  async disconnectClient(clientId: string, reason = "Client revoked"): Promise<void> {
    const targets = [...this.sessions].filter((s) => s.clientId === clientId);
    await Promise.allSettled(targets.map((s) => s.closeWithCode(4003, reason)));
  }

  async disconnectAll(reason = "All clients revoked"): Promise<void> {
    await Promise.allSettled([...this.sessions].map((s) => s.closeWithCode(4003, reason)));
  }

  async stop(): Promise<void> {
    this.running = false;
    this.port = null;
    await this.disconnectAll("Server stopping");
    const srv = this.serverSocket;
    this.serverSocket = null;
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

  private async acceptLoop(readable: ReadableStream<TCPSocket>): Promise<void> {
    const reader = readable.getReader();
    try {
      while (this.running) {
        const { value: sock, done } = await reader.read();
        if (done || !sock) break;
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
      if (this.running) {
        this.lastError = (err as Error)?.message || String(err);
        this.authDelegate.onDiagnosticChange?.();
      }
    } finally {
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

    // Serialize all socket writes per connection to keep seq ordering strict
    let writeQueue: Promise<void> = Promise.resolve();
    const enqueueWrite = (bytes: Uint8Array): Promise<void> => {
      writeQueue = writeQueue.then(async () => {
        if (!writer) return;
        await writer.write(bytes);
      });
      return writeQueue;
    };

    const deadline = Date.now() + this.handshakeTimeoutMs;
    try {
      const opened = await withTimeout(
        sock.opened,
        this.handshakeTimeoutMs,
        "Control WS socket open"
      );
      buffered = new BufferedStreamReader(opened.readable.getReader());
      writer = opened.writable.getWriter();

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
            `HTTP/1.1 ${res.httpStatus} Forbidden\r\nConnection: close\r\nContent-Length: ${bodyBytes.byteLength}\r\n\r\n`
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

      // Helper to read next complete unfragmented WS message
      const readNextWsFrame = async (
        deadlineAtMs?: number,
        maxPayloadBytes = MAX_WS_PAYLOAD_BYTES
      ): Promise<{ opcode: number; payload: Uint8Array } | null> => {
        let fragmentedOpcode: number | null = null;
        const fragments: Uint8Array[] = [];
        let totalFragBytes = 0;

        while (true) {
          const decoded = tryDecodeWsClientFrame(buffered!.peek(), maxPayloadBytes);
          if (decoded.status === "need_more") {
            let gotMore: boolean;
            try {
              gotMore = await buffered!.fillMore(
                maxPayloadBytes + WS_MAX_HEADER_OVERHEAD,
                deadlineAtMs
              );
            } catch (err) {
              const msg = (err as Error)?.message || "";
              if (msg.startsWith("Buffered stream exceeded")) {
                await enqueueWrite(encodeWsCloseFrame(1009, "Message too large"));
                return null;
              }
              throw err;
            }
            if (!gotMore) {
              return null;
            }
            continue;
          }
          if (decoded.status === "error") {
            await enqueueWrite(encodeWsCloseFrame(1002, decoded.reason));
            return null;
          }
          buffered!.consume(decoded.bytesConsumed);
          const { fin, opcode, payload } = decoded.frame;

          if (opcode === WS_OPCODE_CLOSE) {
            await enqueueWrite(encodeWsCloseFrame(1000, "bye"));
            return null;
          }
          if (opcode === WS_OPCODE_PING) {
            await enqueueWrite(encodeWsFrame(WS_OPCODE_PONG, payload));
            continue;
          }
          if (opcode === WS_OPCODE_PONG) {
            continue;
          }

          if (opcode === WS_OPCODE_CONT) {
            if (fragmentedOpcode === null) {
              await enqueueWrite(encodeWsCloseFrame(1002, "Unexpected continuation frame"));
              return null;
            }
            totalFragBytes += payload.length;
            if (totalFragBytes > maxPayloadBytes) {
              await enqueueWrite(encodeWsCloseFrame(1009, "Fragmented message too large"));
              return null;
            }
            fragments.push(payload);
            if (fin) {
              const merged = new Uint8Array(totalFragBytes);
              let off = 0;
              for (const f of fragments) {
                merged.set(f, off);
                off += f.length;
              }
              return { opcode: fragmentedOpcode, payload: merged };
            }
            continue;
          }

          if (fragmentedOpcode !== null) {
            await enqueueWrite(encodeWsCloseFrame(1002, "Interleaved frame during fragmentation"));
            return null;
          }

          if (fin) {
            return { opcode, payload };
          }
          fragmentedOpcode = opcode;
          fragments.push(payload);
          totalFragBytes = payload.length;
        }
      };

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

      // 4. Derive AES-256-GCM session keys before sending auth_ok.
      // Future improvement: upgrade initial pairing to use ephemeral ML-KEM (or hybrid
      // P-384 + ML-KEM) so pair.credentials gains forward secrecy if the invite URI is
      // recovered later. Avoid bare 256-bit curves (P-256 / X25519).
      const { c2sKey, s2cKey } = await deriveSessionKeys(
        handshakeSecretBytes,
        clientNonce,
        serverNonce
      );

      const authOkMsg: WsHandshakeMessage = {
        type: "auth_ok",
        serverMac: toBase64Url(serverMac),
      };
      await enqueueWrite(encodeWsFrame(WS_OPCODE_TEXT, textEncoder.encode(JSON.stringify(authOkMsg))));

      let serverSeq = 0;
      let expectedClientSeq = 0;
      let closed = false;
      let sendQueue: Promise<void> = Promise.resolve();

      const sendEncryptedEvent = (event: ReadonlyClientEvent): Promise<void> => {
        const next = sendQueue.then(async () => {
          if (closed) return;
          const seq = serverSeq;
          serverSeq += 1;
          const enc = await encryptJsonFrame(s2cKey, DIR_SERVER_TO_CLIENT, seq, event);
          await enqueueWrite(encodeWsFrame(WS_OPCODE_BINARY, enc));
        });
        sendQueue = next.catch(() => {});
        return next;
      };

      activeSession = {
        clientId: sessionClientId,
        sendEvent: sendEncryptedEvent,
        closeWithCode: async (code: number, reason: string) => {
          if (closed) return;
          closed = true;
          try {
            await enqueueWrite(encodeWsCloseFrame(code, reason));
          } catch {
            // Ignore
          }
          try {
            await sock.close();
          } catch {
            // Ignore
          }
        },
      };

      authenticatedClientId = sessionClientId;

      if (issuedCredentials) {
        await sendEncryptedEvent({
          type: "pair.credentials",
          clientId: issuedCredentials.clientId,
          clientSecret: issuedCredentials.clientSecret,
        });
      }

      // Notify admin/UI before adding to sessions so broadcastAll() does not race initial frames.
      this.authDelegate.onClientConnected(authenticatedClientId);

      // Push initial encrypted status snapshot
      await sendEncryptedEvent({
        type: "status.update",
        status: sanitizeStatusForReadonly(this.getStatusSnapshot()),
      });

      this.sessions.add(activeSession);

      // 5. Encrypted read-only command loop (ONLY control.ping allowed; zero mutating RPCs exist)
      while (!closed) {
        const frame = await readNextWsFrame();
        if (!frame) break;
        if (frame.opcode !== WS_OPCODE_BINARY) {
          await activeSession.closeWithCode(1003, "Expected encrypted binary frame");
          break;
        }
        let cmd: ReadonlyClientCommand;
        try {
          cmd = await decryptJsonFrame<ReadonlyClientCommand>(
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

        if (cmd.type === "control.ping") {
          await sendEncryptedEvent({ type: "control.pong", ts: cmd.ts });
        } else {
          recordReject(
            `Forbidden command on read-only WS: ${String((cmd as { type?: unknown }).type ?? "unknown")}`
          );
          await sendEncryptedEvent({
            type: "error",
            code: 403,
            message: "Read-only session: mutating commands are forbidden",
          });
        }
      }
    } catch (err) {
      this.lastError = (err as Error)?.message || String(err);
      this.authDelegate.onDiagnosticChange?.();
    } finally {
      if (activeSession) {
        this.sessions.delete(activeSession);
      }
      if (authenticatedClientId) {
        const stillConnected = [...this.sessions].some((s) => s.clientId === authenticatedClientId);
        if (!stillConnected) {
          this.authDelegate.onClientDisconnected(authenticatedClientId);
        }
      }
      if (writer) {
        try {
          writer.releaseLock();
        } catch {
          // Ignore
        }
      }
      if (buffered) {
        await buffered.cancelAndRelease();
      }
      try {
        await sock.close();
      } catch {
        // Ignore
      }
    }
  }
}
