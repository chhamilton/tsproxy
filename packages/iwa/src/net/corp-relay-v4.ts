import {
  SSH_RELAY_AUTO_PORT_MAX,
  SSH_RELAY_AUTO_PORT_MIN,
  SSH_RELAY_DEFAULT_ALLOWED_ORIGINS,
  SSH_RELAY_PORT_MAX,
  SSH_RELAY_PORT_MIN,
  SshRelayDiagnostics,
  randomIdHex,
} from "@tsproxy/shared";
import { BufferedStreamReader } from "./buffered-reader.js";
import { withTimeout } from "./net-utils.js";
import { BidirectionalStream, SocksDialer } from "./socks5.js";
import {
  WS_OPCODE_BINARY,
  WS_OPCODE_CLOSE,
  WS_OPCODE_CONT,
  WS_OPCODE_PING,
  WS_OPCODE_PONG,
  computeWebSocketAccept,
  encodeWsCloseFrame,
  encodeWsFrame,
  tryDecodeWsClientFrame,
} from "./ws-server.js";

export const CORP_RELAY_TAG_CONNECT_SUCCESS = 1;
export const CORP_RELAY_TAG_DATA = 4;
export const CORP_RELAY_TAG_ACK = 7;
export const CORP_RELAY_MAX_DATA_CHUNK = 16 * 1024;

const MAX_HTTP_HEADER_BYTES = 16 * 1024;
const MAX_ASSEMBLED_WS_BYTES = 4 * 1024 * 1024;
const XSSI_PREFIX = ")]}'\n";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeCorpV4ConnectSuccess(sid: string): Uint8Array {
  const sidBytes = textEncoder.encode(sid);
  const out = new Uint8Array(6 + sidBytes.length);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, CORP_RELAY_TAG_CONNECT_SUCCESS, false);
  dv.setUint32(2, sidBytes.length, false);
  out.set(sidBytes, 6);
  return out;
}

export function encodeCorpV4Data(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(6 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, CORP_RELAY_TAG_DATA, false);
  dv.setUint32(2, data.length, false);
  out.set(data, 6);
  return out;
}

export function encodeCorpV4Ack(ack: bigint): Uint8Array {
  const out = new Uint8Array(10);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, CORP_RELAY_TAG_ACK, false);
  dv.setBigUint64(2, ack, false);
  return out;
}

export type CorpV4ClientPacket =
  | { kind: "data"; data: Uint8Array }
  | { kind: "ack"; ack: bigint }
  | { kind: "unknown"; tag: number };

export function decodeCorpV4ClientPacket(
  buf: Uint8Array
): { status: "ok"; packet: CorpV4ClientPacket } | { status: "error"; reason: string } {
  if (buf.byteLength < 2) {
    return { status: "error", reason: "Corp-v4 packet shorter than 2 bytes" };
  }
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = dv.getUint16(0, false);

  if (tag === CORP_RELAY_TAG_DATA) {
    if (buf.byteLength < 6) {
      return { status: "error", reason: "Corp-v4 DATA packet truncated header" };
    }
    const len = dv.getUint32(2, false);
    if (6 + len !== buf.byteLength) {
      return {
        status: "error",
        reason: `Corp-v4 DATA length mismatch: header=${len} body=${buf.byteLength - 6}`,
      };
    }
    return {
      status: "ok",
      packet: { kind: "data", data: buf.subarray(6, 6 + len) },
    };
  }

  if (tag === CORP_RELAY_TAG_ACK) {
    if (buf.byteLength < 10) {
      return { status: "error", reason: "Corp-v4 ACK packet truncated" };
    }
    return {
      status: "ok",
      packet: { kind: "ack", ack: dv.getBigUint64(2, false) },
    };
  }

  return { status: "ok", packet: { kind: "unknown", tag } };
}

export function truncateCloseReason(reason: string, maxUtf8Bytes = 120): string {
  const clean = reason.replace(/[\r\n]+/g, " ").trim();
  let used = 0;
  let out = "";
  for (const ch of clean) {
    const chLen = textEncoder.encode(ch).byteLength;
    if (used + chLen > maxUtf8Bytes) {
      break;
    }
    out += ch;
    used += chLen;
  }
  return out;
}

export type CorpRelayHttpParseResult =
  | { status: "need_more" }
  | { status: "reject"; httpStatus: number; reason: string; origin?: string }
  | { status: "options"; origin: string; bytesConsumed: number }
  | { status: "endpoint"; origin: string; bytesConsumed: number }
  | { status: "cookie"; origin: string; bytesConsumed: number }
  | {
      status: "ws_connect";
      origin: string;
      secWebSocketKey: string;
      host: string;
      port: number;
      dstUsername: string;
      bytesConsumed: number;
    };

export function parseCorpRelayHttpRequest(
  buf: Uint8Array,
  allowedHosts: readonly string[],
  allowedOrigins: readonly string[]
): CorpRelayHttpParseResult {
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
  if (reqParts.length !== 3 || reqParts[2] !== "HTTP/1.1") {
    return { status: "reject", httpStatus: 400, reason: "Invalid HTTP/1.1 request line" };
  }
  const method = reqParts[0]!;
  const rawTarget = reqParts[1]!;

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

  const hostHdr = headers.get("host");
  if (!hostHdr || !allowedHosts.includes(hostHdr)) {
    return {
      status: "reject",
      httpStatus: 403,
      reason: `Unexpected Host header: ${hostHdr ?? "<missing>"}`,
    };
  }

  const origin = headers.get("origin");
  if (!origin || !allowedOrigins.includes(origin)) {
    return {
      status: "reject",
      httpStatus: 403,
      reason: `Forbidden Origin: ${origin ?? "<missing>"}`,
    };
  }

  let url: URL;
  try {
    url = new URL(rawTarget, `http://${hostHdr}`);
  } catch {
    return { status: "reject", httpStatus: 400, reason: "Malformed request target", origin };
  }

  const bytesConsumed = headerEnd + 4;
  const pathname = url.pathname;

  if (pathname === "/endpoint" || pathname === "/cookie") {
    if (method === "OPTIONS") {
      return { status: "options", origin, bytesConsumed };
    }
    if (method !== "GET") {
      return {
        status: "reject",
        httpStatus: 405,
        reason: `Method ${method} not allowed for ${pathname}`,
        origin,
      };
    }
    return {
      status: pathname === "/endpoint" ? "endpoint" : "cookie",
      origin,
      bytesConsumed,
    };
  }

  if (pathname === "/v4/reconnect") {
    return {
      status: "reject",
      httpStatus: 410,
      reason: "Session reconnect is not supported by TsProxy Corp Relay v4",
      origin,
    };
  }

  if (pathname !== "/v4/connect") {
    return {
      status: "reject",
      httpStatus: 404,
      reason: `Unknown relay path: ${pathname}`,
      origin,
    };
  }

  if (method !== "GET") {
    return {
      status: "reject",
      httpStatus: 405,
      reason: `Method ${method} not allowed for /v4/connect`,
      origin,
    };
  }

  const upgrade = headers.get("upgrade")?.toLowerCase();
  const connTokens = (headers.get("connection") ?? "")
    .toLowerCase()
    .split(",")
    .map((s) => s.trim());
  if (upgrade !== "websocket" || !connTokens.includes("upgrade")) {
    return {
      status: "reject",
      httpStatus: 400,
      reason: "Missing WebSocket upgrade headers",
      origin,
    };
  }

  if (headers.get("sec-websocket-version") !== "13") {
    return {
      status: "reject",
      httpStatus: 400,
      reason: "Unsupported Sec-WebSocket-Version",
      origin,
    };
  }

  const wsKey = headers.get("sec-websocket-key");
  if (!wsKey || !/^[A-Za-z0-9+/]{22}==$/.test(wsKey)) {
    return { status: "reject", httpStatus: 400, reason: "Invalid Sec-WebSocket-Key", origin };
  }

  const protoTokens = (headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!protoTokens.includes("ssh")) {
    return {
      status: "reject",
      httpStatus: 400,
      reason: "Missing required Sec-WebSocket-Protocol: ssh",
      origin,
    };
  }

  const targetHost = (url.searchParams.get("host") ?? "").trim();
  const portStr = (url.searchParams.get("port") ?? "").trim();
  if (!targetHost) {
    return { status: "reject", httpStatus: 400, reason: "Missing host query parameter", origin };
  }
  if (!/^\d+$/.test(portStr)) {
    return { status: "reject", httpStatus: 400, reason: "Invalid port query parameter", origin };
  }
  const targetPort = Number(portStr);
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    return { status: "reject", httpStatus: 400, reason: `Out-of-range port: ${portStr}`, origin };
  }

  return {
    status: "ws_connect",
    origin,
    secWebSocketKey: wsKey,
    host: targetHost,
    port: targetPort,
    dstUsername: url.searchParams.get("dstUsername") ?? "",
    bytesConsumed,
  };
}

export function buildCorpRelayJsonResponse(origin: string, endpoint: string): Uint8Array {
  const body = `${XSSI_PREFIX}${JSON.stringify({ endpoint })}`;
  const bodyBytes = textEncoder.encode(body);
  const headers = [
    "HTTP/1.1 200 OK",
    "Content-Type: application/json; charset=utf-8",
    `Access-Control-Allow-Origin: ${origin}`,
    "Access-Control-Allow-Credentials: true",
    "Vary: Origin",
    "Cache-Control: no-store",
    `Content-Length: ${bodyBytes.byteLength}`,
    "Connection: close",
    "",
    "",
  ].join("\r\n");
  const headerBytes = textEncoder.encode(headers);
  const out = new Uint8Array(headerBytes.byteLength + bodyBytes.byteLength);
  out.set(headerBytes, 0);
  out.set(bodyBytes, headerBytes.byteLength);
  return out;
}

function buildOptionsResponse(origin: string): Uint8Array {
  return textEncoder.encode(
    [
      "HTTP/1.1 204 No Content",
      `Access-Control-Allow-Origin: ${origin}`,
      "Access-Control-Allow-Credentials: true",
      "Access-Control-Allow-Methods: GET, OPTIONS",
      "Access-Control-Allow-Headers: *",
      "Vary: Origin",
      "Content-Length: 0",
      "Connection: close",
      "",
      "",
    ].join("\r\n")
  );
}

function buildHttpErrorResponse(status: number, reason: string, origin?: string): Uint8Array {
  const statusText =
    status === 400
      ? "Bad Request"
      : status === 403
        ? "Forbidden"
        : status === 404
          ? "Not Found"
          : status === 405
            ? "Method Not Allowed"
            : status === 410
              ? "Gone"
              : status === 431
                ? "Request Header Fields Too Large"
                : "Error";
  const body = `${reason}\n`;
  const bodyBytes = textEncoder.encode(body);
  const lines = [
    `HTTP/1.1 ${status} ${statusText}`,
    "Content-Type: text/plain; charset=utf-8",
    `Content-Length: ${bodyBytes.byteLength}`,
    "Connection: close",
  ];
  if (origin) {
    lines.push(`Access-Control-Allow-Origin: ${origin}`);
    lines.push("Access-Control-Allow-Credentials: true");
    lines.push("Vary: Origin");
  }
  lines.push("", "");
  const headerBytes = textEncoder.encode(lines.join("\r\n"));
  const out = new Uint8Array(headerBytes.byteLength + bodyBytes.byteLength);
  out.set(headerBytes, 0);
  out.set(bodyBytes, headerBytes.byteLength);
  return out;
}

const DEFAULT_SSH_MAX_CONNECTIONS = 64;
const DEFAULT_SSH_HANDSHAKE_TIMEOUT_MS = 10_000;

export interface CorpRelayV4ServerOptions {
  allowedOrigins?: readonly string[];
  onDiagnosticChange?: () => void;
  maxConnections?: number;
  handshakeTimeoutMs?: number;
}

export interface CorpRelayStartOptions {
  allowFallback?: boolean;
  excludePorts?: readonly number[];
}

/**
 * Localhost-only Corp Relay v4 WebSocket server for ChromeOS Terminal and
 * Secure Shell (nassh/wassh). Enforces strict Host + Origin allowlists and
 * delegates outbound connections to the injected SocksDialer.
 */
export class CorpRelayV4Server {
  private readonly allowedOrigins: readonly string[];
  private readonly onDiagnosticChange?: () => void;
  private readonly maxConnections: number;
  private readonly handshakeTimeoutMs: number;

  private serverSocket: TCPServerSocket | null = null;
  private acceptReader: ReadableStreamDefaultReader<TCPSocket> | null = null;
  private acceptDone: Promise<void> | null = null;
  private running = false;
  private enabled = false;
  private port: number | null = null;
  private activeSockets = new Set<TCPSocket>();
  private activeSessions = 0;
  private totalSessions = 0;
  private lastRoute: string | null = null;
  private lastError: string | null = null;
  private lastErrorAt: number | null = null;
  private lastReject: string | null = null;

  constructor(
    private readonly dialer: SocksDialer,
    options: CorpRelayV4ServerOptions = {}
  ) {
    this.allowedOrigins = options.allowedOrigins ?? SSH_RELAY_DEFAULT_ALLOWED_ORIGINS;
    this.onDiagnosticChange = options.onDiagnosticChange;
    this.maxConnections = options.maxConnections ?? DEFAULT_SSH_MAX_CONNECTIONS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_SSH_HANDSHAKE_TIMEOUT_MS;
  }

  getPort(): number | null {
    return this.port;
  }

  setPortForTest(port: number): void {
    this.port = port;
    this.running = true;
    this.enabled = true;
  }

  setEnabledState(enabled: boolean): void {
    let changed = false;
    if (this.enabled !== enabled) {
      this.enabled = enabled;
      changed = true;
    }
    if (!enabled && (this.lastError !== null || this.lastErrorAt !== null)) {
      this.lastError = null;
      this.lastErrorAt = null;
      changed = true;
    }
    if (changed) {
      this.onDiagnosticChange?.();
    }
  }

  recordRoute(routeSummary: string): void {
    this.lastRoute = routeSummary;
    this.onDiagnosticChange?.();
  }

  getDiagnostics(): SshRelayDiagnostics {
    return {
      enabled: this.enabled,
      listening: this.running && this.port !== null,
      port: this.port,
      activeSessions: this.activeSessions,
      totalSessions: this.totalSessions,
      lastRoute: this.lastRoute,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt,
      lastReject: this.lastReject,
    };
  }

  async start(requestedPort: number, options: CorpRelayStartOptions = {}): Promise<number> {
    if (!Number.isInteger(requestedPort) || requestedPort < SSH_RELAY_PORT_MIN || requestedPort > SSH_RELAY_PORT_MAX) {
      const msg = `SSH relay port must be between ${SSH_RELAY_PORT_MIN} and ${SSH_RELAY_PORT_MAX}`;
      this.enabled = true;
      this.recordError(msg);
      throw new Error(msg);
    }

    if (this.running && this.port === requestedPort) {
      this.enabled = true;
      this.lastError = null;
      this.lastErrorAt = null;
      this.onDiagnosticChange?.();
      return this.port;
    }

    const excluded = new Set<number>(options.excludePorts ?? []);
    const candidates: number[] = [];
    if (!options.allowFallback || !excluded.has(requestedPort)) {
      candidates.push(requestedPort);
    }
    if (options.allowFallback) {
      const span = SSH_RELAY_AUTO_PORT_MAX - SSH_RELAY_AUTO_PORT_MIN + 1;
      for (let i = 0; i < 64 && candidates.length < 13; i++) {
        const rand = SSH_RELAY_AUTO_PORT_MIN + Math.floor(Math.random() * span);
        if (!excluded.has(rand) && !candidates.includes(rand)) {
          candidates.push(rand);
        }
      }
    }

    let newSrv: TCPServerSocket | null = null;
    let newReadable: ReadableStream<TCPSocket> | null = null;
    let boundPort: number | null = null;
    let lastErr: unknown = null;

    for (const candidate of candidates) {
      try {
        const srv = new TCPServerSocket("127.0.0.1", { localPort: candidate });
        const { readable, localPort } = await srv.opened;
        newSrv = srv;
        newReadable = readable;
        boundPort = localPort ?? candidate;
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!newSrv && options.allowFallback) {
      try {
        const srv = new TCPServerSocket("127.0.0.1");
        const { readable, localPort } = await srv.opened;
        if (!localPort) {
          try {
            await srv.close();
          } catch {
            // Ignore
          }
          throw new Error("TCPServerSocket opened without localPort");
        }
        newSrv = srv;
        newReadable = readable;
        boundPort = localPort;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!newSrv || !newReadable || boundPort === null) {
      const errDetail = (lastErr as Error)?.message ?? String(lastErr ?? "unknown error");
      const msg = options.allowFallback
        ? `Failed to bind SSH relay on 127.0.0.1: ${errDetail}`
        : `Failed to bind SSH relay on 127.0.0.1:${requestedPort}: ${errDetail}`;
      this.enabled = true;
      this.recordError(msg);
      throw new Error(msg);
    }

    // Swap in the new listener before tearing down the previous socket for zero-downtime rebinds.
    const prevSrv = this.serverSocket;
    const prevReader = this.acceptReader;
    const prevAcceptDone = this.acceptDone;
    const prevSockets = [...this.activeSockets];

    this.serverSocket = newSrv;
    this.port = boundPort;
    this.running = true;
    this.enabled = true;
    this.activeSockets.clear();
    this.acceptReader = null;
    this.acceptDone = null;
    this.lastError = null;
    this.lastErrorAt = null;

    if (prevReader) {
      try {
        await prevReader.cancel();
      } catch {
        // Ignore
      }
      try {
        prevReader.releaseLock();
      } catch {
        // Ignore
      }
    }
    if (prevAcceptDone) {
      await prevAcceptDone.catch(() => {});
    }
    for (const sock of prevSockets) {
      try {
        await sock.close();
      } catch {
        // Ignore
      }
    }
    if (prevSrv) {
      try {
        await prevSrv.close();
      } catch (err) {
        console.warn("[tsproxy-ssh-relay] server close failed:", (err as Error)?.message ?? String(err));
      }
    }

    this.acceptDone = this.acceptLoop(newReadable, newSrv);
    this.onDiagnosticChange?.();
    return this.port;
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

    // Direct Sockets TCPServerSocket.close() fails while opened.readable is locked.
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

    for (const sock of this.activeSockets) {
      try {
        await sock.close();
      } catch {
        // Ignore
      }
    }
    this.activeSockets.clear();
    if (srv) {
      try {
        await srv.close();
      } catch (err) {
        console.warn("[tsproxy-ssh-relay] server close failed:", (err as Error)?.message ?? String(err));
      }
    }
    this.onDiagnosticChange?.();
  }

  private recordError(msg: string): void {
    this.lastError = msg;
    this.lastErrorAt = Date.now();
    console.warn("[tsproxy-ssh-relay]", msg);
    this.onDiagnosticChange?.();
  }

  private recordReject(msg: string): void {
    this.lastReject = msg;
    console.warn("[tsproxy-ssh-relay] reject:", msg);
    this.onDiagnosticChange?.();
  }

  private async acceptLoop(readable: ReadableStream<TCPSocket>, srv: TCPServerSocket): Promise<void> {
    const reader = readable.getReader();
    this.acceptReader = reader;
    try {
      while (this.running && this.serverSocket === srv) {
        const { value: sock, done } = await reader.read();
        if (done || !sock || !this.running || this.serverSocket !== srv) break;
        if (this.activeSockets.size >= this.maxConnections) {
          this.recordReject(`503 Too many SSH relay connections (${this.maxConnections})`);
          void sock.close().catch(() => {});
          continue;
        }
        this.activeSockets.add(sock);
        void this.handleClient(sock).finally(() => {
          this.activeSockets.delete(sock);
        });
      }
    } catch (err) {
      if (this.running && this.serverSocket === srv) {
        this.recordError((err as Error).message || String(err));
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

  async handleClient(clientSocket: TCPSocket): Promise<void> {
    let buffered: BufferedStreamReader | null = null;
    let clientWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
    let upstream: BidirectionalStream | null = null;
    let upstreamClosed = false;
    let clientClosed = false;
    let countedSession = false;

    const closeUpstreamOnce = async (): Promise<void> => {
      if (upstreamClosed || !upstream) return;
      upstreamClosed = true;
      try {
        await upstream.close();
      } catch {
        // Ignore
      }
    };
    const closeClientOnce = async (): Promise<void> => {
      if (clientClosed) return;
      clientClosed = true;
      try {
        await clientSocket.close();
      } catch {
        // Ignore
      }
    };

    const deadline = Date.now() + this.handshakeTimeoutMs;
    try {
      const opened = await withTimeout(
        clientSocket.opened,
        this.handshakeTimeoutMs,
        "SSH relay socket open"
      );
      buffered = new BufferedStreamReader(opened.readable.getReader());
      clientWriter = opened.writable.getWriter();

      const activePort = this.port;
      if (activePort === null) {
        await clientWriter.write(buildHttpErrorResponse(503, "SSH relay not listening"));
        return;
      }

      const allowedHosts = [`127.0.0.1:${activePort}`, `localhost:${activePort}`];

      let req: CorpRelayHttpParseResult;
      while (true) {
        req = parseCorpRelayHttpRequest(buffered.peek(), allowedHosts, this.allowedOrigins);
        if (req.status === "need_more") {
          if (!(await buffered.fillMore(MAX_HTTP_HEADER_BYTES, deadline))) return;
          continue;
        }
        break;
      }

      if (req.status === "reject") {
        this.recordReject(`${req.httpStatus} ${req.reason}`);
        await clientWriter.write(buildHttpErrorResponse(req.httpStatus, req.reason, req.origin));
        return;
      }

      buffered.consume(req.bytesConsumed);

      if (req.status === "options") {
        await clientWriter.write(buildOptionsResponse(req.origin));
        return;
      }

      if (req.status === "endpoint" || req.status === "cookie") {
        await clientWriter.write(buildCorpRelayJsonResponse(req.origin, `127.0.0.1:${activePort}`));
        return;
      }

      // WebSocket upgrade for /v4/connect
      const accept = await computeWebSocketAccept(req.secWebSocketKey);
      const upgradeResp = [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "Sec-WebSocket-Protocol: ssh",
        "",
        "",
      ].join("\r\n");

      let sendQueue: Promise<void> = Promise.resolve();
      const writerRef = clientWriter;
      const sendFrame = (bytes: Uint8Array): Promise<void> => {
        const next = sendQueue.then(
          () => writerRef.write(bytes),
          () => writerRef.write(bytes)
        );
        sendQueue = next.catch(() => {});
        return next;
      };

      await sendFrame(textEncoder.encode(upgradeResp));

      let closeSent = false;
      const sendCloseOnce = async (code: number, reason: string): Promise<void> => {
        if (closeSent) return;
        closeSent = true;
        try {
          await sendFrame(encodeWsCloseFrame(code, truncateCloseReason(reason)));
        } catch {
          // Ignore write errors during close
        }
      };

      try {
        upstream = await this.dialer.dial(req.host, req.port);
      } catch (err) {
        const msg = `Dial ${req.host}:${req.port} failed: ${(err as Error).message || String(err)}`;
        this.recordError(msg);
        await sendCloseOnce(4000, msg);
        return;
      }

      this.activeSessions += 1;
      this.totalSessions += 1;
      countedSession = true;
      this.onDiagnosticChange?.();

      const sid = randomIdHex(8);
      await sendFrame(encodeWsFrame(WS_OPCODE_BINARY, encodeCorpV4ConnectSuccess(sid)));

      const upstreamWriter = upstream.writable.getWriter();
      const upstreamReader = upstream.readable.getReader();
      let clientDataReceived = 0n;

      const clientPump = (async () => {
        let fragOpcode: number | null = null;
        let fragParts: Uint8Array[] = [];
        let fragLen = 0;

        try {
          while (true) {
            const decoded = tryDecodeWsClientFrame(buffered!.peek());
            if (decoded.status === "need_more") {
              if (!(await buffered!.fillMore(MAX_ASSEMBLED_WS_BYTES + 16))) {
                break;
              }
              continue;
            }
            if (decoded.status === "error") {
              await sendCloseOnce(1002, decoded.reason);
              break;
            }

            buffered!.consume(decoded.bytesConsumed);
            const { fin, opcode, payload } = decoded.frame;

            if (opcode === WS_OPCODE_PING) {
              await sendFrame(encodeWsFrame(WS_OPCODE_PONG, payload));
              continue;
            }
            if (opcode === WS_OPCODE_PONG) {
              continue;
            }
            if (opcode === WS_OPCODE_CLOSE) {
              await sendCloseOnce(1000, "Closed by client");
              break;
            }

            let fullPayload: Uint8Array | null = null;
            let fullOpcode = opcode;

            if (opcode === WS_OPCODE_CONT) {
              if (fragOpcode === null) {
                await sendCloseOnce(1002, "Unexpected continuation frame");
                break;
              }
              fragLen += payload.byteLength;
              if (fragLen > MAX_ASSEMBLED_WS_BYTES) {
                await sendCloseOnce(1009, "Fragmented message too large");
                break;
              }
              fragParts.push(payload);
              if (fin) {
                const merged = new Uint8Array(fragLen);
                let off = 0;
                for (const part of fragParts) {
                  merged.set(part, off);
                  off += part.byteLength;
                }
                fullPayload = merged;
                fullOpcode = fragOpcode;
                fragOpcode = null;
                fragParts = [];
                fragLen = 0;
              }
            } else if (!fin) {
              if (fragOpcode !== null) {
                await sendCloseOnce(1002, "Nested fragmented frame");
                break;
              }
              fragOpcode = opcode;
              fragParts = [payload];
              fragLen = payload.byteLength;
              if (fragLen > MAX_ASSEMBLED_WS_BYTES) {
                await sendCloseOnce(1009, "Fragmented message too large");
                break;
              }
            } else {
              if (fragOpcode !== null) {
                await sendCloseOnce(1002, "Interleaved frame during fragmentation");
                break;
              }
              fullPayload = payload;
            }

            if (fullPayload === null) {
              continue;
            }

            if (fullOpcode !== WS_OPCODE_BINARY) {
              await sendCloseOnce(1003, "Only binary Corp-v4 frames are accepted");
              break;
            }

            const pktRes = decodeCorpV4ClientPacket(fullPayload);
            if (pktRes.status === "error") {
              await sendCloseOnce(1002, pktRes.reason);
              break;
            }

            if (pktRes.packet.kind === "data") {
              if (pktRes.packet.data.byteLength > 0) {
                await upstreamWriter.write(pktRes.packet.data);
                clientDataReceived += BigInt(pktRes.packet.data.byteLength);
              }
              await sendFrame(encodeWsFrame(WS_OPCODE_BINARY, encodeCorpV4Ack(clientDataReceived)));
            }
            // Client ACK and unknown tags are intentionally ignored.
          }
        } catch (err) {
          await sendCloseOnce(1011, (err as Error).message || "Client pump error");
        } finally {
          try {
            await upstreamWriter.close();
          } catch {
            // Ignore
          }
          try {
            upstreamWriter.releaseLock();
          } catch {
            // Ignore
          }
        }
      })();

      const upstreamPump = (async () => {
        try {
          while (true) {
            const { value, done } = await upstreamReader.read();
            if (done || !value) break;
            for (let off = 0; off < value.byteLength; off += CORP_RELAY_MAX_DATA_CHUNK) {
              const slice = value.subarray(
                off,
                Math.min(off + CORP_RELAY_MAX_DATA_CHUNK, value.byteLength)
              );
              await sendFrame(encodeWsFrame(WS_OPCODE_BINARY, encodeCorpV4Data(slice)));
            }
          }
          await sendCloseOnce(1000, "Upstream closed");
        } catch (err) {
          const msg = (err as Error).message || "Upstream read error";
          this.recordError(msg);
          await sendCloseOnce(1011, msg);
        } finally {
          try {
            upstreamReader.releaseLock();
          } catch {
            // Ignore
          }
        }
      })();

      await Promise.race([clientPump, upstreamPump]);
      await sendQueue;
      await Promise.allSettled([closeUpstreamOnce(), closeClientOnce()]);
      await Promise.allSettled([clientPump, upstreamPump]);
    } catch {
      // Ignore connection teardown errors
    } finally {
      if (countedSession) {
        this.activeSessions = Math.max(0, this.activeSessions - 1);
        this.onDiagnosticChange?.();
      }
      if (clientWriter) {
        try {
          clientWriter.releaseLock();
        } catch {
          // Ignore
        }
      }
      if (buffered) {
        if (countedSession) {
          buffered.release();
        } else {
          await buffered.cancelAndRelease();
        }
      }
      await closeUpstreamOnce();
      await closeClientOnce();
    }
  }
}
