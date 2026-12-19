import { describe, expect, it, vi } from "vitest";
import {
  SOCKS_ATYP_DOMAIN,
  SOCKS_ATYP_IPV4,
  SOCKS_ATYP_IPV6,
  SOCKS_AUTH_NONE,
  SOCKS_REP_ATYP_NOT_SUPPORTED,
  SOCKS_REP_CMD_NOT_SUPPORTED,
  SOCKS_REP_HOST_UNREACHABLE,
  SOCKS_REP_SUCCEEDED,
  Socks5Server,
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
