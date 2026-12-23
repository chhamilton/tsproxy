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
import {
  CORP_RELAY_MAX_DATA_CHUNK,
  CORP_RELAY_TAG_DATA,
  CorpRelayHttpParseResult,
  buildCorpRelayJsonResponse,
  decodeCorpV4ClientPacket,
  encodeCorpV4Ack,
  encodeCorpV4ConnectSuccess,
  encodeCorpV4Data,
  parseCorpRelayHttpRequest,
} from "./corp-relay-protocol.js";
import { withTimeout } from "./net-utils.js";
import { BidirectionalStream, SocksDialer } from "./socks5.js";
import {
  MAX_HTTP_HEADER_BYTES,
  MAX_WS_PAYLOAD_BYTES,
  WS_OPCODE_BINARY,
  computeWebSocketAccept,
  createWriteQueue,
  encodeWsCloseFrame,
  encodeWsFrame,
  readNextWsMessage,
  truncateCloseReason,
} from "./ws-framing.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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
                : status === 503
                  ? "Service Unavailable"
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
  private activeClosers = new Map<TCPSocket, () => Promise<void>>();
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
      if (this.running) {
        this.enabled = true;
      }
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
      let srv: TCPServerSocket | null = null;
      try {
        srv = new TCPServerSocket("127.0.0.1", { localPort: candidate });
        const { readable, localPort } = await srv.opened;
        newSrv = srv;
        newReadable = readable;
        boundPort = localPort ?? candidate;
        break;
      } catch (err) {
        if (srv) {
          void srv.close().catch(() => {});
        }
        lastErr = err;
      }
    }

    if (!newSrv && options.allowFallback) {
      let srv: TCPServerSocket | null = null;
      try {
        srv = new TCPServerSocket("127.0.0.1");
        const { readable, localPort } = await srv.opened;
        if (!localPort) {
          throw new Error("TCPServerSocket opened without localPort");
        }
        newSrv = srv;
        newReadable = readable;
        boundPort = localPort;
      } catch (err) {
        if (srv) {
          void srv.close().catch(() => {});
        }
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
    const prevClosers = [...this.activeClosers.values()];
    const prevSockets = [...this.activeSockets];

    this.serverSocket = newSrv;
    this.port = boundPort;
    this.running = true;
    this.enabled = true;
    this.activeClosers.clear();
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
    await Promise.allSettled(prevClosers.map((fn) => fn()));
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

    const closers = [...this.activeClosers.values()];
    this.activeClosers.clear();
    await Promise.allSettled(closers.map((fn) => fn()));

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
    let upstreamWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
    let upstreamReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let upstreamClosed = false;
    let clientClosed = false;
    let countedSession = false;
    let writeFailed = false;
    let forceClosePromise: Promise<void> | null = null;

    const releaseClientStreams = async (clean: boolean): Promise<void> => {
      if (clientWriter) {
        const w = clientWriter;
        clientWriter = null;
        if (clean) {
          try {
            await withTimeout(w.close(), 1000, "SSH relay writer close");
          } catch {
            try {
              await withTimeout(w.abort(), 1000, "SSH relay writer abort");
            } catch {
              // Ignore
            }
          }
        } else {
          try {
            await withTimeout(w.abort(), 1000, "SSH relay writer abort");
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
    };

    const closeUpstreamOnce = async (): Promise<void> => {
      if (upstreamClosed || !upstream) return;
      upstreamClosed = true;
      if (upstreamWriter) {
        const uw = upstreamWriter;
        upstreamWriter = null;
        try {
          await uw.abort();
        } catch {
          // Ignore
        }
        try {
          uw.releaseLock();
        } catch {
          // Ignore
        }
      }
      if (upstreamReader) {
        const ur = upstreamReader;
        upstreamReader = null;
        try {
          await ur.cancel();
        } catch {
          // Ignore
        }
        try {
          ur.releaseLock();
        } catch {
          // Ignore
        }
      }
      try {
        await upstream.close();
      } catch {
        // Ignore
      }
    };
    const closeClientOnce = async (): Promise<void> => {
      if (clientClosed) return;
      clientClosed = true;
      await releaseClientStreams(!writeFailed);
      try {
        await clientSocket.close();
      } catch {
        // Ignore
      }
    };

    const forceCloseClient = (): Promise<void> => {
      if (forceClosePromise) return forceClosePromise;
      forceClosePromise = (async () => {
        writeFailed = true;
        await releaseClientStreams(false);
        if (upstreamReader) {
          await upstreamReader.cancel().catch(() => {});
        }
        await Promise.allSettled([closeUpstreamOnce(), closeClientOnce()]);
      })();
      return forceClosePromise;
    };

    this.activeClosers.set(clientSocket, forceCloseClient);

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

      const writeQueue = createWriteQueue(clientWriter);
      const sendFrame = (data: Uint8Array) =>
        writeQueue.write(data).catch((err) => {
          writeFailed = true;
          throw err;
        });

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

      const localUpstreamWriter = upstream.writable.getWriter();
      const localUpstreamReader = upstream.readable.getReader();
      upstreamWriter = localUpstreamWriter;
      upstreamReader = localUpstreamReader;
      let clientDataReceived = 0n;

      const clientPump = (async () => {
        try {
          while (buffered) {
            const msg = await readNextWsMessage({
              buffered,
              sendFrame,
              sendClose: sendCloseOnce,
              maxPayloadBytes: MAX_WS_PAYLOAD_BYTES,
              closeReason: "Closed by client",
            });
            if (!msg) {
              break;
            }
            if (msg.opcode !== WS_OPCODE_BINARY) {
              await sendCloseOnce(1003, "Only binary Corp-v4 frames are accepted");
              break;
            }

            const pktRes = decodeCorpV4ClientPacket(msg.payload);
            if (pktRes.status === "error") {
              await sendCloseOnce(1002, pktRes.reason);
              break;
            }

            if (pktRes.packet.kind === "data") {
              if (pktRes.packet.data.byteLength > 0) {
                await localUpstreamWriter.write(pktRes.packet.data);
                clientDataReceived += BigInt(pktRes.packet.data.byteLength);
              }
              await sendFrame(encodeWsFrame(WS_OPCODE_BINARY, encodeCorpV4Ack(clientDataReceived)));
            }
            // Client ACK and unknown tags are intentionally ignored.
          }
        } catch (err) {
          await sendCloseOnce(1011, (err as Error).message || "Client pump error");
        } finally {
          if (upstreamWriter === localUpstreamWriter) {
            upstreamWriter = null;
            try {
              await localUpstreamWriter.close();
            } catch {
              // Ignore
            }
            try {
              localUpstreamWriter.releaseLock();
            } catch {
              // Ignore
            }
          }
        }
      })();

      const upstreamPump = (async () => {
        try {
          while (true) {
            const { value, done } = await localUpstreamReader.read();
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
          if (upstreamReader === localUpstreamReader) {
            upstreamReader = null;
            try {
              localUpstreamReader.releaseLock();
            } catch {
              // Ignore
            }
          }
        }
      })();

      await Promise.race([clientPump, upstreamPump]);
      await withTimeout(writeQueue.drain(), 1000, "SSH relay drain").catch(() => {
        writeFailed = true;
      });
      await releaseClientStreams(!writeFailed);
      if (upstreamReader) {
        const ur = upstreamReader;
        upstreamReader = null;
        try {
          await ur.cancel();
        } catch {
          // Ignore
        }
        try {
          ur.releaseLock();
        } catch {
          // Ignore
        }
      }
      if (upstreamWriter) {
        const uw = upstreamWriter;
        upstreamWriter = null;
        try {
          await uw.close();
        } catch {
          // Ignore
        }
        try {
          uw.releaseLock();
        } catch {
          // Ignore
        }
      }
      await Promise.allSettled([clientPump, upstreamPump]);
      await Promise.allSettled([closeUpstreamOnce(), closeClientOnce()]);
    } catch {
      // Ignore connection teardown errors
    } finally {
      this.activeClosers.delete(clientSocket);
      if (countedSession) {
        this.activeSessions = Math.max(0, this.activeSessions - 1);
        this.onDiagnosticChange?.();
      }
      await releaseClientStreams(!writeFailed);
      await closeUpstreamOnce();
      await closeClientOnce();
    }
  }
}
