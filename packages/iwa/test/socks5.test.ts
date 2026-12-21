import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DirectTcpDialer,
  SOCKS_ATYP_DOMAIN,
  SOCKS_ATYP_IPV4,
  SOCKS_ATYP_IPV6,
  SOCKS_AUTH_NONE,
  SOCKS_REP_ATYP_NOT_SUPPORTED,
  SOCKS_REP_CMD_NOT_SUPPORTED,
  SOCKS_REP_HOST_UNREACHABLE,
  SOCKS_REP_NOT_ALLOWED,
  SOCKS_REP_SUCCEEDED,
  Socks5Server,
  SocksDialError,
  buildSocks5ConnectReply,
  buildSocks5GreetingReply,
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
});
