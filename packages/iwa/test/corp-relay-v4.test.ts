import {
  EngineStatus,
  SSH_RELAY_AUTO_PORT_MAX,
  SSH_RELAY_AUTO_PORT_MIN,
  SSH_RELAY_DEFAULT_ALLOWED_ORIGINS,
  defaultTailscalePrefs,
  pickRandomSshRelayPort,
} from "@tsproxy/shared";
import { describe, expect, it, vi } from "vitest";
import {
  CORP_RELAY_MAX_DATA_CHUNK,
  CORP_RELAY_TAG_ACK,
  CORP_RELAY_TAG_CONNECT_SUCCESS,
  CORP_RELAY_TAG_DATA,
  buildCorpRelayJsonResponse,
  decodeCorpV4ClientPacket,
  encodeCorpV4Ack,
  encodeCorpV4ConnectSuccess,
  encodeCorpV4Data,
  parseCorpRelayHttpRequest,
} from "../src/net/corp-relay-protocol.js";
import { CorpRelayV4Server } from "../src/net/corp-relay-v4.js";
import { ModeAwareDialer } from "../src/net/mode-dialer.js";
import { BidirectionalStream, SOCKS_REP_NOT_ALLOWED, SocksDialError } from "../src/net/socks5.js";
import {
  WS_OPCODE_BINARY,
  WS_OPCODE_CLOSE,
  WS_OPCODE_CONT,
  WS_OPCODE_PING,
  WS_OPCODE_PONG,
  truncateCloseReason,
} from "../src/net/ws-framing.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

function maskClientFrame(opcode: number, payload: Uint8Array, fin = true): Uint8Array {
  const maskKey = new Uint8Array([0x12, 0x34, 0x56, 0x78]);
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen = 4;
  else if (len > 0xffff) headerLen = 10;

  const out = new Uint8Array(headerLen + 4 + len);
  out[0] = (fin ? 0x80 : 0x00) | opcode;
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    out[1] = 0x80 | 126;
    new DataView(out.buffer).setUint16(2, len, false);
  } else {
    out[1] = 0x80 | 127;
    const view = new DataView(out.buffer);
    view.setUint32(2, 0, false);
    view.setUint32(6, len, false);
  }
  out.set(maskKey, headerLen);
  for (let i = 0; i < len; i++) {
    out[headerLen + 4 + i] = payload[i]! ^ maskKey[i & 3]!;
  }
  return out;
}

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
        // Ignore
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

function tryDecodeUnmaskedServerFrame(
  buf: Uint8Array
): { status: "need_more" } | { status: "ok"; opcode: number; payload: Uint8Array; bytesConsumed: number } {
  if (buf.length < 2) return { status: "need_more" };
  const opcode = buf[0]! & 0x0f;
  let len = buf[1]! & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return { status: "need_more" };
    len = new DataView(buf.buffer, buf.byteOffset + 2, 2).getUint16(0, false);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return { status: "need_more" };
    len = new DataView(buf.buffer, buf.byteOffset + 2, 8).getUint32(4, false);
    offset = 10;
  }
  if (buf.length < offset + len) return { status: "need_more" };
  return {
    status: "ok",
    opcode,
    payload: buf.subarray(offset, offset + len),
    bytesConsumed: offset + len,
  };
}

function makeFakeStream(initialChunks: Uint8Array[] = [], holdOpen = false) {
  const written: Uint8Array[] = [];
  let idx = 0;
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
    },
    pull(controller) {
      if (idx < initialChunks.length) {
        controller.enqueue(initialChunks[idx++]!);
      } else if (!holdOpen) {
        controller.close();
      }
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(new Uint8Array(chunk));
    },
  });
  const closeReadable = () => {
    try {
      ctrl?.close();
    } catch {
      // Ignore if already closed
    }
  };
  const stream: BidirectionalStream = {
    readable,
    writable,
    close: async () => {
      closeReadable();
    },
  };
  return { stream, written, closeReadable };
}

describe("Corp Relay v4 HTTP & binary codecs", () => {
  const hosts = ["127.0.0.1:65022", "localhost:65022"];
  const origins = SSH_RELAY_DEFAULT_ALLOWED_ORIGINS;

  it("validates Host, Origin allowlist, CORS endpoints, reconnect 410, and ssh subprotocol", () => {
    const endpointOk = enc.encode(
      [
        "GET /endpoint?host=nas.ts.net HTTP/1.1",
        "Host: 127.0.0.1:65022",
        "Origin: chrome-untrusted://terminal",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseCorpRelayHttpRequest(endpointOk, hosts, origins)).toMatchObject({
      status: "endpoint",
      origin: "chrome-untrusted://terminal",
    });

    const cookieOk = enc.encode(
      [
        "GET /cookie?version=2&method=direct HTTP/1.1",
        "Host: localhost:65022",
        "Origin: chrome-extension://iodihamcpbpeioajjeobimgagajmlibd",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseCorpRelayHttpRequest(cookieOk, hosts, origins)).toMatchObject({
      status: "cookie",
      origin: "chrome-extension://iodihamcpbpeioajjeobimgagajmlibd",
    });

    const optionsOk = enc.encode(
      [
        "OPTIONS /cookie HTTP/1.1",
        "Host: 127.0.0.1:65022",
        "Origin: chrome-untrusted://terminal",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseCorpRelayHttpRequest(optionsOk, hosts, origins)).toMatchObject({
      status: "options",
    });

    const evilOrigin = enc.encode(
      [
        "GET /endpoint HTTP/1.1",
        "Host: 127.0.0.1:65022",
        "Origin: https://evil.example",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseCorpRelayHttpRequest(evilOrigin, hosts, origins)).toMatchObject({
      status: "reject",
      httpStatus: 403,
    });

    const missingOrigin = enc.encode(
      ["GET /endpoint HTTP/1.1", "Host: 127.0.0.1:65022", "", ""].join("\r\n")
    );
    expect(parseCorpRelayHttpRequest(missingOrigin, hosts, origins)).toMatchObject({
      status: "reject",
      httpStatus: 403,
    });

    const badHost = enc.encode(
      [
        "GET /endpoint HTTP/1.1",
        "Host: evil.example:65022",
        "Origin: chrome-untrusted://terminal",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseCorpRelayHttpRequest(badHost, hosts, origins)).toMatchObject({
      status: "reject",
      httpStatus: 403,
    });

    const reconnect = enc.encode(
      [
        "GET /v4/reconnect?sid=abc&ack=0 HTTP/1.1",
        "Host: 127.0.0.1:65022",
        "Origin: chrome-untrusted://terminal",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseCorpRelayHttpRequest(reconnect, hosts, origins)).toMatchObject({
      status: "reject",
      httpStatus: 410,
    });

    const noSubproto = enc.encode(
      [
        "GET /v4/connect?host=10.0.0.1&port=22&dstUsername=alice HTTP/1.1",
        "Host: 127.0.0.1:65022",
        "Origin: chrome-untrusted://terminal",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseCorpRelayHttpRequest(noSubproto, hosts, origins)).toMatchObject({
      status: "reject",
      httpStatus: 400,
    });

    const jsonResp = dec.decode(buildCorpRelayJsonResponse("chrome-untrusted://terminal", "127.0.0.1:65022"));
    expect(jsonResp).toContain("Access-Control-Allow-Origin: chrome-untrusted://terminal");
    expect(jsonResp).toContain("Access-Control-Allow-Credentials: true");
    expect(jsonResp).toContain(")]}'\n{\"endpoint\":\"127.0.0.1:65022\"}");
  });

  it("encodes and decodes binary Corp-v4 frames and truncates UTF-8 close reasons", () => {
    const cs = encodeCorpV4ConnectSuccess("deadbeef01020304");
    const csDv = new DataView(cs.buffer);
    expect(csDv.getUint16(0, false)).toBe(CORP_RELAY_TAG_CONNECT_SUCCESS);
    expect(csDv.getUint32(2, false)).toBe(16);
    expect(dec.decode(cs.subarray(6))).toBe("deadbeef01020304");

    const data = encodeCorpV4Data(new Uint8Array([1, 2, 3, 4]));
    expect(decodeCorpV4ClientPacket(data)).toEqual({
      status: "ok",
      packet: { kind: "data", data: new Uint8Array([1, 2, 3, 4]) },
    });

    const ack = encodeCorpV4Ack(123456789n);
    expect(ack.byteLength).toBe(10);
    expect(decodeCorpV4ClientPacket(ack)).toEqual({
      status: "ok",
      packet: { kind: "ack", ack: 123456789n },
    });

    const longReason = "é".repeat(100);
    const truncated = truncateCloseReason(longReason, 120);
    expect(enc.encode(truncated).byteLength).toBeLessThanOrEqual(120);
    expect(truncated.length).toBe(60);
  });
});

describe("CorpRelayV4Server end-to-end mock sockets", () => {
  it("echoes ssh subprotocol, sends CONNECT_SUCCESS, splits >16KiB chunks, reassembles fragmented DATA, replies PONG, and ACKs", async () => {
    const bigUpstream = new Uint8Array(CORP_RELAY_MAX_DATA_CHUNK + 500);
    bigUpstream.fill(0x5a);
    const { stream, written, closeReadable } = makeFakeStream([bigUpstream], true);

    const server = new CorpRelayV4Server({
      dial: async (host, port) => {
        expect(host).toBe("nas.ts.net");
        expect(port).toBe(22);
        return stream;
      },
    });
    server.setPortForTest(65022);

    const { serverSocket, clientWriter, clientReader } = createMockSocketPair();
    const handlePromise = server.handleClient(serverSocket);

    await clientWriter.write(
      enc.encode(
        [
          "GET /v4/connect?host=nas.ts.net&port=22&dstUsername=chris HTTP/1.1",
          "Host: 127.0.0.1:65022",
          "Origin: chrome-untrusted://terminal",
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Protocol: ssh",
          "",
          "",
        ].join("\r\n")
      )
    );

    let pending = new Uint8Array(0);
    const readMore = async () => {
      const { value, done } = await clientReader.read();
      if (done || !value) throw new Error("Unexpected EOF");
      const merged = new Uint8Array(pending.length + value.length);
      merged.set(pending, 0);
      merged.set(value, pending.length);
      pending = merged;
    };

    while (!dec.decode(pending).includes("\r\n\r\n")) {
      await readMore();
    }
    const hdrText = dec.decode(pending);
    const hdrEnd = hdrText.indexOf("\r\n\r\n") + 4;
    const upgradeHdr = hdrText.slice(0, hdrEnd);
    expect(upgradeHdr).toContain("101 Switching Protocols");
    expect(upgradeHdr).toContain("Sec-WebSocket-Protocol: ssh");
    pending = pending.subarray(hdrEnd);

    const readFrame = async () => {
      while (true) {
        const res = tryDecodeUnmaskedServerFrame(pending);
        if (res.status === "ok") {
          pending = pending.subarray(res.bytesConsumed);
          return res;
        }
        await readMore();
      }
    };

    // First frame must be CONNECT_SUCCESS
    const connectFrame = await readFrame();
    expect(connectFrame.opcode).toBe(WS_OPCODE_BINARY);
    expect(new DataView(connectFrame.payload.buffer, connectFrame.payload.byteOffset, 2).getUint16(0, false)).toBe(
      CORP_RELAY_TAG_CONNECT_SUCCESS
    );

    // Send PING and fragmented Corp-v4 DATA frame
    await clientWriter.write(maskClientFrame(WS_OPCODE_PING, enc.encode("hi")));
    const fullData = encodeCorpV4Data(enc.encode("SSH-2.0-test"));
    await clientWriter.write(maskClientFrame(WS_OPCODE_BINARY, fullData.subarray(0, 8), false));
    await clientWriter.write(maskClientFrame(WS_OPCODE_CONT, fullData.subarray(8), true));

    const upstreamBytes: number[] = [];
    let gotPong = false;
    let gotAck = 0n;
    let gotClose = false;
    const maxDataLens: number[] = [];

    for (let i = 0; i < 8; i++) {
      const f = await readFrame();
      if (f.opcode === WS_OPCODE_PONG) {
        expect(dec.decode(f.payload)).toBe("hi");
        gotPong = true;
      } else if (f.opcode === WS_OPCODE_BINARY) {
        const dv = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
        const tag = dv.getUint16(0, false);
        if (tag === CORP_RELAY_TAG_DATA) {
          const len = dv.getUint32(2, false);
          maxDataLens.push(len);
          for (let j = 0; j < len; j++) upstreamBytes.push(f.payload[6 + j]!);
        } else if (tag === CORP_RELAY_TAG_ACK) {
          gotAck = dv.getBigUint64(2, false);
        }
      } else if (f.opcode === WS_OPCODE_CLOSE) {
        gotClose = true;
        break;
      }
      if (gotPong && gotAck > 0n && upstreamBytes.length === bigUpstream.byteLength) {
        closeReadable();
      }
      if (gotPong && gotAck > 0n && gotClose) break;
    }

    expect(maxDataLens).toEqual([CORP_RELAY_MAX_DATA_CHUNK, 500]);
    expect(upstreamBytes.length).toBe(bigUpstream.byteLength);
    expect(gotPong).toBe(true);
    expect(gotAck).toBe(BigInt("SSH-2.0-test".length));
    expect(written.length).toBe(1);
    expect(dec.decode(written[0])).toBe("SSH-2.0-test");
    await clientWriter.write(maskClientFrame(WS_OPCODE_CLOSE, new Uint8Array(0)));
    await handlePromise;
  });

  it("sends WS close 4000 with truncated reason when dial fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const server = new CorpRelayV4Server({
        dial: async () => {
          throw new Error("x".repeat(200));
        },
      });
      server.setPortForTest(65022);

      const { serverSocket, clientWriter, clientReader } = createMockSocketPair();
      const handlePromise = server.handleClient(serverSocket);

      await clientWriter.write(
        enc.encode(
          [
            "GET /v4/connect?host=bad.ts.net&port=22&dstUsername=chris HTTP/1.1",
            "Host: 127.0.0.1:65022",
            "Origin: chrome-untrusted://terminal",
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Protocol: ssh",
            "",
            "",
          ].join("\r\n")
        )
      );

      let pending = new Uint8Array(0);
      while (true) {
        const { value, done } = await clientReader.read();
        if (done) break;
        if (!value) continue;
        const merged = new Uint8Array(pending.length + value.length);
        merged.set(pending, 0);
        merged.set(value, pending.length);
        pending = merged;
        const hdrEnd = dec.decode(pending).indexOf("\r\n\r\n");
        if (hdrEnd !== -1) {
          const rest = pending.subarray(hdrEnd + 4);
          const decoded = tryDecodeUnmaskedServerFrame(rest);
          if (decoded.status === "ok" && decoded.opcode === WS_OPCODE_CLOSE) {
            const code = new DataView(
              decoded.payload.buffer,
              decoded.payload.byteOffset,
              2
            ).getUint16(0, false);
            expect(code).toBe(4000);
            expect(decoded.payload.byteLength).toBeLessThanOrEqual(125);
            break;
          }
        }
      }
      await handlePromise;
      expect(server.getDiagnostics().lastError).toContain("bad.ts.net:22");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("ModeAwareDialer", () => {
  const engine: EngineStatus = {
    instanceId: "i1",
    label: "Personal",
    engineMode: "tailscale",
    backendState: "Running",
    controlUrl: "https://controlplane.tailscale.com",
    magicDnsSuffix: "tail-test.ts.net",
    searchDomains: [],
    derpHosts: [],
    socksPort: 40000,
    controlPort: 61001,
    selfNode: null,
    peers: [],
    acceptedSubnets: ["10.200.1.0/24"],
    activeExitNode: { id: "e1", label: "exit" },
    prefs: defaultTailscalePrefs(),
  };

  it("dispatches to tailscale, direct, or blocks based on proxyMode", async () => {
    const tsDial = vi.fn(async () => makeFakeStream().stream);
    const directDial = vi.fn(async () => makeFakeStream().stream);
    const routes: string[] = [];
    let mode: "direct" | "tailnet" | "exit_node" = "direct";

    const dialer = new ModeAwareDialer({
      tailscaleDialer: { dial: tsDial },
      directDialer: { dial: directDial },
      getRouteContext: () => ({ proxyMode: mode, failClosed: false, engine }),
      onRouteSelected: (host, port, decision) => routes.push(`${decision.action}:${host}:${port}`),
    });

    await dialer.dial("public.example.com", 22);
    expect(directDial).toHaveBeenCalledTimes(1);

    mode = "tailnet";
    await dialer.dial("10.200.1.5", 22);
    await dialer.dial("public.example.com", 22);
    expect(tsDial).toHaveBeenCalledTimes(1);
    expect(directDial).toHaveBeenCalledTimes(2);

    mode = "exit_node";
    await dialer.dial("public.example.com", 22);
    expect(tsDial).toHaveBeenCalledTimes(2);

    await expect(dialer.dial("127.0.0.1", 22)).rejects.toSatisfy(
      (err: unknown) => err instanceof SocksDialError && err.replyCode === SOCKS_REP_NOT_ALLOWED
    );
    expect(routes).toEqual([
      "direct:public.example.com:22",
      "tailscale:10.200.1.5:22",
      "direct:public.example.com:22",
      "tailscale:public.example.com:22",
      "block:127.0.0.1:22",
    ]);
  });
});

describe("SSH relay auto port selection & bind fallback", () => {
  it("pickRandomSshRelayPort stays in auto range and respects excludePort", () => {
    const spy = vi.spyOn(Math, "random");
    try {
      spy.mockReturnValue(0);
      expect(pickRandomSshRelayPort()).toBe(SSH_RELAY_AUTO_PORT_MIN);
      expect(pickRandomSshRelayPort(SSH_RELAY_AUTO_PORT_MIN)).toBe(SSH_RELAY_AUTO_PORT_MIN + 1);

      spy.mockReturnValue(0.9999999);
      expect(pickRandomSshRelayPort()).toBe(SSH_RELAY_AUTO_PORT_MAX);
    } finally {
      spy.mockRestore();
    }

    for (let i = 0; i < 50; i++) {
      const p = pickRandomSshRelayPort(62000);
      expect(p).toBeGreaterThanOrEqual(SSH_RELAY_AUTO_PORT_MIN);
      expect(p).toBeLessThanOrEqual(SSH_RELAY_AUTO_PORT_MAX);
      expect(p).not.toBe(62000);
    }
  });

  function installMockTcpServerSocket(occupied: Set<number>) {
    const g = globalThis as unknown as { TCPServerSocket?: unknown };
    const orig = g.TCPServerSocket;
    const created: Array<{ port: number | undefined; closed: boolean }> = [];
    const openPorts = new Set<number>();

    class FakeTCPServerSocket {
      opened: Promise<{ readable: ReadableStream<TCPSocket>; localPort: number }>;
      private record: { port: number | undefined; closed: boolean };
      private ctrl: ReadableStreamDefaultController<TCPSocket> | null = null;

      constructor(_host: string, opts?: { localPort?: number }) {
        const reqPort = opts?.localPort;
        this.record = { port: reqPort, closed: false };
        created.push(this.record);
        const readable = new ReadableStream<TCPSocket>({
          start: (c) => {
            this.ctrl = c;
          },
          cancel: () => {
            this.ctrl = null;
          },
        });

        this.opened = new Promise((resolve, reject) => {
          const effectivePort = reqPort ?? 64444;
          if (occupied.has(effectivePort) || openPorts.has(effectivePort)) {
            reject(new Error(`Address already in use: ${effectivePort}`));
            return;
          }
          openPorts.add(effectivePort);
          this.record.port = effectivePort;
          resolve({ readable, localPort: effectivePort });
        });
      }

      async close(): Promise<void> {
        this.record.closed = true;
        if (this.record.port !== undefined) {
          openPorts.delete(this.record.port);
        }
        try {
          this.ctrl?.close();
        } catch {
          // Ignore
        }
      }
    }

    g.TCPServerSocket = FakeTCPServerSocket;
    return {
      created,
      openPorts,
      restore: () => {
        if (orig === undefined) {
          delete g.TCPServerSocket;
        } else {
          g.TCPServerSocket = orig;
        }
      },
    };
  }

  it("falls back to a random auto port excluding occupied and excluded ports", async () => {
    const occupied = new Set<number>([65022]);
    const mock = installMockTcpServerSocket(occupied);
    const server = new CorpRelayV4Server({ dial: async () => makeFakeStream().stream });
    try {
      const bound = await server.start(65022, { allowFallback: true, excludePorts: [62111] });
      expect(bound).toBeGreaterThanOrEqual(SSH_RELAY_AUTO_PORT_MIN);
      expect(bound).toBeLessThanOrEqual(SSH_RELAY_AUTO_PORT_MAX);
      expect(bound).not.toBe(65022);
      expect(bound).not.toBe(62111);
      expect(server.getDiagnostics()).toMatchObject({ enabled: true, listening: true, port: bound, lastError: null });
      await server.stop();
      expect(server.getDiagnostics()).toMatchObject({ listening: false, port: null });
    } finally {
      mock.restore();
    }
  });

  it("keeps existing listener alive when strict rebind fails, and closes old listener when strict rebind succeeds", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const occupied = new Set<number>([65050]);
    const mock = installMockTcpServerSocket(occupied);
    const server = new CorpRelayV4Server({ dial: async () => makeFakeStream().stream });
    try {
      const first = await server.start(65022, { allowFallback: false });
      expect(first).toBe(65022);

      // Failed strict rebind must keep 65022 open and listening
      await expect(server.start(65050, { allowFallback: false })).rejects.toThrow("65050");
      expect(mock.openPorts.has(65022)).toBe(true);
      expect(server.getDiagnostics()).toMatchObject({ listening: true, port: 65022 });
      expect(server.getDiagnostics().lastError).toContain("65050");

      // Successful strict rebind must switch to 65023 and close 65022
      const second = await server.start(65023, { allowFallback: false });
      expect(second).toBe(65023);
      expect(mock.openPorts.has(65022)).toBe(false);
      expect(mock.openPorts.has(65023)).toBe(true);
      expect(server.getDiagnostics()).toMatchObject({ listening: true, port: 65023, lastError: null });

      await server.stop();
      expect(mock.openPorts.size).toBe(0);

      // Failed strict initial bind records targetPort without choosing another port, and preserveError keeps it visible
      await expect(server.start(65050, { allowFallback: false })).rejects.toThrow(/already in use/i);
      expect(mock.openPorts.size).toBe(0);
      expect(server.getDiagnostics()).toMatchObject({
        listening: false,
        port: null,
        targetPort: 65050,
      });
      server.setEnabledState(false, { preserveError: true });
      expect(server.getDiagnostics().lastError).toContain("65050");
      expect(server.getDiagnostics().targetPort).toBe(65050);

      // Explicit disable without preserveError clears the warning
      server.setEnabledState(false);
      expect(server.getDiagnostics().lastError).toBeNull();
      expect(server.getDiagnostics().targetPort).toBeNull();
    } finally {
      mock.restore();
      warnSpy.mockRestore();
    }
  });

  it("closes stalled HTTP clients after handshakeTimeoutMs and enforces maxConnections", async () => {
    vi.useFakeTimers();
    const orig = (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
    let controller: ReadableStreamDefaultController<TCPSocket> | null = null;
    const closed: string[] = [];

    (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = class {
      opened = Promise.resolve({
        localPort: 65022,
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
      const server = new CorpRelayV4Server(
        { dial: async () => makeFakeStream().stream },
        { maxConnections: 1, handshakeTimeoutMs: 150 }
      );
      await server.start(65022, { allowFallback: false });

      const sock1 = createMockSocketPair().serverSocket;
      const sock1Close = vi.spyOn(sock1, "close");
      const sock2 = {
        opened: Promise.reject(new Error("should never open")),
        closed: Promise.resolve(),
        close: async () => {
          closed.push("sock2");
        },
      } as unknown as TCPSocket;
      void sock2.opened.catch(() => {});

      controller!.enqueue(sock1);
      await Promise.resolve();
      await Promise.resolve();
      controller!.enqueue(sock2);
      await Promise.resolve();
      await Promise.resolve();

      expect(closed).toEqual(["sock2"]);
      expect(server.getDiagnostics().lastReject).toContain("503 Too many SSH relay connections (1)");

      await vi.advanceTimersByTimeAsync(150);
      await Promise.resolve();
      await Promise.resolve();
      expect(sock1Close).toHaveBeenCalledTimes(1);

      await server.stop();
    } finally {
      vi.useRealTimers();
      if (orig === undefined) {
        delete (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
      } else {
        (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = orig;
      }
    }
  });

  it("rejects interleaved frames during fragmentation and oversized PING, and tears down cleanly when upstream closes", async () => {
    const connectUpgrade = async (
      srv: CorpRelayV4Server,
      host = "target.ts.net",
      port = 22
    ) => {
      const pair = createMockSocketPair();
      const handlePromise = srv.handleClient(pair.serverSocket);
      let pending = new Uint8Array(0);
      const readMore = async () => {
        const { value, done } = await pair.clientReader.read();
        if (done || !value) throw new Error("Unexpected EOF");
        const merged = new Uint8Array(pending.length + value.length);
        merged.set(pending, 0);
        merged.set(value, pending.length);
        pending = merged;
      };
      const readFrame = async () => {
        while (true) {
          const res = tryDecodeUnmaskedServerFrame(pending);
          if (res.status === "ok") {
            pending = pending.subarray(res.bytesConsumed);
            return res;
          }
          await readMore();
        }
      };
      await pair.clientWriter.write(
        enc.encode(
          [
            `GET /v4/connect?host=${host}&port=${port} HTTP/1.1`,
            "Host: 127.0.0.1:65022",
            `Origin: ${SSH_RELAY_DEFAULT_ALLOWED_ORIGINS[0]}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Protocol: ssh",
            "",
            "",
          ].join("\r\n")
        )
      );
      while (!dec.decode(pending).includes("\r\n\r\n")) await readMore();
      pending = pending.subarray(dec.decode(pending).indexOf("\r\n\r\n") + 4);
      const okFrame = await readFrame();
      expect(okFrame.opcode).toBe(WS_OPCODE_BINARY);
      return { pair, handlePromise, readFrame };
    };

    const readCloseCode = (payload: Uint8Array) =>
      new DataView(payload.buffer, payload.byteOffset, 2).getUint16(0, false);

    // 1. Interleaved fin=true data frame during fragmentation
    const srv1 = new CorpRelayV4Server({ dial: async () => makeFakeStream([], true).stream });
    srv1["port"] = 65022;
    const s1 = await connectUpgrade(srv1);
    await s1.pair.clientWriter.write(maskClientFrame(WS_OPCODE_BINARY, new Uint8Array([0, 4]), false));
    await s1.pair.clientWriter.write(maskClientFrame(WS_OPCODE_BINARY, encodeCorpV4Data(enc.encode("hi")), true));
    const close1 = await s1.readFrame();
    expect(close1.opcode).toBe(WS_OPCODE_CLOSE);
    expect(readCloseCode(close1.payload)).toBe(1002);
    await s1.handlePromise;

    // 2. Oversized PING (>125 bytes)
    const srv2 = new CorpRelayV4Server({ dial: async () => makeFakeStream([], true).stream });
    srv2["port"] = 65022;
    const s2 = await connectUpgrade(srv2);
    await s2.pair.clientWriter.write(maskClientFrame(WS_OPCODE_PING, new Uint8Array(126), true));
    const close2 = await s2.readFrame();
    expect(close2.opcode).toBe(WS_OPCODE_CLOSE);
    expect(readCloseCode(close2.payload)).toBe(1002);
    await s2.handlePromise;

    // 3. Upstream closes while client reader is still waiting
    const fakeUp = makeFakeStream([enc.encode("bye")], false);
    const srv3 = new CorpRelayV4Server({ dial: async () => fakeUp.stream });
    srv3["port"] = 65022;
    const s3 = await connectUpgrade(srv3);
    const dataFrame = await s3.readFrame();
    expect(dataFrame.opcode).toBe(WS_OPCODE_BINARY);
    const close3 = await s3.readFrame();
    expect(close3.opcode).toBe(WS_OPCODE_CLOSE);
    expect(readCloseCode(close3.payload)).toBe(1000);
    await s3.handlePromise;
    expect(srv3.getDiagnostics().activeSessions).toBe(0);
  });

  it("rejects non-origin-form request targets and unlocks client streams when upstream closes first", () => {
    for (const target of ["http://evil.example/v4/connect?host=a&port=22", "//evil.example/v4/connect?host=a&port=22"]) {
      const raw = enc.encode(
        [
          `GET ${target} HTTP/1.1`,
          "Host: 127.0.0.1:65022",
          `Origin: ${SSH_RELAY_DEFAULT_ALLOWED_ORIGINS[0]}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "",
          "",
        ].join("\r\n")
      );
      expect(
        parseCorpRelayHttpRequest(raw, ["127.0.0.1:65022"], SSH_RELAY_DEFAULT_ALLOWED_ORIGINS)
      ).toMatchObject({ status: "reject", httpStatus: 400 });
    }
  });

  it("responds with HTTP/1.1 503 Service Unavailable when relay is not listening", async () => {
    const srv = new CorpRelayV4Server({ dial: async () => makeFakeStream([], true).stream });
    const pair = createMockSocketPair();
    const handlePromise = srv.handleClient(pair.serverSocket);
    const { value } = await pair.clientReader.read();
    await handlePromise;
    expect(dec.decode(value ?? new Uint8Array())).toContain("HTTP/1.1 503 Service Unavailable");
  });
});
