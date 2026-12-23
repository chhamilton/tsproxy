import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BidirectionalStream,
  DirectTcpDialer,
  SOCKS_ATYP_DOMAIN,
  SOCKS_ATYP_IPV4,
  SOCKS_ATYP_IPV6,
  SOCKS_AUTH_NO_ACCEPTABLE,
  SOCKS_AUTH_NONE,
  SOCKS_REP_ATYP_NOT_SUPPORTED,
  SOCKS_REP_CMD_NOT_SUPPORTED,
  SOCKS_REP_CONNECTION_REFUSED,
  SOCKS_REP_GENERAL_FAILURE,
  SOCKS_REP_HOST_UNREACHABLE,
  SOCKS_REP_NOT_ALLOWED,
  SOCKS_REP_SUCCEEDED,
  Socks5Server,
  SocksDialError,
  buildSocks5ConnectReply,
  buildSocks5GreetingReply,
  classifySocksDialError,
  parseSocks5ConnectRequest,
  parseSocks5Greeting,
} from "../src/net/socks5.js";

describe("SOCKS5 RFC 1928 codec", () => {
  it("parses greeting with pipelined bytes preserved", () => {
    expect(parseSocks5Greeting(new Uint8Array([0x05]))).toEqual({ status: "need_more" });
    expect(parseSocks5Greeting(new Uint8Array([0x04, 0x01, 0x00])).status).toBe("error");

    // Pipelined greeting + extra trailing bytes
    const buf = new Uint8Array([0x05, 0x02, 0x00, 0x02, 0x05, 0x01]);
    const res = parseSocks5Greeting(buf);
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.bytesConsumed).toBe(4);
      expect([...res.methods]).toEqual([0x00, 0x02]);
    }

    expect([...buildSocks5GreetingReply(SOCKS_AUTH_NONE)]).toEqual([0x05, 0x00]);
  });

  it("parses IPv4, domain, and IPv6 CONNECT requests", () => {
    const v4 = new Uint8Array([0x05, 0x01, 0x00, SOCKS_ATYP_IPV4, 100, 64, 0, 11, 0x01, 0xbb]);
    expect(parseSocks5ConnectRequest(v4)).toEqual({
      status: "ok",
      host: "100.64.0.11",
      port: 443,
      atyp: SOCKS_ATYP_IPV4,
      bytesConsumed: 10,
    });

    const hostBytes = new TextEncoder().encode("nas.tail111.ts.net");
    const dom = new Uint8Array(5 + hostBytes.length + 2 + 3); // +3 pipelined payload bytes
    dom.set([0x05, 0x01, 0x00, SOCKS_ATYP_DOMAIN, hostBytes.length], 0);
    dom.set(hostBytes, 5);
    dom[5 + hostBytes.length] = 0x00;
    dom[5 + hostBytes.length + 1] = 0x50;
    dom.set([0xaa, 0xbb, 0xcc], 5 + hostBytes.length + 2);
    expect(parseSocks5ConnectRequest(dom)).toEqual({
      status: "ok",
      host: "nas.tail111.ts.net",
      port: 80,
      atyp: SOCKS_ATYP_DOMAIN,
      bytesConsumed: 5 + hostBytes.length + 2,
    });

    const v6 = new Uint8Array(4 + 16 + 2);
    v6.set([0x05, 0x01, 0x00, SOCKS_ATYP_IPV6], 0);
    v6.set([0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x11], 4);
    v6[20] = 0x1f;
    v6[21] = 0x90;
    expect(parseSocks5ConnectRequest(v6)).toEqual({
      status: "ok",
      host: "fd7a:115c:a1e0:0:0:0:0:11",
      port: 8080,
      atyp: SOCKS_ATYP_IPV6,
      bytesConsumed: 22,
    });
  });

  it("rejects unsupported commands and address types with RFC reply codes", () => {
    const udpAssoc = new Uint8Array([0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
    expect(parseSocks5ConnectRequest(udpAssoc)).toMatchObject({
      status: "error",
      replyCode: SOCKS_REP_CMD_NOT_SUPPORTED,
    });

    const badAtyp = new Uint8Array([0x05, 0x01, 0x00, 0x09, 0, 0, 0, 0, 0, 0]);
    expect(parseSocks5ConnectRequest(badAtyp)).toMatchObject({
      status: "error",
      replyCode: SOCKS_REP_ATYP_NOT_SUPPORTED,
    });

    expect([...buildSocks5ConnectReply(SOCKS_REP_SUCCEEDED)]).toEqual([
      0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0,
    ]);
  });
});

function createMockSocketPair() {
  let c2sController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const serverReadable = new ReadableStream<Uint8Array>({
    start(controller) {
      c2sController = controller;
    },
  });
  const s2c = new TransformStream<Uint8Array, Uint8Array>();
  let closed = false;

  const serverSocket = {
    opened: Promise.resolve({
      readable: serverReadable,
      writable: s2c.writable,
    }),
    closed: Promise.resolve(),
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        c2sController?.close();
      } catch {
        // Ignore if already closed
      }
    },
  } as unknown as TCPSocket;

  const clientWriter = {
    write: async (chunk: Uint8Array) => {
      if (closed) throw new Error("Socket closed");
      c2sController?.enqueue(chunk);
    },
    close: async () => {
      try {
        c2sController?.close();
      } catch {
        // Ignore
      }
    },
  };

  return {
    serverSocket,
    clientWriter,
    clientReader: s2c.readable.getReader(),
  };
}

describe("Socks5Server diagnostics", () => {
  it("records lastError, lastErrorAt, logs warning, invokes onError, and replies HOST_UNREACHABLE on dial failure", async () => {
    const onError = vi.fn();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const server = new Socks5Server(
        {
          dial: async () => {
            throw new Error("boom unreachable");
          },
        },
        undefined,
        onError
      );

      const { serverSocket, clientWriter, clientReader } = createMockSocketPair();
      const handlePromise = server.handleClient(serverSocket);

      await clientWriter.write(new Uint8Array([0x05, 0x01, SOCKS_AUTH_NONE]));
      const greetingReply = await clientReader.read();
      expect([...(greetingReply.value ?? [])]).toEqual([0x05, SOCKS_AUTH_NONE]);

      const hostBytes = new TextEncoder().encode("peer-alpha.tail-e2e.ts.net");
      const req = new Uint8Array(5 + hostBytes.length + 2);
      req.set([0x05, 0x01, 0x00, SOCKS_ATYP_DOMAIN, hostBytes.length], 0);
      req.set(hostBytes, 5);
      req[5 + hostBytes.length] = 0x00;
      req[5 + hostBytes.length + 1] = 0x01;
      await clientWriter.write(req);

      const connectReply = await clientReader.read();
      expect([...(connectReply.value ?? [])]).toEqual([
        0x05,
        SOCKS_REP_HOST_UNREACHABLE,
        0x00,
        0x01,
        0,
        0,
        0,
        0,
        0,
        0,
      ]);
      await handlePromise;

      const stats = server.getStats();
      expect(stats.lastError).toBe("Dial peer-alpha.tail-e2e.ts.net:1 failed: boom unreachable");
      expect(typeof stats.lastErrorAt).toBe("number");
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(stats.lastError);
      expect(warnSpy).toHaveBeenCalledWith("[tsproxy-socks5]", stats.lastError);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("Socks5Server and DirectTcpDialer hardening", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("closes stalled clients that exceed handshakeTimeoutMs", async () => {
    vi.useFakeTimers();
    const server = new Socks5Server(
      { dial: async () => { throw new Error("should not dial"); } },
      undefined,
      undefined,
      { handshakeTimeoutMs: 150 }
    );
    const { serverSocket } = createMockSocketPair();
    const closeSpy = vi.spyOn(serverSocket, "close");

    const p = server.handleClient(serverSocket);
    await vi.advanceTimersByTimeAsync(150);
    await p;
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects connections beyond maxConnections", async () => {
    const onError = vi.fn();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const orig = (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
    let controller: ReadableStreamDefaultController<TCPSocket> | null = null;
    const closed: string[] = [];

    (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = class {
      opened = Promise.resolve({
        localPort: 45678,
        readable: new ReadableStream<TCPSocket>({
          start(c) {
            controller = c;
          },
        }),
      });
      close = async () => {
        controller?.close();
      };
    };

    try {
      const server = new Socks5Server(
        { dial: async () => { throw new Error("unused"); } },
        undefined,
        onError,
        { maxConnections: 1, handshakeTimeoutMs: 5000 }
      );
      await server.start();

      const sock1 = createMockSocketPair().serverSocket;
      const sock2 = {
        opened: Promise.reject(new Error("should never open")),
        closed: Promise.resolve(),
        close: async () => {
          closed.push("sock2");
        },
      } as unknown as TCPSocket;
      // Avoid unhandled rejection on unused sock2.opened
      void sock2.opened.catch(() => {});

      controller!.enqueue(sock1);
      await Promise.resolve();
      await Promise.resolve();
      controller!.enqueue(sock2);
      await Promise.resolve();
      await Promise.resolve();

      expect(closed).toEqual(["sock2"]);
      expect(server.getStats().activeConnections).toBe(1);
      expect(server.getStats().lastError).toContain("max concurrent connections (1)");
      await server.stop();
    } finally {
      if (orig === undefined) {
        delete (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
      } else {
        (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = orig;
      }
      warnSpy.mockRestore();
    }
  });

  it("DirectTcpDialer blocks self-loop targets and times out stalled dials", async () => {
    vi.useFakeTimers();
    const origTcp = (globalThis as { TCPSocket?: unknown }).TCPSocket;
    const closeSpy = vi.fn(async () => {});
    (globalThis as { TCPSocket?: unknown }).TCPSocket = class {
      opened = new Promise(() => {});
      close = closeSpy;
    };
    try {
      const dialer = new DirectTcpDialer({
        dialTimeoutMs: 200,
        getForbiddenSelfPorts: () => [61234, 65022],
      });

      await expect(dialer.dial("127.0.0.1", 65022)).rejects.toMatchObject({
        replyCode: SOCKS_REP_NOT_ALLOWED,
      });
      await expect(dialer.dial("[::1]", 61234)).rejects.toMatchObject({
        replyCode: SOCKS_REP_NOT_ALLOWED,
      });
      await expect(dialer.dial("localhost", 65022)).rejects.toBeInstanceOf(SocksDialError);

      const dialPromise = dialer.dial("198.51.100.30", 80);
      const assertion = expect(dialPromise).rejects.toMatchObject({
        replyCode: SOCKS_REP_HOST_UNREACHABLE,
      });
      await vi.advanceTimersByTimeAsync(200);
      await assertion;
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (origTcp === undefined) {
        delete (globalThis as { TCPSocket?: unknown }).TCPSocket;
      } else {
        (globalThis as { TCPSocket?: unknown }).TCPSocket = origTcp;
      }
    }
  });

  it("relays bidirectional traffic with pipelined bytes after CONNECT and closes both ends on teardown", async () => {
    const c2u = new TransformStream<Uint8Array, Uint8Array>();
    const u2c = new TransformStream<Uint8Array, Uint8Array>();
    const upstreamClose = vi.fn(async () => {});
    const upstream: BidirectionalStream = {
      readable: u2c.readable,
      writable: c2u.writable,
      close: upstreamClose,
    };
    const upstreamReader = c2u.readable.getReader();
    const upstreamWriter = u2c.writable.getWriter();

    const dialSpy = vi.fn(async () => upstream);
    const server = new Socks5Server({ dial: dialSpy });
    const { serverSocket, clientWriter, clientReader } = createMockSocketPair();
    const clientCloseSpy = vi.spyOn(serverSocket, "close");

    const handlePromise = server.handleClient(serverSocket);

    await clientWriter.write(new Uint8Array([0x05, 0x01, SOCKS_AUTH_NONE]));
    const greet = await clientReader.read();
    expect([...(greet.value ?? [])]).toEqual([0x05, SOCKS_AUTH_NONE]);

    // CONNECT 100.64.0.10:8080 with pipelined payload "ping" immediately appended
    const pipelined = new TextEncoder().encode("ping");
    const req = new Uint8Array(10 + pipelined.length);
    req.set([0x05, 0x01, 0x00, SOCKS_ATYP_IPV4, 100, 64, 0, 10, 0x1f, 0x90], 0);
    req.set(pipelined, 10);
    await clientWriter.write(req);

    const rep = await clientReader.read();
    expect([...(rep.value ?? [])]).toEqual([0x05, SOCKS_REP_SUCCEEDED, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
    expect(dialSpy).toHaveBeenCalledWith("100.64.0.10", 8080);

    const upChunk1 = await upstreamReader.read();
    expect(new TextDecoder().decode(upChunk1.value)).toBe("ping");

    // Subsequent bidirectional payloads
    await clientWriter.write(new TextEncoder().encode("hello-up"));
    const upChunk2 = await upstreamReader.read();
    expect(new TextDecoder().decode(upChunk2.value)).toBe("hello-up");

    await upstreamWriter.write(new TextEncoder().encode("hello-down"));
    const downChunk = await clientReader.read();
    expect(new TextDecoder().decode(downChunk.value)).toBe("hello-down");

    await Promise.all([clientWriter.close(), upstreamWriter.close()]);
    await handlePromise;
    expect(upstreamClose).toHaveBeenCalledTimes(1);
    expect(clientCloseSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects greetings without NO_AUTH and unsupported CONNECT command/ATYP without dialing", async () => {
    const dialSpy = vi.fn(async () => {
      throw new Error("must not dial");
    });
    const server = new Socks5Server({ dial: dialSpy });

    // 1. No NO_AUTH method
    const p1 = createMockSocketPair();
    const h1 = server.handleClient(p1.serverSocket);
    await p1.clientWriter.write(new Uint8Array([0x05, 0x01, 0x02]));
    const g1 = await p1.clientReader.read();
    expect([...(g1.value ?? [])]).toEqual([0x05, SOCKS_AUTH_NO_ACCEPTABLE]);
    await h1;

    // 2. Unsupported command (BIND = 0x02)
    const p2 = createMockSocketPair();
    const h2 = server.handleClient(p2.serverSocket);
    await p2.clientWriter.write(new Uint8Array([0x05, 0x01, SOCKS_AUTH_NONE]));
    await p2.clientReader.read();
    await p2.clientWriter.write(new Uint8Array([0x05, 0x02, 0x00, SOCKS_ATYP_IPV4, 1, 2, 3, 4, 0, 80]));
    const r2 = await p2.clientReader.read();
    expect([...(r2.value ?? [])]).toEqual([0x05, SOCKS_REP_CMD_NOT_SUPPORTED, 0, 1, 0, 0, 0, 0, 0, 0]);
    await h2;

    // 3. Unsupported ATYP (0x09)
    const p3 = createMockSocketPair();
    const h3 = server.handleClient(p3.serverSocket);
    await p3.clientWriter.write(new Uint8Array([0x05, 0x01, SOCKS_AUTH_NONE]));
    await p3.clientReader.read();
    await p3.clientWriter.write(new Uint8Array([0x05, 0x01, 0x00, 0x09, 0x00]));
    const r3 = await p3.clientReader.read();
    expect([...(r3.value ?? [])]).toEqual([0x05, SOCKS_REP_ATYP_NOT_SUPPORTED, 0, 1, 0, 0, 0, 0, 0, 0]);
    await h3;

    expect(dialSpy).not.toHaveBeenCalled();
  });

  it("stop() closes active client sockets and resets port to null", async () => {
    const orig = (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
    let controller: ReadableStreamDefaultController<TCPSocket> | null = null;
    const serverCloseSpy = vi.fn(async () => {
      controller?.close();
    });

    (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = class {
      opened = Promise.resolve({
        localPort: 45679,
        readable: new ReadableStream<TCPSocket>({
          start(c) {
            controller = c;
          },
        }),
      });
      close = serverCloseSpy;
    };

    try {
      const server = new Socks5Server({ dial: async () => { throw new Error("unused"); } });
      expect(await server.start()).toBe(45679);

      const sock = createMockSocketPair().serverSocket;
      const clientCloseSpy = vi.spyOn(sock, "close");
      controller!.enqueue(sock);
      await Promise.resolve();
      await Promise.resolve();
      expect(server.getStats().activeConnections).toBe(1);

      await server.stop();
      expect(server.getPort()).toBeNull();
      expect(clientCloseSpy).toHaveBeenCalled();
      expect(serverCloseSpy).toHaveBeenCalledTimes(1);

      // Port 0 rejected across IPv4, Domain, and IPv6
      expect(
        parseSocks5ConnectRequest(new Uint8Array([0x05, 0x01, 0x00, 0x01, 10, 0, 0, 1, 0, 0]))
      ).toMatchObject({ status: "error", replyCode: SOCKS_REP_GENERAL_FAILURE });
      expect(
        parseSocks5ConnectRequest(
          new Uint8Array([0x05, 0x01, 0x00, 0x03, 3, 97, 46, 98, 0, 0])
        )
      ).toMatchObject({ status: "error", replyCode: SOCKS_REP_GENERAL_FAILURE });
      expect(
        parseSocks5ConnectRequest(
          new Uint8Array([0x05, 0x01, 0x00, 0x04, ...new Array(16).fill(0), 0, 0])
        )
      ).toMatchObject({ status: "error", replyCode: SOCKS_REP_GENERAL_FAILURE });

      // Partial start() failure closes server and allows retry
      const failedCloseSpy = vi.fn(async () => {});
      (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = class {
        opened = Promise.resolve({
          localPort: 0,
          readable: new ReadableStream<TCPSocket>(),
        });
        close = failedCloseSpy;
      };
      const badServer = new Socks5Server({ dial: async () => { throw new Error("unused"); } });
      await expect(badServer.start()).rejects.toThrow("localPort");
      expect(failedCloseSpy).toHaveBeenCalledTimes(1);
      expect(badServer.getPort()).toBeNull();
    } finally {
      if (orig === undefined) {
        delete (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
      } else {
        (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = orig;
      }
    }
  });

  it("DirectTcpDialer rejects invalid ports and maps TCPSocket errors to RFC reply codes", async () => {
    const origTcp = (globalThis as { TCPSocket?: unknown }).TCPSocket;
    let nextErr: Error = new Error("connection refused");
    const closeSpy = vi.fn(async () => {});
    (globalThis as { TCPSocket?: unknown }).TCPSocket = class {
      opened = Promise.reject(nextErr);
      close = closeSpy;
      constructor() {
        void this.opened.catch(() => {});
      }
    };

    try {
      const dialer = new DirectTcpDialer({ dialTimeoutMs: 500 });

      for (const badPort of [0, -1, 65536]) {
        await expect(dialer.dial("198.51.100.30", badPort)).rejects.toMatchObject({
          replyCode: SOCKS_REP_GENERAL_FAILURE,
        });
      }

      nextErr = new Error("connection refused");
      await expect(dialer.dial("198.51.100.30", 80)).rejects.toMatchObject({
        replyCode: SOCKS_REP_CONNECTION_REFUSED,
      });

      nextErr = new Error("access policy denied");
      await expect(dialer.dial("198.51.100.30", 80)).rejects.toMatchObject({
        replyCode: SOCKS_REP_NOT_ALLOWED,
      });

      nextErr = new Error("network down");
      await expect(dialer.dial("198.51.100.30", 80)).rejects.toMatchObject({
        replyCode: SOCKS_REP_HOST_UNREACHABLE,
      });

      expect(closeSpy).toHaveBeenCalledTimes(3);
    } finally {
      if (origTcp === undefined) {
        delete (globalThis as { TCPSocket?: unknown }).TCPSocket;
      } else {
        (globalThis as { TCPSocket?: unknown }).TCPSocket = origTcp;
      }
    }
  });

  it("DirectTcpDialer blocks non-canonical loopback pre-connect and DNS-rebound loopback post-connect; Socks5Server unlocks acceptReader on stop()", async () => {
    const origTcp = (globalThis as { TCPSocket?: unknown }).TCPSocket;
    const origServer = (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
    const closeSpy = vi.fn(async () => {});
    (globalThis as { TCPSocket?: unknown }).TCPSocket = class {
      opened = Promise.resolve({
        readable: new ReadableStream<Uint8Array>(),
        writable: new WritableStream<Uint8Array>(),
        remoteAddress: "127.0.0.1",
      });
      close = closeSpy;
    };
    try {
      const dialer = new DirectTcpDialer({
        dialTimeoutMs: 500,
        getForbiddenSelfPorts: () => [61234],
      });
      for (const nonCanon of ["2130706433", "127.1", "0177.0.0.1", "0x7f000001"]) {
        await expect(dialer.dial(nonCanon, 80)).rejects.toMatchObject({
          replyCode: SOCKS_REP_NOT_ALLOWED,
        });
      }
      // DNS rebinding: hostname passes pre-connect, opened.remoteAddress is loopback
      await expect(dialer.dial("rebind.example", 80)).rejects.toMatchObject({
        replyCode: SOCKS_REP_NOT_ALLOWED,
      });
      expect(closeSpy).toHaveBeenCalledTimes(1);

      let acceptStream!: ReadableStream<TCPSocket>;
      let closedWhileLocked = false;
      (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = class {
        opened: Promise<TCPServerSocketOpenInfo>;
        constructor() {
          acceptStream = new ReadableStream<TCPSocket>({ start() {} });
          this.opened = Promise.resolve({ readable: acceptStream, localPort: 42000 });
        }
        async close() {
          closedWhileLocked = acceptStream.locked;
        }
      };
      const server = new Socks5Server({ dial: async () => { throw new Error("unused"); } });
      await server.start();
      expect(acceptStream.locked).toBe(true);
      await server.stop();
      expect(closedWhileLocked).toBe(false);
    } finally {
      if (origTcp === undefined) {
        delete (globalThis as { TCPSocket?: unknown }).TCPSocket;
      } else {
        (globalThis as { TCPSocket?: unknown }).TCPSocket = origTcp;
      }
      if (origServer === undefined) {
        delete (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
      } else {
        (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = origServer;
      }
    }
  });

  it("classifySocksDialError maps Error messages and strings to RFC 1928 reply codes", () => {
    expect(classifySocksDialError(new Error("Connection Refused by peer"))).toBe(
      SOCKS_REP_CONNECTION_REFUSED
    );
    expect(classifySocksDialError(new Error("not allowed: backend stopped"))).toBe(
      SOCKS_REP_NOT_ALLOWED
    );
    expect(classifySocksDialError(new Error("Access denied"))).toBe(SOCKS_REP_NOT_ALLOWED);
    expect(classifySocksDialError(new Error("Blocked by policy"))).toBe(SOCKS_REP_NOT_ALLOWED);
    expect(classifySocksDialError(new Error("loopback target"))).toBe(SOCKS_REP_NOT_ALLOWED);
    expect(classifySocksDialError(new Error("dial tcp timeout"))).toBe(SOCKS_REP_HOST_UNREACHABLE);
    expect(classifySocksDialError("raw refused string")).toBe(SOCKS_REP_CONNECTION_REFUSED);
    expect(classifySocksDialError("generic failure")).toBe(SOCKS_REP_HOST_UNREACHABLE);
  });
});
