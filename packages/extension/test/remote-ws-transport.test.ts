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
const realSetTimeout = globalThis.setTimeout;

async function waitForCondition(fn: () => boolean, label: string, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise<void>((r) => realSetTimeout(r, 1));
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
    await waitForCondition(
      () =>
        transport.isConnected() ||
        transport.getAuthError() !== null ||
        transport.getLastConnectError() !== null,
      "auth handshake complete"
    );
    expect({
      connected: transport.isConnected(),
      authError: transport.getAuthError(),
      lastConnectError: transport.getLastConnectError(),
      closedWith: ws1.closedWith,
    }).toEqual({
      connected: true,
      authError: null,
      lastConnectError: null,
      closedWith: [],
    });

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
    await waitForCondition(
      () =>
        transport.isConnected() ||
        transport.getAuthError() !== null ||
        transport.getLastConnectError() !== null,
      "auth handshake complete"
    );
    expect({
      connected: transport.isConnected(),
      authError: transport.getAuthError(),
      lastConnectError: transport.getLastConnectError(),
      closedWith: ws1.closedWith,
    }).toEqual({
      connected: true,
      authError: null,
      lastConnectError: null,
      closedWith: [],
    });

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

  it("times out stalled handshakes, rejects short serverNonce, and rejects invalid pair.credentials", async () => {
    // 1. Stalled handshake times out and schedules reconnect
    const rec1 = makeRecord();
    const t1 = new RemoteWsTransport(
      rec1,
      {
        getProfileLabel: () => "Secondary",
        onPairCredentials: vi.fn(),
        onStatusUpdate: vi.fn(),
        onAuthError: vi.fn(),
        onDisconnected: vi.fn(),
      },
      { handshakeTimeoutMs: 500 }
    );
    t1.start();
    const ws1 = MockWebSocket.instances[0]!;
    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();
    expect(ws1.closedWith).toEqual([{ code: 4000, reason: "Handshake timed out" }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(MockWebSocket.instances).toHaveLength(2);
    t1.stop();

    // 2. Short serverNonce triggers authError 4003
    const onAuthError = vi.fn();
    const rec2 = makeRecord();
    const t2 = new RemoteWsTransport(rec2, {
      getProfileLabel: () => "Secondary",
      onPairCredentials: vi.fn(),
      onStatusUpdate: vi.fn(),
      onAuthError,
      onDisconnected: vi.fn(),
    });
    t2.start();
    const ws2 = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    ws2.emitMessage(
      JSON.stringify({
        type: "hello",
        v: 1,
        instanceId: rec2.id,
        serverNonce: toBase64Url(randomBytes(16)),
      })
    );
    await flushMicrotasks();
    expect(onAuthError).toHaveBeenCalledWith(rec2.id, "Invalid server nonce");
    expect(ws2.closedWith).toEqual([{ code: 4003, reason: "Invalid server nonce" }]);

    // 3. Invalid pair.credentials closes with 4003 and does not persist
    const onPairCredentials = vi.fn(async () => {});
    const pairSecret = randomBytes(32);
    const rec3: ImportedEngineRecord = {
      id: "remote-pair-1",
      clientId: "",
      port: 61235,
      secret: toBase64Url(pairSecret),
      label: "Host",
      addedAt: Date.now(),
      pendingInviteSeq: 1,
      pendingInviteExpiresAt: Date.now() + 60_000,
    };
    const t3 = new RemoteWsTransport(rec3, {
      getProfileLabel: () => "Secondary",
      onPairCredentials,
      onStatusUpdate: vi.fn(),
      onAuthError: vi.fn(),
      onDisconnected: vi.fn(),
    });
    t3.start();
    const ws3 = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    const serverNonce = randomBytes(32);
    ws3.emitMessage(
      JSON.stringify({
        type: "hello",
        v: 1,
        instanceId: rec3.id,
        serverNonce: toBase64Url(serverNonce),
      })
    );
    await waitForCondition(() => ws3.sent.length >= 1, "pair frame sent");
    const pairJson = JSON.parse(String(ws3.sent[0])) as { clientNonce: string };
    const clientNonce = fromBase64Url(pairJson.clientNonce);
    const { computePairHandshakeMac } = await import("@tsproxy/shared");
    const serverMac = await computePairHandshakeMac(
      pairSecret,
      "tsproxy-v2-pair-server",
      clientNonce,
      serverNonce,
      rec3.id,
      rec3.pendingInviteSeq!,
      rec3.pendingInviteExpiresAt!
    );
    ws3.emitMessage(JSON.stringify({ type: "auth_ok", serverMac: toBase64Url(serverMac) }));
    await flushMicrotasks();
    const { s2cKey } = await deriveSessionKeys(pairSecret, clientNonce, serverNonce);
    const badCredFrame = await encryptJsonFrame(s2cKey, DIR_SERVER_TO_CLIENT, 0, {
      type: "pair.credentials",
      clientId: "cid-1",
      clientSecret: toBase64Url(randomBytes(8)),
    });
    ws3.emitMessage(
      badCredFrame.buffer.slice(
        badCredFrame.byteOffset,
        badCredFrame.byteOffset + badCredFrame.byteLength
      ) as ArrayBuffer
    );
    await flushMicrotasks();
    expect(onPairCredentials).not.toHaveBeenCalled();
    expect(ws3.closedWith).toEqual([{ code: 4003, reason: "Invalid pair credentials" }]);
    t3.stop();
  });
});
