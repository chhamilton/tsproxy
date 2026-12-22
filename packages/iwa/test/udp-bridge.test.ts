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

  it("short-circuits probeAvailability when local-network permission is prompt or denied", async () => {
    const factory = vi.fn(() => createMockSocket({}).socket);

    const promptBridge = new DirectSocketsUdpBridge({
      factory,
      permissions: { query: vi.fn(async () => ({ state: "prompt" })) },
    });
    expect(await promptBridge.probeAvailability()).toBe(false);
    expect(promptBridge.getDiagnostics().localNetworkPermission).toBe("prompt");
    expect(promptBridge.getDiagnostics().lastError).toBe(
      "Local network permission required for direct P2P"
    );

    const deniedBridge = new DirectSocketsUdpBridge({
      factory,
      permissions: { query: vi.fn(async () => ({ state: "denied" })) },
    });
    expect(await deniedBridge.probeAvailability()).toBe(false);
    expect(deniedBridge.getDiagnostics().localNetworkPermission).toBe("denied");
    expect(deniedBridge.getDiagnostics().lastError).toBe("Local network permission denied");
    expect(factory).not.toHaveBeenCalled();
  });

  it("opens and closes probe socket and reports granted when local-network permission is granted", async () => {
    const mock = createMockSocket({});
    const factory = vi.fn(() => mock.socket);
    const bridge = new DirectSocketsUdpBridge({
      factory,
      permissions: { query: vi.fn(async () => ({ state: "granted" })) },
    });

    expect(await bridge.probeAvailability()).toBe(true);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(mock.isClosed()).toBe(true);
    expect(bridge.getDiagnostics().localNetworkPermission).toBe("granted");
    expect(bridge.getDiagnostics().lastError).toBeNull();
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

  it("recovers in-place on the same localPort when WritableStream errors fatally without calling onClose", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let createCount = 0;
      const requestedOpts: UDPSocketOptions[] = [];
      let secondMock!: ReturnType<typeof createMockSocket>;

      const onClose = vi.fn();
      const onDiag = vi.fn();
      const onRebindNeeded = vi.fn();
      const received: number[][] = [];
      const bridge = new DirectSocketsUdpBridge({
        reopenBackoffMs: [10, 20],
        factory: (opts) => {
          createCount++;
          requestedOpts.push({ ...opts });
          if (createCount === 1) {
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
            return {
              opened: Promise.resolve({
                readable,
                writable,
                localAddress: "0.0.0.0",
                localPort: 45125,
              }),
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
          }
          secondMock = createMockSocket({ localAddress: "0.0.0.0", localPort: 45125 });
          return secondMock.socket;
        },
        onDiagnosticChange: onDiag,
        onRebindNeeded,
      });

      const opened = await bridge.openSocket(
        "udp4",
        "0.0.0.0",
        0,
        (data) => received.push(Array.from(data)),
        onClose
      );

      bridge.send(opened.id, new Uint8Array([99]), "198.51.100.10", 51820);

      await vi.waitFor(() => expect(createCount).toBe(2));
      await vi.waitFor(() => expect(bridge.getDiagnostics().activeSockets).toBe(1));
      expect(requestedOpts[1]?.localPort).toBe(45125);
      expect(onClose).not.toHaveBeenCalled();
      expect(onRebindNeeded).not.toHaveBeenCalled();
      expect(bridge.getDiagnostics()).toMatchObject({
        activeSockets: 1,
        txErrors: 1,
        rebinds: 1,
      });
      expect(bridge.getDiagnostics().lastError).toContain("socket dead");
      expect(onDiag).toHaveBeenCalled();

      // Subsequent TX and RX work on the same logical socket id
      bridge.send(opened.id, new Uint8Array([7]), "198.51.100.10", 51820);
      await vi.waitFor(() => expect(secondMock.written).toHaveLength(1));
      expect(Array.from(secondMock.written[0]!.data as Uint8Array)).toEqual([7]);

      secondMock.pushIncoming({
        data: new Uint8Array([8, 9]),
        remoteAddress: "198.51.100.10",
        remotePort: 51820,
      });
      await vi.waitFor(() => expect(received).toEqual([[8, 9]]));

      // Explicit close invokes onClose once
      bridge.closeSocket(opened.id);
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(bridge.getDiagnostics().activeSockets).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("recovers in-place on unexpected socket.closed rejection without calling onClose", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let createCount = 0;
      let rejectClosed!: (err: Error) => void;
      const requestedOpts: UDPSocketOptions[] = [];
      let secondMock!: ReturnType<typeof createMockSocket>;

      const onClose = vi.fn();
      const received: number[][] = [];
      const bridge = new DirectSocketsUdpBridge({
        reopenBackoffMs: [10, 20],
        factory: (opts) => {
          createCount++;
          requestedOpts.push({ ...opts });
          if (createCount === 1) {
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
            return {
              opened: Promise.resolve({
                readable,
                writable,
                localAddress: "0.0.0.0",
                localPort: 45126,
              }),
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
          }
          secondMock = createMockSocket({ localAddress: "0.0.0.0", localPort: 45126 });
          return secondMock.socket;
        },
      });
      const opened = await bridge.openSocket(
        "udp4",
        "0.0.0.0",
        0,
        (data) => received.push(Array.from(data)),
        onClose
      );

      rejectClosed(new Error("network lost"));
      await vi.waitFor(() => expect(createCount).toBe(2));
      await vi.waitFor(() => expect(bridge.getDiagnostics().activeSockets).toBe(1));
      expect(requestedOpts[1]?.localPort).toBe(45126);
      expect(onClose).not.toHaveBeenCalled();
      expect(bridge.getDiagnostics()).toMatchObject({
        activeSockets: 1,
        rebinds: 1,
      });
      expect(bridge.getDiagnostics().lastError).toContain("network lost");

      secondMock.pushIncoming({
        data: new Uint8Array([42]),
        remoteAddress: "198.51.100.10",
        remotePort: 51820,
      });
      await vi.waitFor(() => expect(received).toEqual([[42]]));

      bridge.closeSocket(opened.id);
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("isolates IPv6 ERR_ACCESS_DENIED stream aborts with exponential backoff without disrupting IPv4", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const v6OpenTimes: number[] = [];
      let v4Mock!: ReturnType<typeof createMockSocket>;
      const onClose4 = vi.fn();
      const onClose6 = vi.fn();
      const onRebindNeeded = vi.fn();
      const received4: number[][] = [];

      const bridge = new DirectSocketsUdpBridge({
        reopenBackoffMs: [100, 200, 400],
        onRebindNeeded,
        factory: (opts) => {
          if (opts.localAddress === "0.0.0.0") {
            v4Mock = createMockSocket({ localAddress: "0.0.0.0", localPort: 41000 });
            return v4Mock.socket;
          }
          v6OpenTimes.push(Date.now());
          let rxCtrl!: ReadableStreamDefaultController<UDPMessage>;
          const readable = new ReadableStream<UDPMessage>({
            start(ctrl) {
              rxCtrl = ctrl;
            },
            cancel() {},
          });
          const writable = new WritableStream<UDPMessage>({
            async write() {
              throw new Error("Stream aborted by the remote: net::ERR_ACCESS_DENIED");
            },
            abort() {},
          });
          let resolveClosed!: () => void;
          return {
            opened: Promise.resolve({
              readable,
              writable,
              localAddress: "::",
              localPort: 41001,
            }),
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
        },
      });

      const v4 = await bridge.openSocket(
        "udp4",
        "0.0.0.0",
        0,
        (data) => received4.push(Array.from(data)),
        onClose4
      );
      const v6 = await bridge.openSocket("udp6", "::", 0, () => {}, onClose6);
      expect(v6OpenTimes).toHaveLength(1);

      // First IPv6 write aborts -> schedules reopen at 100ms
      bridge.send(v6.id, new Uint8Array([1]), "2607:f740:f::3eb", 3478);
      await vi.advanceTimersByTimeAsync(99);
      expect(v6OpenTimes).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(v6OpenTimes).toHaveLength(2);

      // Second IPv6 write aborts -> consecutiveFailures was not reset by reopen alone, backs off to 200ms
      bridge.send(v6.id, new Uint8Array([2]), "2607:f740:f::3eb", 3478);
      await vi.advanceTimersByTimeAsync(199);
      expect(v6OpenTimes).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(v6OpenTimes).toHaveLength(3);

      // Third IPv6 write aborts -> backs off to 400ms
      bridge.send(v6.id, new Uint8Array([3]), "2607:f740:f::3eb", 3478);
      await vi.advanceTimersByTimeAsync(100);
      // Drop packets silently while v6 is waiting in backoff (underlying === null)
      bridge.send(v6.id, new Uint8Array([4]), "2607:f740:f::3eb", 3478);
      bridge.send(v6.id, new Uint8Array([5]), "2607:f740:f::3eb", 3478);
      expect(bridge.getDiagnostics().txDropped).toBe(2);
      await vi.advanceTimersByTimeAsync(299);
      expect(v6OpenTimes).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(v6OpenTimes).toHaveLength(4);

      // IPv4 remains completely unaffected
      bridge.send(v4.id, new Uint8Array([10, 11]), "198.51.100.10", 51820);
      await vi.advanceTimersByTimeAsync(0);
      expect(v4Mock.written).toHaveLength(1);
      v4Mock.pushIncoming({
        data: new Uint8Array([12, 13]),
        remoteAddress: "198.51.100.10",
        remotePort: 51820,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(received4).toEqual([[12, 13]]);
      expect(onClose4).not.toHaveBeenCalled();
      expect(onClose6).not.toHaveBeenCalled();
      expect(onRebindNeeded).not.toHaveBeenCalled();

      bridge.closeAll();
      await vi.advanceTimersByTimeAsync(100);
      expect(onClose4).toHaveBeenCalledTimes(1);
      expect(onClose6).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("falls back to ephemeral port on reopen failure and notifies onRebindNeeded without closing", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const requestedPorts: Array<number | undefined> = [];
      let attempt = 0;
      let fallbackMock!: ReturnType<typeof createMockSocket>;
      const onClose = vi.fn();
      const onRebindNeeded = vi.fn();

      const bridge = new DirectSocketsUdpBridge({
        reopenBackoffMs: [50],
        onRebindNeeded,
        factory: (opts) => {
          attempt++;
          requestedPorts.push(opts.localPort);
          if (attempt === 1) {
            let rxCtrl!: ReadableStreamDefaultController<UDPMessage>;
            const readable = new ReadableStream<UDPMessage>({
              start(ctrl) {
                rxCtrl = ctrl;
              },
              cancel() {},
            });
            const writable = new WritableStream<UDPMessage>({
              async write() {
                throw new Error("Stream aborted");
              },
              abort() {},
            });
            return {
              opened: Promise.resolve({
                readable,
                writable,
                localAddress: "0.0.0.0",
                localPort: 45200,
              }),
              closed: new Promise<void>(() => {}),
              async close() {
                try {
                  rxCtrl.close();
                } catch {
                  // Ignore
                }
              },
            };
          }
          if (attempt === 2) {
            return createMockSocket({ failOpen: new Error("EADDRINUSE") }).socket;
          }
          fallbackMock = createMockSocket({ localAddress: "0.0.0.0", localPort: 45299 });
          return fallbackMock.socket;
        },
      });

      const opened = await bridge.openSocket("udp4", "0.0.0.0", 0, () => {}, onClose);
      bridge.send(opened.id, new Uint8Array([1]), "198.51.100.10", 51820);
      await vi.advanceTimersByTimeAsync(60);

      expect(requestedPorts).toEqual([undefined, 45200, undefined]);
      expect(onRebindNeeded).toHaveBeenCalledTimes(1);
      expect(onRebindNeeded).toHaveBeenCalledWith("udp4");
      expect(onClose).not.toHaveBeenCalled();
      expect(bridge.getDiagnostics().activeSockets).toBe(1);

      bridge.send(opened.id, new Uint8Array([2]), "198.51.100.10", 51820);
      await vi.advanceTimersByTimeAsync(0);
      expect(fallbackMock.written).toHaveLength(1);

      bridge.closeSocket(opened.id);
      await vi.advanceTimersByTimeAsync(100);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("serializes openSocket behind in-flight closeSocket teardown", async () => {
    const order: string[] = [];
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((r) => {
      releaseClose = r;
    });

    let call = 0;
    const bridge = new DirectSocketsUdpBridge({
      factory: () => {
        call++;
        if (call === 1) {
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
          let resolveClosed!: () => void;
          return {
            opened: Promise.resolve({
              readable,
              writable,
              localAddress: "0.0.0.0",
              localPort: 46000,
            }),
            closed: new Promise<void>((r) => {
              resolveClosed = r;
            }),
            async close() {
              order.push("close1.start");
              await closeGate;
              order.push("close1.end");
              try {
                rxCtrl.close();
              } catch {
                // Ignore
              }
              resolveClosed();
            },
          };
        }
        order.push("open2.factory");
        return createMockSocket({ localAddress: "0.0.0.0", localPort: 46000 }).socket;
      },
    });

    const first = await bridge.openSocket("udp4", "0.0.0.0", 0, () => {}, () => {});
    bridge.closeSocket(first.id);
    const secondPromise = bridge.openSocket("udp4", "0.0.0.0", 46000, () => {}, () => {});

    await vi.waitFor(() => expect(order).toEqual(["close1.start"]));
    releaseClose();
    await secondPromise;
    expect(order).toEqual(["close1.start", "close1.end", "open2.factory"]);
    bridge.closeAll();
  });

  it("kickRecovery reopens backed-off sockets immediately and closeSocket cleans up late reopens", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let attempt = 0;
      let resolveLateOpen!: (val: {
        readable: ReadableStream<UDPMessage>;
        writable: WritableStream<UDPMessage>;
        localAddress: string;
        localPort: number;
      }) => void;
      const lateClose = vi.fn(async () => {});
      const onClose = vi.fn();

      const bridge = new DirectSocketsUdpBridge({
        reopenBackoffMs: [10_000],
        factory: () => {
          attempt++;
          if (attempt === 1) {
            let rxCtrl!: ReadableStreamDefaultController<UDPMessage>;
            const readable = new ReadableStream<UDPMessage>({
              start(ctrl) {
                rxCtrl = ctrl;
              },
              cancel() {},
            });
            const writable = new WritableStream<UDPMessage>({
              async write() {
                throw new Error("Stream aborted");
              },
              abort() {},
            });
            return {
              opened: Promise.resolve({
                readable,
                writable,
                localAddress: "0.0.0.0",
                localPort: 47000,
              }),
              closed: new Promise<void>(() => {}),
              async close() {
                try {
                  rxCtrl.close();
                } catch {
                  // Ignore
                }
              },
            };
          }
          return {
            opened: new Promise((resolve) => {
              resolveLateOpen = resolve;
            }),
            closed: new Promise<void>(() => {}),
            close: lateClose,
          };
        },
      });

      const opened = await bridge.openSocket("udp4", "0.0.0.0", 0, () => {}, onClose);
      bridge.send(opened.id, new Uint8Array([1]), "198.51.100.10", 51820);
      await vi.advanceTimersByTimeAsync(10);
      expect(attempt).toBe(1);

      // kickRecovery bypasses the 10s backoff immediately
      bridge.kickRecovery();
      await vi.advanceTimersByTimeAsync(0);
      expect(attempt).toBe(2);

      // Close logical socket while reopen is still awaiting socket.opened
      bridge.closeSocket(opened.id);
      resolveLateOpen({
        readable: new ReadableStream<UDPMessage>(),
        writable: new WritableStream<UDPMessage>(),
        localAddress: "0.0.0.0",
        localPort: 47000,
      });
      await vi.advanceTimersByTimeAsync(50);

      expect(lateClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(bridge.getDiagnostics().activeSockets).toBe(0);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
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

  it("awaits in-flight teardownAttempt in kickRecovery before reopening", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const order: string[] = [];
      let releaseClose!: () => void;
      const closeGate = new Promise<void>((r) => {
        releaseClose = r;
      });
      let attempt = 0;

      const bridge = new DirectSocketsUdpBridge({
        reopenBackoffMs: [10_000],
        factory: () => {
          attempt++;
          if (attempt === 1) {
            let rxCtrl!: ReadableStreamDefaultController<UDPMessage>;
            const readable = new ReadableStream<UDPMessage>({
              start(ctrl) {
                rxCtrl = ctrl;
              },
              cancel() {},
            });
            const writable = new WritableStream<UDPMessage>({
              async write() {
                throw new Error("Stream aborted");
              },
              abort() {},
            });
            return {
              opened: Promise.resolve({
                readable,
                writable,
                localAddress: "0.0.0.0",
                localPort: 48001,
              }),
              closed: new Promise<void>(() => {}),
              async close() {
                order.push("close1.start");
                await closeGate;
                order.push("close1.end");
                try {
                  rxCtrl.close();
                } catch {
                  // Ignore
                }
              },
            };
          }
          order.push("open2.factory");
          return createMockSocket({ localAddress: "0.0.0.0", localPort: 48001 }).socket;
        },
      });

      const opened = await bridge.openSocket("udp4", "0.0.0.0", 0, () => {}, () => {});
      bridge.send(opened.id, new Uint8Array([1]), "198.51.100.10", 51820);
      await vi.advanceTimersByTimeAsync(10);
      expect(order).toEqual(["close1.start"]);

      bridge.kickRecovery();
      await vi.advanceTimersByTimeAsync(10);
      expect(order).toEqual(["close1.start"]);

      releaseClose();
      await vi.advanceTimersByTimeAsync(10);
      expect(order).toEqual(["close1.start", "close1.end", "open2.factory"]);
      bridge.closeAll();
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("rejects openSocket if closeAll runs mid-open or if socket.opened times out", async () => {
    vi.useFakeTimers();
    try {
      let resolveOpen!: (val: {
        readable: ReadableStream<UDPMessage>;
        writable: WritableStream<UDPMessage>;
        localAddress: string;
        localPort: number;
      }) => void;
      const closeSpy1 = vi.fn(async () => {});
      const bridge1 = new DirectSocketsUdpBridge({
        factory: () =>
          ({
            opened: new Promise((r) => {
              resolveOpen = r;
            }),
            closed: new Promise<void>(() => {}),
            close: closeSpy1,
          }) as UdpSocketLike,
      });

      const p1 = bridge1.openSocket("udp4", "0.0.0.0", 0, () => {}, () => {});
      const p1Expect = expect(p1).rejects.toThrow("closed");
      bridge1.closeAll();
      resolveOpen({
        readable: new ReadableStream<UDPMessage>(),
        writable: new WritableStream<UDPMessage>(),
        localAddress: "0.0.0.0",
        localPort: 48002,
      });
      await p1Expect;
      expect(closeSpy1).toHaveBeenCalledTimes(1);
      expect(bridge1.getDiagnostics().activeSockets).toBe(0);

      const closeSpy2 = vi.fn(async () => {});
      const bridge2 = new DirectSocketsUdpBridge({
        factory: () =>
          ({
            opened: new Promise(() => {}),
            closed: new Promise<void>(() => {}),
            close: closeSpy2,
          }) as UdpSocketLike,
      });
      const p2 = bridge2.openSocket("udp4", "0.0.0.0", 0, () => {}, () => {});
      const p2Expect = expect(p2).rejects.toThrow(/timed out/i);
      await vi.advanceTimersByTimeAsync(5100);
      await p2Expect;
      expect(closeSpy2).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tracks draining state per underlying socket so a stalled writer never blocks replacement TX", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let attempt = 0;
      let rxCtrl1!: ReadableStreamDefaultController<UDPMessage>;
      let releaseOldWrite!: () => void;
      let secondSocket!: ReturnType<typeof createMockSocket>;

      const bridge = new DirectSocketsUdpBridge({
        reopenBackoffMs: [10_000],
        factory: () => {
          attempt++;
          if (attempt === 1) {
            const readable = new ReadableStream<UDPMessage>({
              start(ctrl) {
                rxCtrl1 = ctrl;
              },
              cancel() {},
            });
            const writable = new WritableStream<UDPMessage>({
              write() {
                return new Promise<void>((resolve) => {
                  releaseOldWrite = resolve;
                });
              },
              abort() {},
            });
            return {
              opened: Promise.resolve({
                readable,
                writable,
                localAddress: "0.0.0.0",
                localPort: 48003,
              }),
              closed: new Promise<void>(() => {}),
              async close() {},
            };
          }
          secondSocket = createMockSocket({ localAddress: "0.0.0.0", localPort: 48003 });
          return secondSocket.socket;
        },
      });

      const opened = await bridge.openSocket("udp4", "0.0.0.0", 0, () => {}, () => {});
      // First packet stalls inside underlying #1 write
      bridge.send(opened.id, new Uint8Array([1]), "198.51.100.10", 51820);
      await vi.advanceTimersByTimeAsync(0);

      // Fail underlying #1 via readable EOF while write promise is still stalled
      rxCtrl1.close();
      await vi.advanceTimersByTimeAsync(1500);
      bridge.kickRecovery();
      await vi.advanceTimersByTimeAsync(50);
      expect(attempt).toBe(2);

      // Replacement underlying #2 must drain TX immediately even though old write never settled
      bridge.send(opened.id, new Uint8Array([2, 3]), "198.51.100.10", 51820);
      await vi.advanceTimersByTimeAsync(0);
      expect(secondSocket.written).toHaveLength(1);
      expect(Array.from(new Uint8Array(secondSocket.written[0]!.data as ArrayBuffer))).toEqual([2, 3]);

      releaseOldWrite();
      await vi.advanceTimersByTimeAsync(0);
      bridge.closeAll();
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
