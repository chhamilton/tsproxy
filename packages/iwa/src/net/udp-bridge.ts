import { UdpBridgeDiagnostics as SharedUdpBridgeDiagnostics } from "@tsproxy/shared";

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

interface ManagedUdpSocket {
  id: number;
  socket: UdpSocketLike;
  reader: ReadableStreamDefaultReader<UDPMessage>;
  writer: WritableStreamDefaultWriter<UDPMessage>;
  txQueue: QueuedDatagram[];
  draining: boolean;
  closed: boolean;
  rxDone: Promise<void>;
  onClose: () => void;
}

const DEFAULT_UDP_BUFFER_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TX_QUEUE = 256;
const PROBE_TIMEOUT_MS = 1500;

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

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Bridges Go/WASM nettype.PacketListener operations to Chromium IWA Direct Sockets UDPSocket.
 * Writes are queued with a bounded drop-newest ring so Go never deadlocks on JS promises.
 */
export class DirectSocketsUdpBridge implements WasmUdpBridge {
  private nextId = 1;
  private readonly sockets = new Map<number, ManagedUdpSocket>();
  private readonly factory: UdpSocketFactory;
  private readonly maxTxQueue: number;
  private readonly onDiagnosticChange?: () => void;

  private txPackets = 0;
  private rxPackets = 0;
  private txDropped = 0;
  private rxDropped = 0;
  private txErrors = 0;
  private rebinds = 0;
  private lastError: string | null = null;

  constructor(options?: {
    factory?: UdpSocketFactory;
    maxTxQueue?: number;
    onDiagnosticChange?: () => void;
  }) {
    this.factory = options?.factory ?? defaultSocketFactory;
    this.maxTxQueue = options?.maxTxQueue ?? DEFAULT_MAX_TX_QUEUE;
    this.onDiagnosticChange = options?.onDiagnosticChange;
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
    if (typeof navigator !== "undefined" && typeof navigator.permissions?.query === "function") {
      try {
        const perm = await navigator.permissions.query({
          name: "local-network" as PermissionName,
        });
        if (perm.state === "denied") {
          this.lastError = "local-network permission denied";
          return false;
        }
      } catch {
        // Older Chromium builds may not expose local-network in Permissions API.
      }
    }
    let sock: UdpSocketLike | null = null;
    try {
      sock = this.factory({ localAddress: "0.0.0.0" });
      await withTimeout(sock.opened, PROBE_TIMEOUT_MS, "UDPSocket availability probe");
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    } finally {
      if (sock) {
        await sock.close().catch(() => {});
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
            await sock.close().catch(() => {});
          }
        }
      })
    );

    return results;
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
    const isV6 = network === "udp6";
    const bindAddr = localAddress.trim() || (isV6 ? "::" : "0.0.0.0");
    const opts: UDPSocketOptions = {
      localAddress: bindAddr,
      sendBufferSize: DEFAULT_UDP_BUFFER_BYTES,
      receiveBufferSize: DEFAULT_UDP_BUFFER_BYTES,
    };
    if (localPort > 0) {
      opts.localPort = localPort;
    }
    if (
      isV6 &&
      (bindAddr === "::" || bindAddr === "[::]" || bindAddr === "0:0:0:0:0:0:0:0")
    ) {
      opts.ipv6Only = true;
    }

    const socket = this.factory(opts);
    const info = await socket.opened;
    const reader = info.readable.getReader();
    const writer = info.writable.getWriter();

    const id = this.nextId++;
    const managed: ManagedUdpSocket = {
      id,
      socket,
      reader,
      writer,
      txQueue: [],
      draining: false,
      closed: false,
      rxDone: Promise.resolve(),
      onClose,
    };
    this.sockets.set(id, managed);

    void socket.closed.then(
      () => {
        if (!managed.closed) {
          this.rebinds++;
          this.lastError = `UDP socket ${managed.id} closed unexpectedly`;
          console.warn("[tsproxy-udp]", this.lastError);
          this.onDiagnosticChange?.();
          void this.teardown(managed);
        }
      },
      (err) => {
        if (!managed.closed) {
          this.rebinds++;
          const msg = err instanceof Error ? err.message : String(err);
          this.lastError = `UDP socket ${managed.id} closed: ${msg}`;
          console.warn("[tsproxy-udp]", this.lastError);
          this.onDiagnosticChange?.();
          void this.teardown(managed);
        }
      }
    );

    managed.rxDone = this.runRxLoop(managed, onPacket);
    this.onDiagnosticChange?.();

    return {
      id,
      localAddress: normalizeRemoteAddress(info.localAddress || bindAddr),
      localPort: info.localPort ?? localPort,
    };
  }

  send(id: number, data: Uint8Array, remoteAddress: string, remotePort: number): void {
    const managed = this.sockets.get(id);
    if (!managed || managed.closed) {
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
    if (!managed.draining) {
      void this.drainTx(managed);
    }
  }

  closeSocket(id: number): void {
    const managed = this.sockets.get(id);
    if (!managed || managed.closed) {
      return;
    }
    void this.teardown(managed);
  }

  closeAll(): void {
    for (const id of Array.from(this.sockets.keys())) {
      this.closeSocket(id);
    }
  }

  getDiagnostics(): UdpBridgeDiagnostics {
    return {
      available: this.isAvailable(),
      activeSockets: this.sockets.size,
      txPackets: this.txPackets,
      rxPackets: this.rxPackets,
      txDropped: this.txDropped,
      rxDropped: this.rxDropped,
      txErrors: this.txErrors,
      rebinds: this.rebinds,
      lastError: this.lastError,
    };
  }

  recordRxDrop(): void {
    this.rxDropped++;
  }

  private async runRxLoop(
    managed: ManagedUdpSocket,
    onPacket: (data: Uint8Array, remoteAddress: string, remotePort: number) => void
  ): Promise<void> {
    try {
      while (!managed.closed) {
        const { value, done } = await managed.reader.read();
        if (done) break;
        if (!value || !value.data || !value.remoteAddress || !value.remotePort) {
          continue;
        }
        const bytes = bufferSourceToUint8Array(value.data);
        const addr = normalizeRemoteAddress(value.remoteAddress);
        this.rxPackets++;
        onPacket(bytes, addr, value.remotePort);
      }
    } catch (err) {
      if (!managed.closed) {
        this.rebinds++;
        this.lastError = err instanceof Error ? err.message : String(err);
        console.warn("[tsproxy-udp] RX error:", this.lastError);
        this.onDiagnosticChange?.();
      }
    } finally {
      if (!managed.closed) {
        void this.teardown(managed);
      }
    }
  }

  private async drainTx(managed: ManagedUdpSocket): Promise<void> {
    managed.draining = true;
    try {
      while (!managed.closed && managed.txQueue.length > 0) {
        const item = managed.txQueue.shift()!;
        try {
          await managed.writer.write({
            data: item.data,
            remoteAddress: item.remoteAddress,
            remotePort: item.remotePort,
          });
          this.txPackets++;
        } catch (err) {
          if (managed.closed) {
            return;
          }
          this.txErrors++;
          const msg = err instanceof Error ? err.message : String(err);
          this.lastError = `TX ${item.remoteAddress}:${item.remotePort}: ${msg}`;
          console.warn("[tsproxy-udp]", this.lastError);
          this.onDiagnosticChange?.();

          const streamDead = await managed.writer.ready.then(
            () => false,
            () => true
          );
          if (streamDead && !managed.closed) {
            this.rebinds++;
            console.warn("[tsproxy-udp] WritableStream errored; tearing down socket", managed.id);
            this.onDiagnosticChange?.();
            void this.teardown(managed);
            return;
          }
        }
      }
    } finally {
      managed.draining = false;
    }
  }

  private async teardown(managed: ManagedUdpSocket): Promise<void> {
    if (managed.closed) {
      return;
    }
    managed.closed = true;
    managed.txQueue.length = 0;
    this.sockets.delete(managed.id);
    this.onDiagnosticChange?.();

    try {
      await managed.reader.cancel();
    } catch {
      // Ignore cancel errors during teardown
    }
    try {
      managed.reader.releaseLock();
    } catch {
      // Ignore
    }
    try {
      await managed.writer.abort();
    } catch {
      // Ignore
    }
    try {
      managed.writer.releaseLock();
    } catch {
      // Ignore
    }
    try {
      await managed.rxDone;
    } catch {
      // Ignore
    }
    try {
      await managed.socket.close();
    } catch {
      // Ignore
    }
    try {
      managed.onClose();
    } catch {
      // Ignore
    }
  }
}
