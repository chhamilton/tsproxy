import {
  LocalNetworkPermissionState,
  UdpBridgeDiagnostics as SharedUdpBridgeDiagnostics,
} from "@tsproxy/shared";
import { PermissionsLike, queryLocalNetworkPermissionState } from "./local-network-permission.js";
import { withTimeout } from "./net-utils.js";

export type UdpBridgeDiagnostics = Omit<SharedUdpBridgeDiagnostics, "enabled">;

export interface UdpSocketLike {
  readonly opened: Promise<{
    readable: ReadableStream<UDPMessage>;
    writable: WritableStream<UDPMessage>;
    localAddress?: string;
    localPort?: number;
  }>;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

export type UdpSocketFactory = (options: UDPSocketOptions) => UdpSocketLike;

interface QueuedDatagram {
  data: Uint8Array<ArrayBuffer>;
  remoteAddress: string;
  remotePort: number;
}

interface UnderlyingUdpSocket {
  socket: UdpSocketLike;
  reader: ReadableStreamDefaultReader<UDPMessage>;
  writer: WritableStreamDefaultWriter<UDPMessage>;
  rxDone: Promise<void>;
  draining: boolean;
  failed: boolean;
  tornDown: boolean;
}

interface ManagedUdpSocket {
  id: number;
  network: string;
  bindAddr: string;
  boundPort: number;
  ipv6Only: boolean;
  txQueue: QueuedDatagram[];
  closed: boolean;
  underlying: UnderlyingUdpSocket | null;
  recoveryTimer: ReturnType<typeof setTimeout> | null;
  consecutiveFailures: number;
  teardownAttempt: Promise<void> | null;
  reopenAttempt: Promise<void> | null;
  onPacket: (data: Uint8Array, remoteAddress: string, remotePort: number) => void;
  onClose: () => void;
}

const DEFAULT_UDP_BUFFER_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TX_QUEUE = 256;
const PROBE_TIMEOUT_MS = 1500;
const OPEN_TIMEOUT_MS = 5000;
const CLOSE_TIMEOUT_MS = 500;
const PENDING_CLOSE_WAIT_MS = 1000;
const DEFAULT_REOPEN_BACKOFF_MS = [250, 500, 1000, 2000, 5000];

function bufferSourceToUint8Array(src: BufferSource): Uint8Array {
  if (src instanceof Uint8Array) {
    return src;
  }
  if (ArrayBuffer.isView(src)) {
    return new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
  }
  return new Uint8Array(src);
}

function normalizeRemoteAddress(raw: string): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const rest = trimmed.slice(7);
    if (rest.includes(".")) {
      return rest;
    }
  }
  return trimmed;
}

export function isUsableLocalIp(raw: string | undefined): raw is string {
  if (!raw) return false;
  const ip = normalizeRemoteAddress(raw);
  if (!ip) return false;
  const lower = ip.toLowerCase();
  if (
    lower === "0.0.0.0" ||
    lower === "::" ||
    lower === "::1" ||
    lower.startsWith("127.") ||
    lower.startsWith("169.254.") ||
    lower.startsWith("fe80:")
  ) {
    return false;
  }
  return true;
}

function defaultSocketFactory(options: UDPSocketOptions): UdpSocketLike {
  return new UDPSocket(options);
}

/**
 * Bridges Go/WASM nettype.PacketListener operations to Chromium IWA Direct Sockets UDPSocket.
 * Writes are queued with a bounded drop-newest ring so Go never deadlocks on JS promises.
 * Underlying UDPSocket stream aborts are recovered in-place without closing the logical socket
 * owned by Go/MagicSock.
 */
export class DirectSocketsUdpBridge implements WasmUdpBridge {
  private nextId = 1;
  private readonly sockets = new Map<number, ManagedUdpSocket>();
  private readonly pendingCloseTeardowns = new Set<Promise<void>>();
  private readonly factory: UdpSocketFactory;
  private readonly permissions?: PermissionsLike;
  private readonly maxTxQueue: number;
  private readonly reopenBackoffMs: number[];
  private readonly onDiagnosticChange?: () => void;
  private readonly onRebindNeeded?: (network: string) => void;

  private txPackets = 0;
  private rxPackets = 0;
  private txDropped = 0;
  private rxDropped = 0;
  private txErrors = 0;
  private rebinds = 0;
  private permissionState: LocalNetworkPermissionState = "unknown";
  private lastError: string | null = null;
  private closed = false;

  constructor(options?: {
    factory?: UdpSocketFactory;
    permissions?: PermissionsLike;
    maxTxQueue?: number;
    reopenBackoffMs?: number[];
    onDiagnosticChange?: () => void;
    onRebindNeeded?: (network: string) => void;
  }) {
    this.factory = options?.factory ?? defaultSocketFactory;
    this.permissions = options?.permissions;
    this.maxTxQueue = options?.maxTxQueue ?? DEFAULT_MAX_TX_QUEUE;
    this.reopenBackoffMs =
      options?.reopenBackoffMs && options.reopenBackoffMs.length > 0
        ? [...options.reopenBackoffMs]
        : [...DEFAULT_REOPEN_BACKOFF_MS];
    this.onDiagnosticChange = options?.onDiagnosticChange;
    this.onRebindNeeded = options?.onRebindNeeded;
  }

  isAvailable(): boolean {
    if (this.factory !== defaultSocketFactory) {
      return true;
    }
    return typeof UDPSocket === "function";
  }

  /**
   * Verifies that bound-mode UDPSocket creation is permitted in this context before
   * enabling UDP transport inside the Go/WASM engine.
   */
  async probeAvailability(): Promise<boolean> {
    if (!this.isAvailable()) {
      this.lastError = "UDPSocket API unavailable";
      return false;
    }
    const permState = await queryLocalNetworkPermissionState(this.permissions);
    this.permissionState = permState;
    if (permState === "denied") {
      this.lastError = "Local network permission denied";
      return false;
    }
    if (permState === "prompt") {
      this.lastError = "Local network permission required for direct P2P";
      return false;
    }
    let sock: UdpSocketLike | null = null;
    try {
      sock = this.factory({ localAddress: "0.0.0.0" });
      await withTimeout(sock.opened, PROBE_TIMEOUT_MS, "UDPSocket availability probe");
      this.lastError = null;
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    } finally {
      if (sock) {
        await withTimeout(sock.close(), CLOSE_TIMEOUT_MS, "UDP probe close").catch(() => {});
      }
    }
  }

  async probeLocalIps(extraTargets: string[] = []): Promise<string[]> {
    if (!this.isAvailable()) {
      return [];
    }
    const targets = new Set<string>();
    for (const raw of extraTargets) {
      const clean = (raw ?? "").trim().replace(/^\[|\]$/g, "");
      if (clean) targets.add(clean);
    }
    targets.add("1.1.1.1");
    targets.add("2606:4700:4700::1111");

    const seen = new Set<string>();
    const results: string[] = [];

    await Promise.all(
      Array.from(targets).map(async (target) => {
        let sock: UdpSocketLike | null = null;
        try {
          sock = this.factory({ remoteAddress: target, remotePort: 1 });
          const info = await withTimeout(sock.opened, PROBE_TIMEOUT_MS, `UDP probe ${target}`);
          const ip = info.localAddress ? normalizeRemoteAddress(info.localAddress) : "";
          if (isUsableLocalIp(ip)) {
            const key = ip.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              results.push(ip);
            }
          }
        } catch {
          // Best-effort probe; unreachable targets (e.g. IPv6 off, air-gapped LAN) are ignored.
        } finally {
          if (sock) {
            await withTimeout(sock.close(), CLOSE_TIMEOUT_MS, "UDP probe close").catch(() => {});
          }
        }
      })
    );

    return results;
  }

  private buildSocketOptions(
    bindAddr: string,
    localPort: number,
    ipv6Only: boolean
  ): UDPSocketOptions {
    const opts: UDPSocketOptions = {
      localAddress: bindAddr,
      sendBufferSize: DEFAULT_UDP_BUFFER_BYTES,
      receiveBufferSize: DEFAULT_UDP_BUFFER_BYTES,
    };
    if (localPort > 0) {
      opts.localPort = localPort;
    }
    if (ipv6Only) {
      opts.ipv6Only = true;
    }
    return opts;
  }

  async openSocket(
    network: string,
    localAddress: string,
    localPort: number,
    onPacket: (data: Uint8Array, remoteAddress: string, remotePort: number) => void,
    onClose: () => void
  ): Promise<WasmUdpOpenResult> {
    if (!this.isAvailable()) {
      throw new Error("Direct Sockets UDPSocket API unavailable");
    }
    if (this.closed) {
      throw new Error("Direct Sockets UDP bridge is closed");
    }
    if (this.pendingCloseTeardowns.size > 0) {
      await withTimeout(
        Promise.allSettled(Array.from(this.pendingCloseTeardowns)),
        PENDING_CLOSE_WAIT_MS,
        "UDP pending close teardown"
      ).catch(() => {});
    }
    if (this.closed) {
      throw new Error("Direct Sockets UDP bridge is closed");
    }

    const isV6 = network === "udp6";
    const bindAddr = localAddress.trim() || (isV6 ? "::" : "0.0.0.0");
    const ipv6Only =
      isV6 &&
      (bindAddr === "::" || bindAddr === "[::]" || bindAddr === "0:0:0:0:0:0:0:0");
    const opts = this.buildSocketOptions(bindAddr, localPort, ipv6Only);

    const socket = this.factory(opts);
    let info: {
      readable: ReadableStream<UDPMessage>;
      writable: WritableStream<UDPMessage>;
      localAddress?: string;
      localPort?: number;
    };
    try {
      info = await withTimeout(socket.opened, OPEN_TIMEOUT_MS, `UDP open ${network}`);
    } catch (err) {
      await withTimeout(socket.close(), CLOSE_TIMEOUT_MS, "UDP open error close").catch(() => {});
      throw err;
    }
    if (this.closed) {
      await withTimeout(socket.close(), CLOSE_TIMEOUT_MS, "UDP closed bridge close").catch(
        () => {}
      );
      throw new Error("Direct Sockets UDP bridge is closed");
    }

    const id = this.nextId++;
    const managed: ManagedUdpSocket = {
      id,
      network,
      bindAddr,
      boundPort: info.localPort ?? localPort,
      ipv6Only,
      txQueue: [],
      closed: false,
      underlying: null,
      recoveryTimer: null,
      consecutiveFailures: 0,
      teardownAttempt: null,
      reopenAttempt: null,
      onPacket,
      onClose,
    };
    this.sockets.set(id, managed);
    this.attachUnderlying(managed, socket, info);
    this.onDiagnosticChange?.();

    return {
      id,
      localAddress: normalizeRemoteAddress(info.localAddress || bindAddr),
      localPort: managed.boundPort,
    };
  }

  private attachUnderlying(
    managed: ManagedUdpSocket,
    socket: UdpSocketLike,
    info: { readable: ReadableStream<UDPMessage>; writable: WritableStream<UDPMessage> }
  ): UnderlyingUdpSocket {
    const reader = info.readable.getReader();
    const writer = info.writable.getWriter();
    const underlying: UnderlyingUdpSocket = {
      socket,
      reader,
      writer,
      rxDone: Promise.resolve(),
      draining: false,
      failed: false,
      tornDown: false,
    };
    managed.underlying = underlying;

    void socket.closed.then(
      () => {
        if (!managed.closed && !underlying.failed) {
          void this.handleUnderlyingFailure(
            managed,
            underlying,
            `UDP socket ${managed.id} closed unexpectedly`
          );
        }
      },
      (err) => {
        if (!managed.closed && !underlying.failed) {
          const msg = err instanceof Error ? err.message : String(err);
          void this.handleUnderlyingFailure(
            managed,
            underlying,
            `UDP socket ${managed.id} closed: ${msg}`
          );
        }
      }
    );

    underlying.rxDone = this.runRxLoop(managed, underlying);
    return underlying;
  }

  send(id: number, data: Uint8Array, remoteAddress: string, remotePort: number): void {
    const managed = this.sockets.get(id);
    if (!managed || managed.closed) {
      return;
    }
    if (!managed.underlying || managed.underlying.failed) {
      this.txDropped++;
      return;
    }
    if (managed.txQueue.length >= this.maxTxQueue) {
      this.txDropped++;
      return;
    }
    // Copy defensively because callers may reuse the backing buffer immediately.
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    managed.txQueue.push({
      data: copy,
      remoteAddress,
      remotePort,
    });
    if (!managed.underlying.draining) {
      void this.drainTx(managed, managed.underlying);
    }
  }

  closeSocket(id: number): void {
    const managed = this.sockets.get(id);
    if (!managed || managed.closed) {
      return;
    }
    void this.teardownLogical(managed);
  }

  closeAll(): void {
    this.closed = true;
    for (const id of Array.from(this.sockets.keys())) {
      this.closeSocket(id);
    }
  }

  kickRecovery(): void {
    for (const managed of Array.from(this.sockets.values())) {
      if (managed.closed || managed.underlying !== null) {
        continue;
      }
      if (managed.recoveryTimer !== null) {
        clearTimeout(managed.recoveryTimer);
        managed.recoveryTimer = null;
      }
      managed.consecutiveFailures = 0;
      void this.attemptReopen(managed);
    }
  }

  getDiagnostics(): UdpBridgeDiagnostics {
    let activeSockets = 0;
    for (const managed of this.sockets.values()) {
      if (!managed.closed && managed.underlying !== null && !managed.underlying.failed) {
        activeSockets++;
      }
    }
    return {
      available: this.isAvailable(),
      activeSockets,
      txPackets: this.txPackets,
      rxPackets: this.rxPackets,
      txDropped: this.txDropped,
      rxDropped: this.rxDropped,
      txErrors: this.txErrors,
      rebinds: this.rebinds,
      localNetworkPermission: this.permissionState,
      lastError: this.lastError,
    };
  }

  recordRxDrop(): void {
    this.rxDropped++;
  }

  private async runRxLoop(
    managed: ManagedUdpSocket,
    underlying: UnderlyingUdpSocket
  ): Promise<void> {
    try {
      while (!managed.closed && !underlying.failed) {
        const { value, done } = await underlying.reader.read();
        if (done) {
          if (!managed.closed && !underlying.failed) {
            void this.handleUnderlyingFailure(
              managed,
              underlying,
              `UDP socket ${managed.id} readable stream ended unexpectedly`
            );
          }
          break;
        }
        if (!value || !value.data || !value.remoteAddress || !value.remotePort) {
          continue;
        }
        const bytes = bufferSourceToUint8Array(value.data);
        const addr = normalizeRemoteAddress(value.remoteAddress);
        this.rxPackets++;
        managed.consecutiveFailures = 0;
        managed.onPacket(bytes, addr, value.remotePort);
      }
    } catch (err) {
      if (!managed.closed && !underlying.failed) {
        const msg = err instanceof Error ? err.message : String(err);
        void this.handleUnderlyingFailure(managed, underlying, `RX error: ${msg}`);
      }
    }
  }

  private async drainTx(managed: ManagedUdpSocket, underlying: UnderlyingUdpSocket): Promise<void> {
    underlying.draining = true;
    try {
      while (
        !managed.closed &&
        !underlying.failed &&
        managed.underlying === underlying &&
        managed.txQueue.length > 0
      ) {
        const item = managed.txQueue.shift()!;
        try {
          await underlying.writer.write({
            data: item.data,
            remoteAddress: item.remoteAddress,
            remotePort: item.remotePort,
          });
          this.txPackets++;
          managed.consecutiveFailures = 0;
        } catch (err) {
          if (managed.closed || underlying.failed) {
            return;
          }
          this.txErrors++;
          const msg = err instanceof Error ? err.message : String(err);
          const formatted = `TX ${item.remoteAddress}:${item.remotePort}: ${msg}`;
          this.lastError = formatted;
          console.warn("[tsproxy-udp]", formatted);
          this.onDiagnosticChange?.();

          const streamDead = await underlying.writer.ready.then(
            () => false,
            () => true
          );
          if (streamDead && !managed.closed && !underlying.failed) {
            console.warn("[tsproxy-udp] WritableStream errored; recovering socket", managed.id);
            void this.handleUnderlyingFailure(managed, underlying, formatted);
            return;
          }
        }
      }
    } finally {
      underlying.draining = false;
      if (
        !managed.closed &&
        managed.underlying &&
        !managed.underlying.failed &&
        !managed.underlying.draining &&
        managed.txQueue.length > 0
      ) {
        void this.drainTx(managed, managed.underlying);
      }
    }
  }

  private async handleUnderlyingFailure(
    managed: ManagedUdpSocket,
    underlying: UnderlyingUdpSocket,
    errorMsg: string
  ): Promise<void> {
    if (managed.closed || underlying.failed) {
      return;
    }
    underlying.failed = true;
    this.rebinds++;
    this.lastError = errorMsg;
    console.warn("[tsproxy-udp]", errorMsg);
    managed.txQueue.length = 0;
    if (managed.underlying === underlying) {
      managed.underlying = null;
    }
    this.onDiagnosticChange?.();

    const prevTeardown = managed.teardownAttempt;
    const teardownPromise = (async () => {
      if (prevTeardown) {
        await prevTeardown.catch(() => {});
      }
      await this.teardownUnderlying(underlying);
    })();
    managed.teardownAttempt = teardownPromise;
    try {
      await teardownPromise;
    } finally {
      if (managed.teardownAttempt === teardownPromise) {
        managed.teardownAttempt = null;
      }
    }
    if (managed.closed) {
      return;
    }
    this.scheduleReopen(managed);
  }

  private scheduleReopen(managed: ManagedUdpSocket): void {
    if (
      managed.closed ||
      managed.underlying !== null ||
      managed.recoveryTimer !== null ||
      managed.reopenAttempt !== null
    ) {
      return;
    }
    const idx = Math.min(managed.consecutiveFailures, this.reopenBackoffMs.length - 1);
    const delayMs = this.reopenBackoffMs[idx] ?? 250;
    managed.consecutiveFailures++;
    managed.recoveryTimer = setTimeout(() => {
      managed.recoveryTimer = null;
      void this.attemptReopen(managed);
    }, delayMs);
  }

  private async attemptReopen(managed: ManagedUdpSocket): Promise<void> {
    if (managed.closed || managed.underlying !== null || managed.reopenAttempt !== null) {
      return;
    }

    let shouldRetry = false;
    const attempt = (async () => {
      let sock: UdpSocketLike | null = null;
      let usedFallbackPort = false;
      let info: {
        readable: ReadableStream<UDPMessage>;
        writable: WritableStream<UDPMessage>;
        localPort?: number;
      } | null = null;

      try {
        if (managed.teardownAttempt) {
          await managed.teardownAttempt.catch(() => {});
        }
        if (managed.closed || managed.underlying !== null) {
          return;
        }
        try {
          sock = this.factory(
            this.buildSocketOptions(managed.bindAddr, managed.boundPort, managed.ipv6Only)
          );
          info = await withTimeout(
            sock.opened,
            PROBE_TIMEOUT_MS,
            `UDP reopen ${managed.network}:${managed.boundPort}`
          );
        } catch (err) {
          if (sock) {
            await withTimeout(sock.close(), CLOSE_TIMEOUT_MS, "UDP reopen close").catch(() => {});
            sock = null;
          }
          if (managed.closed) {
            return;
          }
          if (managed.boundPort > 0) {
            try {
              usedFallbackPort = true;
              sock = this.factory(
                this.buildSocketOptions(managed.bindAddr, 0, managed.ipv6Only)
              );
              info = await withTimeout(
                sock.opened,
                PROBE_TIMEOUT_MS,
                `UDP reopen ${managed.network}:0`
              );
            } catch (fallbackErr) {
              if (sock) {
                await withTimeout(sock.close(), CLOSE_TIMEOUT_MS, "UDP reopen close").catch(
                  () => {}
                );
                sock = null;
              }
              const msg =
                fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
              this.lastError = `UDP reopen ${managed.network} failed: ${msg}`;
              console.warn("[tsproxy-udp]", this.lastError);
              this.onDiagnosticChange?.();
              shouldRetry = true;
              return;
            }
          } else {
            const msg = err instanceof Error ? err.message : String(err);
            this.lastError = `UDP reopen ${managed.network} failed: ${msg}`;
            console.warn("[tsproxy-udp]", this.lastError);
            this.onDiagnosticChange?.();
            shouldRetry = true;
            return;
          }
        }

        if (!sock || !info) {
          shouldRetry = true;
          return;
        }
        if (managed.closed || managed.underlying !== null) {
          await withTimeout(sock.close(), CLOSE_TIMEOUT_MS, "UDP stale reopen close").catch(
            () => {}
          );
          return;
        }

        if (typeof info.localPort === "number" && info.localPort > 0) {
          managed.boundPort = info.localPort;
        }
        this.attachUnderlying(managed, sock, info);
        this.onDiagnosticChange?.();
        // Do not reset consecutiveFailures here: only healthy TX/RX clears backoff so
        // persistent stream-abort failures (e.g. IPv6 ERR_ACCESS_DENIED) remain backed off.
        if (usedFallbackPort) {
          this.onRebindNeeded?.(managed.network);
        }
      } catch (err) {
        if (sock) {
          await withTimeout(sock.close(), CLOSE_TIMEOUT_MS, "UDP reopen error close").catch(
            () => {}
          );
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = `UDP reopen ${managed.network} failed: ${msg}`;
        console.warn("[tsproxy-udp]", this.lastError);
        this.onDiagnosticChange?.();
        shouldRetry = true;
      }
    })();

    managed.reopenAttempt = attempt;
    try {
      await attempt;
    } finally {
      if (managed.reopenAttempt === attempt) {
        managed.reopenAttempt = null;
      }
    }

    if (shouldRetry && !managed.closed && managed.underlying === null) {
      this.scheduleReopen(managed);
    }
  }

  private async teardownUnderlying(underlying: UnderlyingUdpSocket): Promise<void> {
    if (underlying.tornDown) {
      return;
    }
    underlying.tornDown = true;
    underlying.failed = true;

    try {
      await withTimeout(underlying.reader.cancel(), CLOSE_TIMEOUT_MS, "UDP reader cancel");
    } catch {
      // Ignore cancel errors during teardown
    }
    try {
      underlying.reader.releaseLock();
    } catch {
      // Ignore
    }
    try {
      await withTimeout(underlying.writer.abort(), CLOSE_TIMEOUT_MS, "UDP writer abort");
    } catch {
      // Ignore
    }
    try {
      underlying.writer.releaseLock();
    } catch {
      // Ignore
    }
    try {
      await withTimeout(underlying.rxDone, CLOSE_TIMEOUT_MS, "UDP rxDone teardown");
    } catch {
      // Ignore
    }
    try {
      await withTimeout(underlying.socket.close(), CLOSE_TIMEOUT_MS, "UDP socket close");
    } catch {
      // Ignore
    }
  }

  private async teardownLogical(managed: ManagedUdpSocket): Promise<void> {
    if (managed.closed) {
      return;
    }
    managed.closed = true;
    if (managed.recoveryTimer !== null) {
      clearTimeout(managed.recoveryTimer);
      managed.recoveryTimer = null;
    }
    managed.txQueue.length = 0;
    const underlying = managed.underlying;
    managed.underlying = null;
    this.sockets.delete(managed.id);
    this.onDiagnosticChange?.();

    const p = (async () => {
      if (underlying) {
        await this.teardownUnderlying(underlying);
      }
      if (managed.reopenAttempt) {
        await managed.reopenAttempt.catch(() => {});
      }
      try {
        managed.onClose();
      } catch {
        // Ignore
      }
    })();

    this.pendingCloseTeardowns.add(p);
    try {
      await p;
    } finally {
      this.pendingCloseTeardowns.delete(p);
    }
  }
}
