import { describe, expect, it } from "vitest";
import {
  SOCKS_REP_CONNECTION_REFUSED,
  SOCKS_REP_HOST_UNREACHABLE,
  SOCKS_REP_NOT_ALLOWED,
  SocksDialError,
} from "../src/net/socks5.js";
import { WasmConnBridge, WasmTailscaleDialer } from "../src/net/wasm-dialer.js";

describe("WasmTailscaleDialer", () => {
  it("fails with NOT_ALLOWED when WASM bridge is absent", async () => {
    const dialer = new WasmTailscaleDialer(() => null);
    await expect(dialer.dial("100.64.0.1", 80)).rejects.toMatchObject({
      replyCode: SOCKS_REP_NOT_ALLOWED,
    });
  });

  it("classifies dial error strings into standard SOCKS5 reply codes", async () => {
    const mkDialer = (errMsg: string) =>
      new WasmTailscaleDialer(() => ({
        async dial() {
          throw new Error(errMsg);
        },
        async connRead() {
          return null;
        },
        async connWrite() {
          return 0;
        },
        connCloseWrite() {},
        connClose() {},
      }));

    try {
      await mkDialer("connect: connection refused").dial("100.64.0.2", 8080);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(SocksDialError);
      expect((err as SocksDialError).replyCode).toBe(SOCKS_REP_CONNECTION_REFUSED);
    }

    try {
      await mkDialer("not allowed: Tailscale backend is NeedsLogin").dial("example.com", 443);
      expect.unreachable();
    } catch (err) {
      expect((err as SocksDialError).replyCode).toBe(SOCKS_REP_NOT_ALLOWED);
    }

    try {
      await mkDialer("i/o timeout reaching peer").dial("100.64.0.3", 22);
      expect.unreachable();
    } catch (err) {
      expect((err as SocksDialError).replyCode).toBe(SOCKS_REP_HOST_UNREACHABLE);
    }
  });

  it("streams reads until EOF, forwards writes, half-closes, and closes idempotently", async () => {
    const writes: Uint8Array[] = [];
    let closeWriteCalls = 0;
    let closeCalls = 0;
    const chunks: (Uint8Array | null)[] = [
      new Uint8Array([1, 2, 3]),
      new Uint8Array([4, 5]),
      null,
    ];

    const bridge: WasmConnBridge = {
      async dial() {
        return 42;
      },
      async connRead(connId) {
        expect(connId).toBe(42);
        return chunks.shift() ?? null;
      },
      async connWrite(connId, data) {
        expect(connId).toBe(42);
        writes.push(new Uint8Array(data));
        return data.length;
      },
      connCloseWrite(connId) {
        expect(connId).toBe(42);
        closeWriteCalls += 1;
      },
      connClose(connId) {
        expect(connId).toBe(42);
        closeCalls += 1;
      },
    };

    const dialer = new WasmTailscaleDialer(() => bridge);
    const stream = await dialer.dial("peer.ts.net", 8080);

    const reader = stream.readable.getReader();
    const received: number[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      received.push(...value);
    }
    expect(received).toEqual([1, 2, 3, 4, 5]);

    const writer = stream.writable.getWriter();
    await writer.write(new Uint8Array([9, 8]));
    await writer.close();
    expect(writes).toEqual([new Uint8Array([9, 8])]);
    expect(closeWriteCalls).toBe(1);

    await stream.close();
    await stream.close();
    expect(closeCalls).toBe(1);
  });
});
