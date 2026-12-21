import { describe, expect, it, vi } from "vitest";
import { DirectSocketsUdpBridge, UdpSocketLike, isUsableLocalIp } from "../src/net/udp-bridge.js";

function createMockSocket(options: {
  localAddress?: string;
  localPort?: number;
  writeGate?: Promise<void>;
  failOpen?: Error;
}) {
  let rxController!: ReadableStreamDefaultController<UDPMessage>;
  let closed = false;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((r) => {
    resolveClosed = r;
  });

  const events: string[] = [];
  const written: UDPMessage[] = [];

  const readable = new ReadableStream<UDPMessage>({
    start(ctrl) {
      rxController = ctrl;
    },
    cancel() {
      events.push("reader.cancel");
    },
  });

  const writable = new WritableStream<UDPMessage>({
    async write(chunk) {
      if (options.writeGate) {
        await options.writeGate;
      }
      written.push(chunk);
    },
    abort() {
      events.push("writer.abort");
    },
  });

  const socket: UdpSocketLike = {
    opened: options.failOpen
      ? Promise.reject(options.failOpen)
      : Promise.resolve({
          readable,
          writable,
          localAddress: options.localAddress ?? "0.0.0.0",
          localPort: options.localPort ?? 45123,
        }),
    closed: closedPromise,
    async close() {
      if (closed) return;
      closed = true;
      events.push("socket.close");
      try {
        rxController.close();
      } catch {
        // Already closed/cancelled
      }
      resolveClosed();
    },
  };

  return {
    socket,
    events,
    written,
    pushIncoming(msg: UDPMessage) {
      rxController.enqueue(msg);
    },
    isClosed: () => closed,
  };
}

describe("DirectSocketsUdpBridge", () => {
  it("filters unusable local IPs accurately", () => {
    expect(isUsableLocalIp("198.51.100.20")).toBe(true);
    expect(isUsableLocalIp("192.168.1.42")).toBe(true);
    expect(isUsableLocalIp("2001:db8::5")).toBe(true);
    expect(isUsableLocalIp("::ffff:192.168.1.9")).toBe(true);
    expect(isUsableLocalIp("0.0.0.0")).toBe(false);
    expect(isUsableLocalIp("::")).toBe(false);
    expect(isUsableLocalIp("127.0.0.1")).toBe(false);
    expect(isUsableLocalIp("::1")).toBe(false);
    expect(isUsableLocalIp("169.254.1.2")).toBe(false);
    expect(isUsableLocalIp("fe80::1")).toBe(false);
    expect(isUsableLocalIp(undefined)).toBe(false);
  });

  it("opens bound socket, forwards RX packets, strips ::ffff: prefix, and closes cleanly", async () => {
    const mock = createMockSocket({ localAddress: "0.0.0.0", localPort: 41234 });
    let capturedOpts: UDPSocketOptions | undefined;
    const bridge = new DirectSocketsUdpBridge({
      factory: (opts) => {
        capturedOpts = opts;
        return mock.socket;
      },
    });

    const received: { data: number[]; addr: string; port: number }[] = [];
    const onClose = vi.fn();

    const opened = await bridge.openSocket(
      "udp4",
      "",
      0,
      (data, addr, port) => received.push({ data: Array.from(data), addr, port }),
      onClose
    );

    expect(opened).toEqual({ id: 1, localAddress: "0.0.0.0", localPort: 41234 });
    expect(capturedOpts?.localAddress).toBe("0.0.0.0");
    expect(capturedOpts?.localPort).toBeUndefined();
    expect(capturedOpts?.ipv6Only).toBeUndefined();

    mock.pushIncoming({
      data: new Uint8Array([1, 2, 3]),
      remoteAddress: "::ffff:198.51.100.10",
      remotePort: 3478,
    });

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({ data: [1, 2, 3], addr: "198.51.100.10", port: 3478 });

    bridge.closeSocket(opened.id);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    expect(mock.events).toEqual(["reader.cancel", "writer.abort", "socket.close"]);
    expect(bridge.getDiagnostics().activeSockets).toBe(0);
    expect(bridge.getDiagnostics().rxPackets).toBe(1);
  });

  it("sets ipv6Only for udp6 sockets", async () => {
    const mock = createMockSocket({ localAddress: "::", localPort: 49999 });
    let capturedOpts: UDPSocketOptions | undefined;
    const bridge = new DirectSocketsUdpBridge({
      factory: (opts) => {
        capturedOpts = opts;
        return mock.socket;
      },
    });

    const opened = await bridge.openSocket("udp6", "", 0, () => {}, () => {});
    expect(capturedOpts?.localAddress).toBe("::");
    expect(capturedOpts?.ipv6Only).toBe(true);
    expect(opened.localPort).toBe(49999);
    bridge.closeSocket(opened.id);
    await vi.waitFor(() => expect(mock.isClosed()).toBe(true));
  });

  it("omits ipv6Only for specific IPv6 addresses such as ::1", async () => {
    const mock = createMockSocket({ localAddress: "::1", localPort: 50001 });
    let capturedOpts: UDPSocketOptions | undefined;
    const bridge = new DirectSocketsUdpBridge({
      factory: (opts) => {
        capturedOpts = opts;
        return mock.socket;
      },
    });

    const opened = await bridge.openSocket("udp6", "::1", 0, () => {}, () => {});
    expect(capturedOpts?.localAddress).toBe("::1");
    expect(capturedOpts?.ipv6Only).toBeUndefined();
    expect(opened.localPort).toBe(50001);
    bridge.closeSocket(opened.id);
    await vi.waitFor(() => expect(mock.isClosed()).toBe(true));
  });

  it("copies outgoing buffers and drops newest packets when TX queue is full", async () => {
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((r) => {
      releaseWrite = r;
    });
    const mock = createMockSocket({ writeGate });
    const bridge = new DirectSocketsUdpBridge({
      factory: () => mock.socket,
      maxTxQueue: 2,
    });

    const opened = await bridge.openSocket("udp4", "0.0.0.0", 0, () => {}, () => {});

    const sharedBuf = new Uint8Array([10]);
    bridge.send(opened.id, sharedBuf, "198.51.100.10", 51820);
    sharedBuf[0] = 20;
    bridge.send(opened.id, sharedBuf, "198.51.100.10", 51820);
    sharedBuf[0] = 30;
    bridge.send(opened.id, sharedBuf, "198.51.100.10", 51820);

    // The first packet is immediately shifted into drainTx and waiting on writeGate,
    // so queue holds [20, 30] (full); next packet must be dropped.
    sharedBuf[0] = 40;
    bridge.send(opened.id, sharedBuf, "198.51.100.10", 51820);

    releaseWrite();
    await vi.waitFor(() => expect(mock.written).toHaveLength(3));

    expect(mock.written.map((m) => Array.from(m.data as Uint8Array))).toEqual([[10], [20], [30]]);
    expect(bridge.getDiagnostics().txPackets).toBe(3);
    expect(bridge.getDiagnostics().txDropped).toBe(1);

    bridge.closeSocket(opened.id);
    await vi.waitFor(() => expect(mock.isClosed()).toBe(true));
  });

  it("deduplicates probed local IPs and ignores failing probes", async () => {
    const map: Record<string, UdpSocketLike> = {
      "control.e2e.test": createMockSocket({ localAddress: "198.51.100.20" }).socket,
      "1.1.1.1": createMockSocket({ localAddress: "198.51.100.20" }).socket,
      "2606:4700:4700::1111": createMockSocket({ failOpen: new Error("ENETUNREACH") }).socket,
    };
    const bridge = new DirectSocketsUdpBridge({
      factory: (opts) => map[opts.remoteAddress ?? ""] ?? createMockSocket({ failOpen: new Error("bad") }).socket,
    });

    const ips = await bridge.probeLocalIps(["control.e2e.test"]);
    expect(ips).toEqual(["198.51.100.20"]);
  });

  it("reports unavailable when availability probe fails", async () => {
    const bridge = new DirectSocketsUdpBridge({
      factory: () => createMockSocket({ failOpen: new Error("blocked") }).socket,
    });
    const ok = await bridge.probeAvailability();
    expect(ok).toBe(false);
    expect(bridge.getDiagnostics().lastError).toBe("blocked");
  });

  it("increments txErrors and continues draining on transient write rejection when writer.ready stays healthy", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const sent: number[] = [];
      let callCount = 0;
      let rxCtrl!: ReadableStreamDefaultController<UDPMessage>;
      const readable = new ReadableStream<UDPMessage>({
        start(ctrl) {
          rxCtrl = ctrl;
        },
        cancel() {},
      });
      const writable = {
        getWriter() {
          return {
            ready: Promise.resolve(),
            async write(chunk: UDPMessage) {
              callCount++;
              if (callCount === 1) {
                throw new Error("transient send failure");
              }
              sent.push((chunk.data as Uint8Array)[0]!);
            },
            async abort() {},
            releaseLock() {},
          };
        },
      } as unknown as WritableStream<UDPMessage>;
      let resolveClosed!: () => void;
      const socket: UdpSocketLike = {
        opened: Promise.resolve({ readable, writable, localAddress: "0.0.0.0", localPort: 45124 }),
        closed: new Promise<void>((r) => {
          resolveClosed = r;
        }),
        async close() {
          try {
            rxCtrl.close();
          } catch {
            // Ignore
          }
          resolveClosed();
        },
      };

      const onClose = vi.fn();
      const bridge = new DirectSocketsUdpBridge({ factory: () => socket });
      const opened = await bridge.openSocket("udp4", "0.0.0.0", 0, () => {}, onClose);

      bridge.send(opened.id, new Uint8Array([1]), "198.51.100.10", 51820);
      bridge.send(opened.id, new Uint8Array([2]), "198.51.100.10", 51820);

      await vi.waitFor(() => expect(sent).toEqual([2]));
      expect(onClose).not.toHaveBeenCalled();
      expect(bridge.getDiagnostics()).toMatchObject({
        activeSockets: 1,
        txPackets: 1,
        txErrors: 1,
        rebinds: 0,
      });
      expect(bridge.getDiagnostics().lastError).toContain("transient send failure");
      bridge.closeSocket(opened.id);
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("tears down socket and triggers onClose when WritableStream errors fatally", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let rxCtrl!: ReadableStreamDefaultController<UDPMessage>;
      const readable = new ReadableStream<UDPMessage>({
        start(ctrl) {
          rxCtrl = ctrl;
        },
        cancel() {},
      });
      const writable = new WritableStream<UDPMessage>({
        async write() {
          throw new Error("NetworkError: socket dead");
        },
        abort() {},
      });
      let resolveClosed!: () => void;
      const socket: UdpSocketLike = {
        opened: Promise.resolve({ readable, writable, localAddress: "0.0.0.0", localPort: 45125 }),
        closed: new Promise<void>((r) => {
          resolveClosed = r;
        }),
        async close() {
          try {
            rxCtrl.close();
          } catch {
            // Ignore
          }
          resolveClosed();
        },
      };

      const onClose = vi.fn();
      const onDiag = vi.fn();
      const bridge = new DirectSocketsUdpBridge({
        factory: () => socket,
        onDiagnosticChange: onDiag,
      });
      const opened = await bridge.openSocket("udp4", "0.0.0.0", 0, () => {}, onClose);

      bridge.send(opened.id, new Uint8Array([99]), "198.51.100.10", 51820);
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(bridge.getDiagnostics()).toMatchObject({
        activeSockets: 0,
        txErrors: 1,
        rebinds: 1,
      });
      expect(bridge.getDiagnostics().lastError).toContain("socket dead");
      expect(onDiag).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("tears down socket and increments rebinds on unexpected socket.closed rejection", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let rxCtrl!: ReadableStreamDefaultController<UDPMessage>;
      const readable = new ReadableStream<UDPMessage>({
        start(ctrl) {
          rxCtrl = ctrl;
        },
        cancel() {},
      });
      const writable = new WritableStream<UDPMessage>({
        async write() {},
        abort() {},
      });
      let rejectClosed!: (err: Error) => void;
      const socket: UdpSocketLike = {
        opened: Promise.resolve({ readable, writable, localAddress: "0.0.0.0", localPort: 45126 }),
        closed: new Promise<void>((_resolve, reject) => {
          rejectClosed = reject;
        }),
        async close() {
          try {
            rxCtrl.close();
          } catch {
            // Ignore
          }
        },
      };

      const onClose = vi.fn();
      const bridge = new DirectSocketsUdpBridge({ factory: () => socket });
      await bridge.openSocket("udp4", "0.0.0.0", 0, () => {}, onClose);

      rejectClosed(new Error("network lost"));
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(bridge.getDiagnostics()).toMatchObject({
        activeSockets: 0,
        rebinds: 1,
      });
      expect(bridge.getDiagnostics().lastError).toContain("network lost");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("bounds sock.close() in probeLocalIps when opened times out and close() never resolves", async () => {
    vi.useFakeTimers();
    const closeSpy = vi.fn(() => new Promise<void>(() => {}));
    const factory = () =>
      ({
        opened: new Promise(() => {}),
        closed: new Promise<void>(() => {}),
        close: closeSpy,
      }) as UdpSocketLike;
    try {
      const bridge = new DirectSocketsUdpBridge({ factory });
      const probePromise = bridge.probeLocalIps();
      await vi.advanceTimersByTimeAsync(2100);
      const ips = await probePromise;
      expect(ips).toEqual([]);
      expect(closeSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
