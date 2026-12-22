import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DIR_CLIENT_TO_SERVER,
  DIR_SERVER_TO_CLIENT,
  computeHandshakeMac,
  computePairHandshakeMac,
  decryptJsonFrame,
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

const realDateNow = Date.now;
const realSetImmediate = globalThis.setImmediate;
const realSetTimeout = globalThis.setTimeout;

async function waitForCondition(fn: () => boolean, label: string, timeoutMs = 2000) {
  const deadline = realDateNow() + timeoutMs;
  while (realDateNow() < deadline) {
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
    await waitForCondition(() => ws1.sent.length === 3, "2 encrypted control.ping frames");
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
    const onStatusUpdate = vi.fn();
    const transport = new RemoteWsTransport(
      rec,
      {
        getProfileLabel: () => "Secondary",
        onPairCredentials: vi.fn(),
        onStatusUpdate,
        onAuthError: vi.fn(),
        onDisconnected,
      },
      { keepAliveIntervalMs: 10_000, staleTimeoutMs: 25_000 }
    );

    transport.start();
    const ws = MockWebSocket.instances[0]!;
    const { s2cKey } = await completeAuthHandshake(ws, rec);
    await waitForCondition(() => transport.isConnected(), "initial connect for keepalive");

    let seq = 0;
    let expectedUpdates = 0;
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      const isStatus = i % 2 !== 0;
      const frame = isStatus
        ? await encryptJsonFrame(s2cKey, DIR_SERVER_TO_CLIENT, seq++, {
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
          })
        : await encryptJsonFrame(s2cKey, DIR_SERVER_TO_CLIENT, seq++, {
            type: "control.pong",
            ts: Date.now(),
          });
      ws.emitMessage(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer);
      if (isStatus) {
        expectedUpdates += 1;
        await waitForCondition(
          () => onStatusUpdate.mock.calls.length === expectedUpdates,
          "status.update processed"
        );
      } else {
        await new Promise<void>((r) => realSetTimeout(r, 25));
        await flushMicrotasks();
      }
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
    expect(onAuthError).toHaveBeenCalledTimes(1);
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
    await waitForCondition(() => ws3.closedWith.length > 0, "invalid pair.credentials close");
    expect(onPairCredentials).not.toHaveBeenCalled();
    expect(ws3.closedWith).toEqual([{ code: 4003, reason: "Invalid pair credentials" }]);
    t3.stop();
  });

  it("completes v2 pairing handshake, invokes onPairCredentials, and sends monotonic encrypted control.ping frames", async () => {
    const pairSecret = randomBytes(32);
    const rec: ImportedEngineRecord = {
      id: "remote-pair-ok",
      clientId: "",
      port: 61240,
      secret: toBase64Url(pairSecret),
      label: "Host Profile",
      addedAt: Date.now(),
      pendingInviteSeq: 7,
      pendingInviteExpiresAt: Date.now() + 60_000,
    };
    const onPairCredentials = vi.fn(async () => {});
    const onAuthError = vi.fn();
    const transport = new RemoteWsTransport(
      rec,
      {
        getProfileLabel: () => "Secondary A",
        onPairCredentials,
        onStatusUpdate: vi.fn(),
        onAuthError,
        onDisconnected: vi.fn(),
      },
      { keepAliveIntervalMs: 1000, staleTimeoutMs: 10_000 }
    );

    transport.start();
    const ws = MockWebSocket.instances[0]!;
    const serverNonce = randomBytes(32);
    ws.emitMessage(
      JSON.stringify({
        type: "hello",
        v: 1,
        instanceId: rec.id,
        serverNonce: toBase64Url(serverNonce),
      })
    );
    await waitForCondition(() => ws.sent.length >= 1, "pair message sent");

    const pairMsg = JSON.parse(String(ws.sent[0])) as {
      type: string;
      instanceId: string;
      inviteSeq: number;
      expiresAt: number;
      label: string;
      clientNonce: string;
      mac: string;
    };
    expect(pairMsg.type).toBe("pair");
    expect(pairMsg.instanceId).toBe(rec.id);
    expect(pairMsg.inviteSeq).toBe(7);
    expect(pairMsg.expiresAt).toBe(rec.pendingInviteExpiresAt);
    expect(pairMsg.label).toBe("Secondary A");

    const clientNonce = fromBase64Url(pairMsg.clientNonce);
    const expectedClientMac = await computePairHandshakeMac(
      pairSecret,
      "tsproxy-v2-pair-client",
      clientNonce,
      serverNonce,
      rec.id,
      pairMsg.inviteSeq,
      pairMsg.expiresAt
    );
    expect(pairMsg.mac).toBe(toBase64Url(expectedClientMac));

    const serverMac = await computePairHandshakeMac(
      pairSecret,
      "tsproxy-v2-pair-server",
      clientNonce,
      serverNonce,
      rec.id,
      pairMsg.inviteSeq,
      pairMsg.expiresAt
    );
    ws.emitMessage(JSON.stringify({ type: "auth_ok", serverMac: toBase64Url(serverMac) }));
    await flushMicrotasks();

    const { c2sKey, s2cKey } = await deriveSessionKeys(pairSecret, clientNonce, serverNonce);
    const issuedClientSecret = toBase64Url(randomBytes(32));
    const credFrame = await encryptJsonFrame(s2cKey, DIR_SERVER_TO_CLIENT, 0, {
      type: "pair.credentials",
      clientId: "cid-new",
      clientSecret: issuedClientSecret,
    });
    ws.emitMessage(
      credFrame.buffer.slice(credFrame.byteOffset, credFrame.byteOffset + credFrame.byteLength) as ArrayBuffer
    );
    await waitForCondition(() => transport.isConnected(), "pairing complete");

    expect(onAuthError).not.toHaveBeenCalled();
    expect(onPairCredentials).toHaveBeenCalledWith(rec.id, "cid-new", issuedClientSecret);

    // Trigger two keepalive ticks and verify seq 0 and seq 1 decrypt strictly in order
    await vi.advanceTimersByTimeAsync(2000);
    await waitForCondition(() => ws.sent.length >= 3, "two encrypted control.ping frames sent");

    const ping0 = await decryptJsonFrame<{ type: string; ts: number }>(
      c2sKey,
      DIR_CLIENT_TO_SERVER,
      0,
      ws.sent[1] as Uint8Array
    );
    const ping1 = await decryptJsonFrame<{ type: string; ts: number }>(
      c2sKey,
      DIR_CLIENT_TO_SERVER,
      1,
      ws.sent[2] as Uint8Array
    );
    expect(ping0.type).toBe("control.ping");
    expect(ping1.type).toBe("control.ping");
    transport.stop();
  });

  it("rejects expired invites before opening a WebSocket and halts reconnect on handshake 4003 failures", async () => {
    // 1. Expired local invite
    const expiredRec: ImportedEngineRecord = {
      id: "remote-expired",
      clientId: "",
      port: 61241,
      secret: toBase64Url(randomBytes(32)),
      label: "Host",
      addedAt: Date.now() - 10_000,
      pendingInviteSeq: 2,
      pendingInviteExpiresAt: Date.now() - 1,
    };
    const expiredAuthError = vi.fn();
    const expiredTransport = new RemoteWsTransport(expiredRec, {
      getProfileLabel: () => "Secondary",
      onPairCredentials: vi.fn(),
      onStatusUpdate: vi.fn(),
      onAuthError: expiredAuthError,
      onDisconnected: vi.fn(),
    });
    expiredTransport.start();
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(expiredAuthError).toHaveBeenCalledWith(
      expiredRec.id,
      expect.stringContaining("expired")
    );

    // 2. Mismatched instanceId in hello closes 4003 and does not reconnect
    const rec2 = makeRecord();
    const authErr2 = vi.fn();
    const t2 = new RemoteWsTransport(rec2, {
      getProfileLabel: () => "Secondary",
      onPairCredentials: vi.fn(),
      onStatusUpdate: vi.fn(),
      onAuthError: authErr2,
      onDisconnected: vi.fn(),
    });
    t2.start();
    const ws2 = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    ws2.emitMessage(
      JSON.stringify({
        type: "hello",
        v: 1,
        instanceId: "wrong-engine",
        serverNonce: toBase64Url(randomBytes(32)),
      })
    );
    await flushMicrotasks();
    expect(ws2.closedWith).toEqual([
      { code: 4003, reason: "Port occupied by unexpected engine instance" },
    ]);
    expect(authErr2).toHaveBeenCalledWith(rec2.id, "Port occupied by unexpected engine instance");
    const countAfterHelloMismatch = MockWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(MockWebSocket.instances).toHaveLength(countAfterHelloMismatch);

    // 3. Mismatched serverMac in auth_ok closes 4003 and does not reconnect
    const rec3 = makeRecord();
    const authErr3 = vi.fn();
    const t3 = new RemoteWsTransport(rec3, {
      getProfileLabel: () => "Secondary",
      onPairCredentials: vi.fn(),
      onStatusUpdate: vi.fn(),
      onAuthError: authErr3,
      onDisconnected: vi.fn(),
    });
    t3.start();
    const ws3 = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    ws3.emitMessage(
      JSON.stringify({
        type: "hello",
        v: 1,
        instanceId: rec3.id,
        serverNonce: toBase64Url(randomBytes(32)),
      })
    );
    await waitForCondition(() => ws3.sent.length >= 1, "auth frame for bad serverMac");
    ws3.emitMessage(JSON.stringify({ type: "auth_ok", serverMac: toBase64Url(randomBytes(32)) }));
    await waitForCondition(() => ws3.closedWith.length > 0, "bad serverMac close");
    expect(ws3.closedWith).toEqual([{ code: 4003, reason: "Server identity check failed" }]);
    expect(authErr3).toHaveBeenCalledWith(rec3.id, "Server identity check failed");
    const countAfterBadMac = MockWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(MockWebSocket.instances).toHaveLength(countAfterBadMac);

    // 4. Non-pair.credentials frame while awaitingCredentials closes 4003
    const pairSecret = randomBytes(32);
    const rec4: ImportedEngineRecord = {
      id: "remote-pair-wrong-frame",
      clientId: "",
      port: 61242,
      secret: toBase64Url(pairSecret),
      label: "Host",
      addedAt: Date.now(),
      pendingInviteSeq: 5,
      pendingInviteExpiresAt: Date.now() + 60_000,
    };
    const onPairCredentials = vi.fn(async () => {});
    const t4 = new RemoteWsTransport(rec4, {
      getProfileLabel: () => "Secondary",
      onPairCredentials,
      onStatusUpdate: vi.fn(),
      onAuthError: vi.fn(),
      onDisconnected: vi.fn(),
    });
    t4.start();
    const ws4 = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    const serverNonce = randomBytes(32);
    ws4.emitMessage(
      JSON.stringify({
        type: "hello",
        v: 1,
        instanceId: rec4.id,
        serverNonce: toBase64Url(serverNonce),
      })
    );
    await waitForCondition(() => ws4.sent.length >= 1, "pair frame sent");
    const pairJson = JSON.parse(String(ws4.sent[0])) as { clientNonce: string };
    const clientNonce = fromBase64Url(pairJson.clientNonce);
    const serverMac = await computePairHandshakeMac(
      pairSecret,
      "tsproxy-v2-pair-server",
      clientNonce,
      serverNonce,
      rec4.id,
      rec4.pendingInviteSeq!,
      rec4.pendingInviteExpiresAt!
    );
    ws4.emitMessage(JSON.stringify({ type: "auth_ok", serverMac: toBase64Url(serverMac) }));
    await flushMicrotasks();
    const { s2cKey } = await deriveSessionKeys(pairSecret, clientNonce, serverNonce);
    const wrongFrame = await encryptJsonFrame(s2cKey, DIR_SERVER_TO_CLIENT, 0, {
      type: "control.pong",
      ts: Date.now(),
    });
    ws4.emitMessage(
      wrongFrame.buffer.slice(wrongFrame.byteOffset, wrongFrame.byteOffset + wrongFrame.byteLength) as ArrayBuffer
    );
    await waitForCondition(() => ws4.closedWith.length > 0, "expected pair credentials close");
    expect(onPairCredentials).not.toHaveBeenCalled();
    expect(ws4.closedWith).toEqual([{ code: 4003, reason: "Expected pair credentials" }]);
    const countAfterWrongFrame = MockWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(MockWebSocket.instances).toHaveLength(countAfterWrongFrame);
  });

  it("reconnectForLabelUpdate refreshes profile label without onDisconnected, and transient close escalates backoff", async () => {
    const rec = makeRecord();
    let label = "Old Label";
    const onDisconnected = vi.fn();
    const transport = new RemoteWsTransport(rec, {
      getProfileLabel: () => label,
      onPairCredentials: vi.fn(),
      onStatusUpdate: vi.fn(),
      onAuthError: vi.fn(),
      onDisconnected,
    });

    transport.start();
    const ws1 = MockWebSocket.instances[0]!;
    await completeAuthHandshake(ws1, rec);
    await waitForCondition(() => transport.isConnected(), "initial connect");

    label = "Renamed Profile";
    transport.reconnectForLabelUpdate();
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(ws1.closedWith).toEqual([{ code: 1000, reason: "Label updated" }]);
    expect(MockWebSocket.instances).toHaveLength(2);

    const ws2 = MockWebSocket.instances[1]!;
    await completeAuthHandshake(ws2, rec);
    await waitForCondition(() => transport.isConnected(), "reconnect auth complete");
    const authJson2 = JSON.parse(String(ws2.sent[0])) as { label: string };
    expect(authJson2.label).toBe("Renamed Profile");
    expect(onDisconnected).not.toHaveBeenCalled();

    // Transient 1006 close escalates backoff: 1000ms -> 2000ms -> 4000ms
    ws2.onclose?.({ code: 1006, reason: "Abnormal" } as CloseEvent);
    await vi.advanceTimersByTimeAsync(999);
    expect(MockWebSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(MockWebSocket.instances).toHaveLength(3);

    const ws3 = MockWebSocket.instances[2]!;
    ws3.onclose?.({ code: 1006, reason: "Abnormal" } as CloseEvent);
    await vi.advanceTimersByTimeAsync(1999);
    expect(MockWebSocket.instances).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(MockWebSocket.instances).toHaveLength(4);

    const ws4 = MockWebSocket.instances[3]!;
    ws4.onclose?.({ code: 1006, reason: "Abnormal" } as CloseEvent);
    await vi.advanceTimersByTimeAsync(3999);
    expect(MockWebSocket.instances).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(MockWebSocket.instances).toHaveLength(5);

    // Permanent 4003 halts reconnect permanently
    const ws5 = MockWebSocket.instances[4]!;
    ws5.onclose?.({ code: 4003, reason: "Revoked" } as CloseEvent);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(MockWebSocket.instances).toHaveLength(5);
    transport.stop();
  });

  it("closes with 4003 on forged instanceId or string socksPort injection in status.update", async () => {
    const rec = makeRecord();
    const onStatusUpdate = vi.fn();
    const onAuthError = vi.fn();
    const transport = new RemoteWsTransport(rec, {
      getProfileLabel: () => "Secondary",
      onPairCredentials: vi.fn(),
      onStatusUpdate,
      onAuthError,
      onDisconnected: vi.fn(),
    });

    transport.start();
    const ws = MockWebSocket.instances[0]!;
    const { s2cKey } = await completeAuthHandshake(ws, rec);
    await waitForCondition(() => transport.isConnected(), "connected for status validation");

    const badFrame = await encryptJsonFrame(s2cKey, DIR_SERVER_TO_CLIENT, 0, {
      type: "status.update",
      status: {
        instanceId: "forged-other-id",
        label: "Host",
        engineMode: "tailscale",
        backendState: "Running",
        controlUrl: "https://controlplane.tailscale.com",
        magicDnsSuffix: "ts.net",
        searchDomains: [],
        derpHosts: [],
        socksPort: "1; PROXY attacker.example:8080",
        controlPort: rec.port,
        selfNode: null,
        peers: [],
        acceptedSubnets: [],
        activeExitNode: null,
        prefs: defaultTailscalePrefs(),
      },
    });
    ws.emitMessage(
      badFrame.buffer.slice(badFrame.byteOffset, badFrame.byteOffset + badFrame.byteLength) as ArrayBuffer
    );
    await waitForCondition(() => ws.closedWith.length === 1, "4003 close on invalid status");
    expect(ws.closedWith).toEqual([{ code: 4003, reason: "Invalid status payload" }]);
    expect(onStatusUpdate).not.toHaveBeenCalled();
    await flushMicrotasks();
    expect(onAuthError).toHaveBeenCalledWith(rec.id, "Invalid status payload");
    transport.stop();
  });

  it("handles cleared/empty persisted secret without opening a WebSocket", () => {
    const rec = { ...makeRecord(), secret: "", authError: "Key revoked earlier" };
    const onAuthError = vi.fn();
    const transport = new RemoteWsTransport(rec, {
      getProfileLabel: () => "Secondary",
      onPairCredentials: vi.fn(),
      onStatusUpdate: vi.fn(),
      onAuthError,
      onDisconnected: vi.fn(),
    });
    transport.start();
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(transport.getAuthError()).toBe("Key revoked earlier");
    expect(onAuthError).toHaveBeenCalledWith(rec.id, "Key revoked earlier");
  });

  it("ignores stopped sockets mid-handshake/mid-pair-persist and closes with 1011 when onPairCredentials throws", async () => {
    // 1. stop() while onPairCredentials is pending does not mark connected or emit state change
    const pairSecret = randomBytes(32);
    const rec: ImportedEngineRecord = {
      id: "remote-pair-race",
      clientId: "",
      port: 61250,
      secret: toBase64Url(pairSecret),
      label: "Host",
      addedAt: Date.now(),
      pendingInviteSeq: 3,
      pendingInviteExpiresAt: Date.now() + 60_000,
    };
    let resolvePersist!: () => void;
    const onStateChange = vi.fn();
    const transport = new RemoteWsTransport(rec, {
      getProfileLabel: () => "Secondary",
      onPairCredentials: () =>
        new Promise<void>((r) => {
          resolvePersist = r;
        }),
      onStatusUpdate: vi.fn(),
      onAuthError: vi.fn(),
      onDisconnected: vi.fn(),
      onStateChange,
    });
    transport.start();
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    const serverNonce = randomBytes(32);
    ws.emitMessage(
      JSON.stringify({
        type: "hello",
        v: 1,
        instanceId: rec.id,
        serverNonce: toBase64Url(serverNonce),
      })
    );
    await waitForCondition(() => ws.sent.length >= 1, "pair msg sent");
    const pairJson = JSON.parse(String(ws.sent[0])) as { clientNonce: string };
    const clientNonce = fromBase64Url(pairJson.clientNonce);
    const { computePairHandshakeMac } = await import("@tsproxy/shared");
    const serverMac = await computePairHandshakeMac(
      pairSecret,
      "tsproxy-v2-pair-server",
      clientNonce,
      serverNonce,
      rec.id,
      rec.pendingInviteSeq!,
      rec.pendingInviteExpiresAt!
    );
    ws.emitMessage(JSON.stringify({ type: "auth_ok", serverMac: toBase64Url(serverMac) }));
    await flushMicrotasks();
    const { s2cKey } = await deriveSessionKeys(pairSecret, clientNonce, serverNonce);
    const credFrame = await encryptJsonFrame(s2cKey, DIR_SERVER_TO_CLIENT, 0, {
      type: "pair.credentials",
      clientId: "cid-race",
      clientSecret: toBase64Url(randomBytes(32)),
    });
    ws.emitMessage(
      credFrame.buffer.slice(credFrame.byteOffset, credFrame.byteOffset + credFrame.byteLength) as ArrayBuffer
    );
    await waitForCondition(() => Boolean(resolvePersist), "onPairCredentials started");
    transport.stop();
    resolvePersist();
    await flushMicrotasks();
    expect(transport.isConnected()).toBe(false);
    expect(onStateChange).not.toHaveBeenCalled();

    // 2. onPairCredentials throwing closes with 1011 (not 4003 auth error)
    const onAuthError = vi.fn();
    const rec2: ImportedEngineRecord = {
      id: "remote-pair-throw",
      clientId: "",
      port: 61251,
      secret: toBase64Url(pairSecret),
      label: "Host",
      addedAt: Date.now(),
      pendingInviteSeq: 4,
      pendingInviteExpiresAt: Date.now() + 60_000,
    };
    const transport2 = new RemoteWsTransport(rec2, {
      getProfileLabel: () => "Secondary",
      onPairCredentials: async () => {
        throw new Error("quota exceeded");
      },
      onStatusUpdate: vi.fn(),
      onAuthError,
      onDisconnected: vi.fn(),
    });
    transport2.start();
    const ws2 = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    const sn2 = randomBytes(32);
    ws2.emitMessage(
      JSON.stringify({ type: "hello", v: 1, instanceId: rec2.id, serverNonce: toBase64Url(sn2) })
    );
    await waitForCondition(() => ws2.sent.length >= 1, "pair msg 2 sent");
    const cn2 = fromBase64Url((JSON.parse(String(ws2.sent[0])) as { clientNonce: string }).clientNonce);
    const sm2 = await computePairHandshakeMac(
      pairSecret,
      "tsproxy-v2-pair-server",
      cn2,
      sn2,
      rec2.id,
      rec2.pendingInviteSeq!,
      rec2.pendingInviteExpiresAt!
    );
    ws2.emitMessage(JSON.stringify({ type: "auth_ok", serverMac: toBase64Url(sm2) }));
    await flushMicrotasks();
    const { s2cKey: s2c2 } = await deriveSessionKeys(pairSecret, cn2, sn2);
    const cf2 = await encryptJsonFrame(s2c2, DIR_SERVER_TO_CLIENT, 0, {
      type: "pair.credentials",
      clientId: "cid-throw",
      clientSecret: toBase64Url(randomBytes(32)),
    });
    ws2.emitMessage(
      cf2.buffer.slice(cf2.byteOffset, cf2.byteOffset + cf2.byteLength) as ArrayBuffer
    );
    await waitForCondition(() => ws2.closedWith.length === 1, "1011 close on persist failure");
    expect(ws2.closedWith).toEqual([{ code: 1011, reason: "Failed to persist pair credentials" }]);
    expect(onAuthError).not.toHaveBeenCalled();
    expect(transport2.getLastConnectError()).toContain("Failed to persist pair credentials");
    transport2.stop();
  });
});
