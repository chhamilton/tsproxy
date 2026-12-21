import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DIR_SERVER_TO_CLIENT,
  computeHandshakeMac,
  defaultTailscalePrefs,
  deriveSessionKeys,
  encryptJsonFrame,
  fromBase64Url,
  randomBytes,
  toBase64Url,
} from "@tsproxy/shared";
import { RemoteWsTransport } from "../src/background/remote-ws-transport.js";
import { ImportedEngineRecord } from "../src/shared-types.js";

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.OPEN;
  binaryType = "arraybuffer";
  sent: Array<string | Uint8Array> = [];
  closedWith: Array<{ code?: number; reason?: string }> = [];
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(public readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  send(data: string | Uint8Array) {
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.closedWith.push({ code, reason });
    queueMicrotask(() => {
      this.onclose?.({ code: code ?? 1000, reason: reason ?? "" } as CloseEvent);
    });
  }

  emitMessage(data: string | ArrayBuffer) {
    this.onmessage?.({ data } as MessageEvent);
  }
}

const realSetImmediate = globalThis.setImmediate;

async function waitForCondition(fn: () => boolean, label: string, maxTurns = 100) {
  for (let i = 0; i < maxTurns; i++) {
    if (fn()) return;
    await new Promise<void>((r) => realSetImmediate(r));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function flushMicrotasks(turns = 10) {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((r) => realSetImmediate(r));
  }
}

async function completeAuthHandshake(ws: MockWebSocket, rec: ImportedEngineRecord) {
  const secretBytes = fromBase64Url(rec.secret);
  const serverNonce = randomBytes(32);

  ws.emitMessage(
    JSON.stringify({
      type: "hello",
      v: 1,
      instanceId: rec.id,
      serverNonce: toBase64Url(serverNonce),
    })
  );
  await waitForCondition(() => ws.sent.length >= 1, "auth frame sent");

  const authJson = JSON.parse(String(ws.sent[0])) as { clientNonce: string };
  const clientNonce = fromBase64Url(authJson.clientNonce);
  const serverMac = await computeHandshakeMac(
    secretBytes,
    "tsproxy-v1-server-auth",
    clientNonce,
    serverNonce,
    rec.id,
    rec.clientId
  );
  ws.emitMessage(JSON.stringify({ type: "auth_ok", serverMac: toBase64Url(serverMac) }));
  await flushMicrotasks();

  const { s2cKey } = await deriveSessionKeys(secretBytes, clientNonce, serverNonce);
  return { s2cKey };
}

function makeRecord(): ImportedEngineRecord {
  return {
    id: "remote-engine-1",
    clientId: "client-1",
    port: 61234,
    secret: toBase64Url(randomBytes(32)),
    label: "Host Profile",
    addedAt: Date.now(),
  };
}

describe("RemoteWsTransport liveness and ensureConnected", () => {
  const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;

  beforeEach(() => {
    MockWebSocket.instances = [];
    (globalThis as { WebSocket?: unknown }).WebSocket = MockWebSocket;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalWebSocket === undefined) {
      delete (globalThis as { WebSocket?: unknown }).WebSocket;
    } else {
      (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
    }
  });

  it("closes a silent hung WebSocket after staleTimeoutMs, notifies onDisconnected, and reconnects", async () => {
    const rec = makeRecord();
    const onDisconnected = vi.fn();
    const transport = new RemoteWsTransport(
      rec,
      {
        getProfileLabel: () => "Secondary",
        onPairCredentials: vi.fn(),
        onStatusUpdate: vi.fn(),
        onAuthError: vi.fn(),
        onDisconnected,
      },
      { keepAliveIntervalMs: 10_000, staleTimeoutMs: 25_000 }
    );

    transport.start();
    const ws1 = MockWebSocket.instances[0]!;
    await completeAuthHandshake(ws1, rec);
    expect(transport.isConnected()).toBe(true);

    // At 10s and 20s -> still within 25s stale window, sends pings
    await vi.advanceTimersByTimeAsync(20_000);
    await flushMicrotasks();
    expect(ws1.closedWith).toHaveLength(0);
    expect(ws1.sent.length).toBe(3); // auth JSON + 2 encrypted control.ping frames

    // At 30s -> 30s since lastInboundAt (> 25s) -> closes with 4000
    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();
    expect(ws1.closedWith).toEqual([{ code: 4000, reason: "Remote engine unresponsive" }]);
    expect(transport.isConnected()).toBe(false);
    expect(onDisconnected).toHaveBeenCalledWith(rec.id, "Remote engine unresponsive");

    // Reconnect fires after initial 1000ms backoff
    await vi.advanceTimersByTimeAsync(1000);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it("stays connected while decrypted control.pong or status.update frames arrive", async () => {
    const rec = makeRecord();
    const onDisconnected = vi.fn();
    const transport = new RemoteWsTransport(
      rec,
      {
        getProfileLabel: () => "Secondary",
        onPairCredentials: vi.fn(),
        onStatusUpdate: vi.fn(),
        onAuthError: vi.fn(),
        onDisconnected,
      },
      { keepAliveIntervalMs: 10_000, staleTimeoutMs: 25_000 }
    );

    transport.start();
    const ws = MockWebSocket.instances[0]!;
    const { s2cKey } = await completeAuthHandshake(ws, rec);

    let seq = 0;
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      const frame =
        i % 2 === 0
          ? await encryptJsonFrame(s2cKey, DIR_SERVER_TO_CLIENT, seq++, {
              type: "control.pong",
              ts: Date.now(),
            })
          : await encryptJsonFrame(s2cKey, DIR_SERVER_TO_CLIENT, seq++, {
              type: "status.update",
              status: {
                instanceId: rec.id,
                label: "Host",
                appVersion: "0.4.1",
                engineMode: "tailscale",
                backendState: "Running",
                controlUrl: "https://controlplane.tailscale.com",
                magicDnsSuffix: "ts.net",
                searchDomains: [],
                derpHosts: [],
                socksPort: 12345,
                controlPort: rec.port,
                selfNode: null,
                peers: [],
                acceptedSubnets: [],
                activeExitNode: null,
                prefs: defaultTailscalePrefs(),
                browseToUrl: null,
                errorMessage: null,
              },
            });
      ws.emitMessage(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer);
      await flushMicrotasks();
    }

    expect(transport.isConnected()).toBe(true);
    expect(ws.closedWith).toHaveLength(0);
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it("ensureConnected closes stale connected sockets and respects stopped/authError states", async () => {
    const rec = makeRecord();
    const transport = new RemoteWsTransport(
      rec,
      {
        getProfileLabel: () => "Secondary",
        onPairCredentials: vi.fn(),
        onStatusUpdate: vi.fn(),
        onAuthError: vi.fn(),
        onDisconnected: vi.fn(),
      },
      { keepAliveIntervalMs: 60_000, staleTimeoutMs: 25_000 }
    );

    transport.start();
    const ws1 = MockWebSocket.instances[0]!;
    await completeAuthHandshake(ws1, rec);
    expect(transport.isConnected()).toBe(true);

    // Advance past staleTimeoutMs without waiting for keepAliveTimer
    await vi.advanceTimersByTimeAsync(26_000);
    transport.ensureConnected();
    await flushMicrotasks();
    expect(ws1.closedWith).toEqual([{ code: 4000, reason: "Remote engine unresponsive" }]);

    // After authError (4003), ensureConnected must not reconnect
    const ws2 = MockWebSocket.instances[0]!;
    ws2.onclose?.({ code: 4003, reason: "Revoked" } as CloseEvent);
    await flushMicrotasks();
    const countBefore = MockWebSocket.instances.length;
    transport.ensureConnected();
    expect(MockWebSocket.instances).toHaveLength(countBefore);

    // After stop(), ensureConnected must not reconnect
    const rec2 = makeRecord();
    const stoppedTransport = new RemoteWsTransport(rec2, {
      getProfileLabel: () => "Secondary",
      onPairCredentials: vi.fn(),
      onStatusUpdate: vi.fn(),
      onAuthError: vi.fn(),
      onDisconnected: vi.fn(),
    });
    stoppedTransport.start();
    stoppedTransport.stop();
    await flushMicrotasks();
    const countAfterStop = MockWebSocket.instances.length;
    stoppedTransport.ensureConnected();
    expect(MockWebSocket.instances).toHaveLength(countAfterStop);
  });
});
