import { BufferedStreamReader, pumpBufferedToWritable, pumpReadableToWritable } from "./buffered-reader.js";
import { isSelfLoopTarget, withTimeout } from "./net-utils.js";

export const SOCKS_VERSION = 0x05;
export const SOCKS_AUTH_NONE = 0x00;
export const SOCKS_AUTH_NO_ACCEPTABLE = 0xff;
export const SOCKS_CMD_CONNECT = 0x01;
export const SOCKS_ATYP_IPV4 = 0x01;
export const SOCKS_ATYP_DOMAIN = 0x03;
export const SOCKS_ATYP_IPV6 = 0x04;

export const SOCKS_REP_SUCCEEDED = 0x00;
export const SOCKS_REP_GENERAL_FAILURE = 0x01;
export const SOCKS_REP_NOT_ALLOWED = 0x02;
export const SOCKS_REP_HOST_UNREACHABLE = 0x04;
export const SOCKS_REP_CONNECTION_REFUSED = 0x05;
export const SOCKS_REP_CMD_NOT_SUPPORTED = 0x07;
export const SOCKS_REP_ATYP_NOT_SUPPORTED = 0x08;

const textDecoder = new TextDecoder();

export type GreetingParseResult =
  | { status: "need_more" }
  | { status: "error"; reason: string }
  | { status: "ok"; methods: Uint8Array; bytesConsumed: number };

export function parseSocks5Greeting(buf: Uint8Array): GreetingParseResult {
  if (buf.length < 2) {
    return { status: "need_more" };
  }
  const ver = buf[0]!;
  if (ver !== SOCKS_VERSION) {
    return { status: "error", reason: `Unsupported SOCKS version ${ver}` };
  }
  const nMethods = buf[1]!;
  if (nMethods === 0) {
    return { status: "error", reason: "SOCKS5 greeting specified 0 auth methods" };
  }
  if (buf.length < 2 + nMethods) {
    return { status: "need_more" };
  }
  return {
    status: "ok",
    methods: buf.subarray(2, 2 + nMethods),
    bytesConsumed: 2 + nMethods,
  };
}

export type ConnectParseResult =
  | { status: "need_more" }
  | { status: "error"; replyCode: number; reason: string }
  | { status: "ok"; host: string; port: number; atyp: number; bytesConsumed: number };

function formatIpv6(bytes: Uint8Array): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) {
    const val = (bytes[i]! << 8) | bytes[i + 1]!;
    groups.push(val.toString(16));
  }
  return groups.join(":");
}

export function parseSocks5ConnectRequest(buf: Uint8Array): ConnectParseResult {
  if (buf.length < 4) {
    return { status: "need_more" };
  }
  const ver = buf[0]!;
  const cmd = buf[1]!;
  const atyp = buf[3]!;
  if (ver !== SOCKS_VERSION) {
    return { status: "error", replyCode: SOCKS_REP_GENERAL_FAILURE, reason: `Bad version ${ver}` };
  }
  if (cmd !== SOCKS_CMD_CONNECT) {
    return {
      status: "error",
      replyCode: SOCKS_REP_CMD_NOT_SUPPORTED,
      reason: `Unsupported SOCKS5 command ${cmd}`,
    };
  }

  if (atyp === SOCKS_ATYP_IPV4) {
    const total = 4 + 4 + 2;
    if (buf.length < total) return { status: "need_more" };
    const host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
    const port = (buf[8]! << 8) | buf[9]!;
    return { status: "ok", host, port, atyp, bytesConsumed: total };
  }

  if (atyp === SOCKS_ATYP_DOMAIN) {
    if (buf.length < 5) return { status: "need_more" };
    const len = buf[4]!;
    if (len === 0) {
      return { status: "error", replyCode: SOCKS_REP_GENERAL_FAILURE, reason: "Empty domain name" };
    }
    const total = 5 + len + 2;
    if (buf.length < total) return { status: "need_more" };
    const host = textDecoder.decode(buf.subarray(5, 5 + len));
    const port = (buf[5 + len]! << 8) | buf[6 + len]!;
    return { status: "ok", host, port, atyp, bytesConsumed: total };
  }

  if (atyp === SOCKS_ATYP_IPV6) {
    const total = 4 + 16 + 2;
    if (buf.length < total) return { status: "need_more" };
    const host = formatIpv6(buf.subarray(4, 20));
    const port = (buf[20]! << 8) | buf[21]!;
    return { status: "ok", host, port, atyp, bytesConsumed: total };
  }

  return {
    status: "error",
    replyCode: SOCKS_REP_ATYP_NOT_SUPPORTED,
    reason: `Unsupported SOCKS5 address type ${atyp}`,
  };
}

export function buildSocks5GreetingReply(method: number): Uint8Array {
  return new Uint8Array([SOCKS_VERSION, method & 0xff]);
}

export function buildSocks5ConnectReply(replyCode: number): Uint8Array {
  // BND.ADDR = 0.0.0.0, BND.PORT = 0
  return new Uint8Array([SOCKS_VERSION, replyCode & 0xff, 0x00, SOCKS_ATYP_IPV4, 0, 0, 0, 0, 0, 0]);
}

export interface BidirectionalStream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
}

export class SocksDialError extends Error {
  constructor(
    public readonly replyCode: number,
    message: string
  ) {
    super(message);
  }
}

export interface SocksDialer {
  dial(host: string, port: number): Promise<BidirectionalStream>;
}

const DEFAULT_DIRECT_DIAL_TIMEOUT_MS = 15_000;
const DEFAULT_SOCKS_MAX_CONNECTIONS = 256;
const DEFAULT_SOCKS_HANDSHAKE_TIMEOUT_MS = 10_000;

export interface DirectTcpDialerOptions {
  dialTimeoutMs?: number;
  getForbiddenSelfPorts?: () => Iterable<number>;
}

export class DirectTcpDialer implements SocksDialer {
  private readonly dialTimeoutMs: number;
  private readonly getForbiddenSelfPorts?: () => Iterable<number>;

  constructor(options?: DirectTcpDialerOptions) {
    this.dialTimeoutMs = options?.dialTimeoutMs ?? DEFAULT_DIRECT_DIAL_TIMEOUT_MS;
    this.getForbiddenSelfPorts = options?.getForbiddenSelfPorts;
  }

  async dial(host: string, port: number): Promise<BidirectionalStream> {
    if (port <= 0 || port > 65535) {
      throw new SocksDialError(SOCKS_REP_GENERAL_FAILURE, `Invalid target port: ${port}`);
    }
    const selfPorts = this.getForbiddenSelfPorts?.();
    if (selfPorts && isSelfLoopTarget(host, port, selfPorts)) {
      throw new SocksDialError(SOCKS_REP_NOT_ALLOWED, "Refusing to dial TsProxy internal port");
    }
    const socket = new TCPSocket(host, port, { noDelay: true });
    try {
      const opened = await withTimeout(
        socket.opened,
        this.dialTimeoutMs,
        `Direct TCP dial ${host}:${port}`
      );
      return {
        readable: opened.readable,
        writable: opened.writable,
        close: () => socket.close(),
      };
    } catch (err) {
      void socket.close().catch(() => {});
      const msg = (err as Error).message || String(err);
      const code = /refused/i.test(msg)
        ? SOCKS_REP_CONNECTION_REFUSED
        : /not allowed|access|policy/i.test(msg)
          ? SOCKS_REP_NOT_ALLOWED
          : SOCKS_REP_HOST_UNREACHABLE;
      throw new SocksDialError(code, msg);
    }
  }
}

export interface Socks5ServerStats {
  port: number | null;
  totalConnections: number;
  activeConnections: number;
  lastError: string | null;
  lastErrorAt: number | null;
}

export interface Socks5ServerOptions {
  maxConnections?: number;
  handshakeTimeoutMs?: number;
}

export class Socks5Server {
  private serverSocket: TCPServerSocket | null = null;
  private running = false;
  private port: number | null = null;
  private totalConnections = 0;
  private activeSockets = new Set<TCPSocket>();
  private lastError: string | null = null;
  private lastErrorAt: number | null = null;
  private readonly maxConnections: number;
  private readonly handshakeTimeoutMs: number;

  constructor(
    private readonly dialer: SocksDialer,
    private readonly onStatsChange?: (stats: Socks5ServerStats) => void,
    private readonly onError?: (errMsg: string) => void,
    options?: Socks5ServerOptions
  ) {
    this.maxConnections = options?.maxConnections ?? DEFAULT_SOCKS_MAX_CONNECTIONS;
    this.handshakeTimeoutMs = options?.handshakeTimeoutMs ?? DEFAULT_SOCKS_HANDSHAKE_TIMEOUT_MS;
  }

  getPort(): number | null {
    return this.port;
  }

  getStats(): Socks5ServerStats {
    return {
      port: this.port,
      totalConnections: this.totalConnections,
      activeConnections: this.activeSockets.size,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt,
    };
  }

  async start(): Promise<number> {
    if (this.running && this.port !== null) {
      return this.port;
    }
    // Omit localPort so Direct Sockets allocates an OS ephemeral port cleanly.
    const server = new TCPServerSocket("127.0.0.1");
    this.serverSocket = server;
    const { readable, localPort } = await server.opened;
    if (!localPort) {
      throw new Error("TCPServerSocket opened without localPort");
    }
    this.running = true;
    this.port = localPort;
    this.lastError = null;
    this.lastErrorAt = null;
    this.emitStats();

    void this.acceptLoop(readable);
    return localPort;
  }

  async stop(): Promise<void> {
    this.running = false;
    this.port = null;
    this.lastError = null;
    this.lastErrorAt = null;
    const srv = this.serverSocket;
    this.serverSocket = null;
    for (const sock of this.activeSockets) {
      try {
        await sock.close();
      } catch {
        // Ignore close errors
      }
    }
    this.activeSockets.clear();
    if (srv) {
      try {
        await srv.close();
      } catch {
        // Ignore close errors
      }
    }
    this.emitStats();
  }

  private emitStats(): void {
    this.onStatsChange?.(this.getStats());
  }

  private recordError(msg: string): void {
    this.lastError = msg;
    this.lastErrorAt = Date.now();
    console.warn("[tsproxy-socks5]", msg);
    this.emitStats();
    this.onError?.(msg);
  }

  private async acceptLoop(readable: ReadableStream<TCPSocket>): Promise<void> {
    const reader = readable.getReader();
    try {
      while (this.running) {
        const { value: clientSocket, done } = await reader.read();
        if (done || !clientSocket) break;
        if (this.activeSockets.size >= this.maxConnections) {
          this.recordError(`SOCKS5 max concurrent connections (${this.maxConnections}) reached`);
          void clientSocket.close().catch(() => {});
          continue;
        }
        this.totalConnections += 1;
        this.activeSockets.add(clientSocket);
        this.emitStats();
        void this.handleClient(clientSocket).finally(() => {
          this.activeSockets.delete(clientSocket);
          this.emitStats();
        });
      }
    } catch (err) {
      if (this.running) {
        this.recordError((err as Error).message || String(err));
      }
    } finally {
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
    let handshakeCompleted = false;
    const deadline = Date.now() + this.handshakeTimeoutMs;

    try {
      const opened = await withTimeout(
        clientSocket.opened,
        this.handshakeTimeoutMs,
        "SOCKS5 socket open"
      );
      buffered = new BufferedStreamReader(opened.readable.getReader());
      clientWriter = opened.writable.getWriter();

      // Step 1: Greeting negotiation
      let greetingOk = false;
      while (!greetingOk) {
        const parsed = parseSocks5Greeting(buffered.peek());
        if (parsed.status === "need_more") {
          if (!(await buffered.fillMore(64 * 1024, deadline))) return;
          continue;
        }
        if (parsed.status === "error") {
          return;
        }
        const supportsNoAuth = parsed.methods.includes(SOCKS_AUTH_NONE);
        buffered.consume(parsed.bytesConsumed);
        if (!supportsNoAuth) {
          await clientWriter.write(buildSocks5GreetingReply(SOCKS_AUTH_NO_ACCEPTABLE));
          return;
        }
        await clientWriter.write(buildSocks5GreetingReply(SOCKS_AUTH_NONE));
        greetingOk = true;
      }

      // Step 2: CONNECT request
      let targetHost = "";
      let targetPort = 0;
      while (true) {
        const req = parseSocks5ConnectRequest(buffered.peek());
        if (req.status === "need_more") {
          if (!(await buffered.fillMore(64 * 1024, deadline))) return;
          continue;
        }
        if (req.status === "error") {
          await clientWriter.write(buildSocks5ConnectReply(req.replyCode));
          return;
        }
        buffered.consume(req.bytesConsumed);
        targetHost = req.host;
        targetPort = req.port;
        break;
      }

      // Step 3: Dial upstream
      try {
        upstream = await this.dialer.dial(targetHost, targetPort);
      } catch (err) {
        const rep =
          err instanceof SocksDialError ? err.replyCode : SOCKS_REP_HOST_UNREACHABLE;
        this.recordError(`Dial ${targetHost}:${targetPort} failed: ${(err as Error).message}`);
        await clientWriter.write(buildSocks5ConnectReply(rep));
        return;
      }

      await clientWriter.write(buildSocks5ConnectReply(SOCKS_REP_SUCCEEDED));
      clientWriter.releaseLock();
      clientWriter = null;
      handshakeCompleted = true;

      await Promise.all([
        pumpBufferedToWritable(buffered, upstream.writable),
        pumpReadableToWritable(upstream.readable, opened.writable),
      ]);
    } catch {
      // Ignore connection teardown errors
    } finally {
      if (clientWriter) {
        try {
          clientWriter.releaseLock();
        } catch {
          // Ignore
        }
      }
      if (buffered) {
        if (handshakeCompleted) {
          buffered.release();
        } else {
          await buffered.cancelAndRelease();
        }
      }
      if (upstream) {
        try {
          await upstream.close();
        } catch {
          // Ignore
        }
      }
      try {
        await clientSocket.close();
      } catch {
        // Ignore
      }
    }
  }
}
