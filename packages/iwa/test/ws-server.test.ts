import {
  DIR_CLIENT_TO_SERVER,
  DIR_SERVER_TO_CLIENT,
  EngineStatus,
  ReadonlyClientEvent,
  WsHandshakeMessage,
  computeHandshakeMac,
  computePairHandshakeMac,
  decryptJsonFrame,
  deriveSessionKeys,
  encryptJsonFrame,
  fromBase64Url,
  randomBytes,
  toBase64Url,
  verifyHandshakeMac,
  verifyPairHandshakeMac,
  defaultTailscalePrefs,
} from "@tsproxy/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WS_OPCODE_BINARY,
  WS_OPCODE_CLOSE,
  WS_OPCODE_PING,
  WS_OPCODE_TEXT,
  computeWebSocketAccept,
  encodeWsCloseFrame,
  encodeWsFrame,
  tryDecodeWsClientFrame,
} from "../src/net/ws-framing.js";
import { ReadonlyWsServer, parseHttpUpgradeRequest } from "../src/net/ws-server.js";

function maskClientFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const maskKey = new Uint8Array([0x37, 0xfa, 0x21, 0x3d]);
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen = 4;
  else if (len > 0xffff) headerLen = 10;

  const out = new Uint8Array(headerLen + 4 + len);
  out[0] = 0x80 | opcode;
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

describe("Strict RFC 6455 WS server helpers", () => {
  const expectedHost = "127.0.0.1:31417";
  const expectedOrigin = "chrome-extension://opphdkejkdhiddhoddfkncjfhjbmgiod";
  const enc = new TextEncoder();

  it("validates Host, Origin, path, and upgrade headers strictly", () => {
    const valid = enc.encode(
      [
        "GET /ws HTTP/1.1",
        `Host: ${expectedHost}`,
        `Origin: ${expectedOrigin}`,
        "Upgrade: websocket",
        "Connection: keep-alive, Upgrade",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseHttpUpgradeRequest(valid, expectedHost, expectedOrigin)).toEqual({
      status: "ok",
      secWebSocketKey: "dGhlIHNhbXBsZSBub25jZQ==",
      bytesConsumed: valid.length,
    });

    const badOrigin = enc.encode(
      [
        "GET /ws HTTP/1.1",
        `Host: ${expectedHost}`,
        "Origin: https://evil.example",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseHttpUpgradeRequest(badOrigin, expectedHost, expectedOrigin)).toMatchObject({
      status: "reject",
      httpStatus: 403,
    });

    const badHost = enc.encode(
      [
        "GET /ws HTTP/1.1",
        "Host: evil.local:31417",
        `Origin: ${expectedOrigin}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseHttpUpgradeRequest(badHost, expectedHost, expectedOrigin)).toMatchObject({
      status: "reject",
      httpStatus: 403,
    });

    const badPath = enc.encode(
      [
        "GET /admin HTTP/1.1",
        `Host: ${expectedHost}`,
        `Origin: ${expectedOrigin}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseHttpUpgradeRequest(badPath, expectedHost, expectedOrigin)).toMatchObject({
      status: "reject",
      httpStatus: 404,
    });
  });

  it("computes the RFC 6455 Sec-WebSocket-Accept vector", async () => {
    expect(await computeWebSocketAccept("dGhlIHNhbXBsZSBub25jZQ==")).toBe(
      "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    );
  });

  it("decodes masked 7-bit and 16-bit client frames and rejects unmasked frames", () => {
    const smallPayload = enc.encode('{"type":"hello"}');
    const maskedSmall = maskClientFrame(WS_OPCODE_TEXT, smallPayload);
    expect(tryDecodeWsClientFrame(maskedSmall)).toEqual({
      status: "ok",
      frame: { fin: true, opcode: WS_OPCODE_TEXT, payload: smallPayload },
      bytesConsumed: maskedSmall.length,
    });

    const largePayload = new Uint8Array(1024);
    for (let i = 0; i < largePayload.length; i++) largePayload[i] = i & 0xff;
    const maskedLarge = maskClientFrame(WS_OPCODE_BINARY, largePayload);
    expect(tryDecodeWsClientFrame(maskedLarge)).toEqual({
      status: "ok",
      frame: { fin: true, opcode: WS_OPCODE_BINARY, payload: largePayload },
      bytesConsumed: maskedLarge.length,
    });

    const unmasked = encodeWsFrame(WS_OPCODE_TEXT, smallPayload);
    expect(tryDecodeWsClientFrame(unmasked).status).toBe("error");
  });
});

function createMockSocketPair() {
  const s2c = new TransformStream<Uint8Array, Uint8Array>(
    undefined,
    { highWaterMark: 16 },
    { highWaterMark: 16 }
  );
  let c2sController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const serverReadable = new ReadableStream<Uint8Array>({
    start(controller) {
      c2sController = controller;
    },
  });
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

describe("ReadonlyWsServer end-to-end handshake & encryption", () => {
  const extId = "opphdkejkdhiddhoddfkncjfhjbmgiod";
  const instanceId = "inst-test-001";
  const clientId = "cli-test-001";
  const secretBytes = randomBytes(32);
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function makeStatus(): EngineStatus {
    return {
      instanceId,
      label: "Personal Tailnet",
      engineMode: "tailscale",
      backendState: "Running",
      controlUrl: "https://controlplane.tailscale.com",
      magicDnsSuffix: "tail111.ts.net",
      searchDomains: [],
      derpHosts: [],
      socksPort: 41234,
      controlPort: 31881,
      selfNode: null,
      peers: [],
      acceptedSubnets: [],
      activeExitNode: null,
      prefs: defaultTailscalePrefs(),
      pendingInvite: {
        uri: "tsproxy://v2/secret-must-be-stripped",
        seq: 1,
        createdAt: 1,
        expiresAt: 9999999999999,
      },
      sharedClients: [{ clientId: "other", label: "Other", connected: true, createdAt: 1, lastSeenAt: 1 }],
    };
  }

  it("completes HTTP upgrade, mutual HMAC handshake, encrypted status stream, ping/pong, and revocation", async () => {
    let revoked = false;
    const connectedIds: string[] = [];

    const srv = new ReadonlyWsServer(
      extId,
      () => instanceId,
      () => makeStatus(),
      {
        authenticateClient: async (params) => {
          if (revoked || params.clientId !== clientId) {
            return { ok: false, reason: "Revoked" };
          }
          const valid = await verifyHandshakeMac(
            secretBytes,
            "tsproxy-v1-client-auth",
            params.clientNonce,
            params.serverNonce,
            instanceId,
            params.clientId,
            params.macBytes
          );
          return valid ? { ok: true, secretBytes } : { ok: false, reason: "Bad MAC" };
        },
        onClientConnected: (id) => connectedIds.push(id),
        onClientDisconnected: () => {},
      }
    );
    srv.setPortForTest(31881);

    const { serverSocket, clientWriter, clientReader } = createMockSocketPair();
    const handlePromise = srv.handleClient(serverSocket);

    let pending = new Uint8Array(0);
    const readMore = async () => {
      const { value, done } = await clientReader.read();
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

    // 1. Send HTTP upgrade
    const upgradeReq = enc.encode(
      [
        "GET /ws HTTP/1.1",
        "Host: 127.0.0.1:31881",
        `Origin: chrome-extension://${extId}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n")
    );
    await clientWriter.write(upgradeReq);

    while (!dec.decode(pending).includes("\r\n\r\n")) {
      await readMore();
    }
    const respText = dec.decode(pending);
    const hdrEnd = respText.indexOf("\r\n\r\n");
    expect(respText.slice(0, hdrEnd)).toContain("HTTP/1.1 101 Switching Protocols");
    expect(respText.slice(0, hdrEnd)).toContain("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    pending = pending.subarray(hdrEnd + 4);

    // 2. Receive Hello
    const helloFrame = await readFrame();
    expect(helloFrame.opcode).toBe(WS_OPCODE_TEXT);
    const hello = JSON.parse(dec.decode(helloFrame.payload)) as Extract<WsHandshakeMessage, { type: "hello" }>;
    expect(hello.type).toBe("hello");
    expect(hello.instanceId).toBe(instanceId);

    // 3. Send Auth
    const serverNonce = fromBase64Url(hello.serverNonce);
    const clientNonce = randomBytes(32);
    const clientMac = await computeHandshakeMac(
      secretBytes,
      "tsproxy-v1-client-auth",
      clientNonce,
      serverNonce,
      instanceId,
      clientId
    );
    const authMsg: WsHandshakeMessage = {
      type: "auth",
      instanceId,
      clientId,
      label: "Corp Profile",
      clientNonce: toBase64Url(clientNonce),
      mac: toBase64Url(clientMac),
    };
    await clientWriter.write(maskClientFrame(WS_OPCODE_TEXT, enc.encode(JSON.stringify(authMsg))));

    // 4. Verify Auth OK
    const authOkFrame = await readFrame();
    expect(authOkFrame.opcode).toBe(WS_OPCODE_TEXT);
    const authOk = JSON.parse(dec.decode(authOkFrame.payload)) as Extract<WsHandshakeMessage, { type: "auth_ok" }>;
    expect(authOk.type).toBe("auth_ok");
    expect(
      await verifyHandshakeMac(
        secretBytes,
        "tsproxy-v1-server-auth",
        clientNonce,
        serverNonce,
        instanceId,
        clientId,
        fromBase64Url(authOk.serverMac)
      )
    ).toBe(true);

    // 5. Decrypt initial status.update & verify admin fields are sanitized out
    const { c2sKey, s2cKey } = await deriveSessionKeys(secretBytes, clientNonce, serverNonce);
    const statusFrame = await readFrame();
    expect(connectedIds).toEqual([clientId]);
    expect(statusFrame.opcode).toBe(WS_OPCODE_BINARY);
    const statusEv = await decryptJsonFrame<ReadonlyClientEvent>(
      s2cKey,
      DIR_SERVER_TO_CLIENT,
      0,
      statusFrame.payload
    );
    expect(statusEv.type).toBe("status.update");
    if (statusEv.type === "status.update") {
      expect(statusEv.status.socksPort).toBe(41234);
      expect(statusEv.status.pendingInvite).toBeUndefined();
      expect(statusEv.status.sharedClients).toBeUndefined();
    }

    // 6. Mutating command on read-only WS returns encrypted 403 and records lastReject
    const forbiddenBytes = await encryptJsonFrame(c2sKey, DIR_CLIENT_TO_SERVER, 0, {
      type: "engine.logout",
    });
    await clientWriter.write(maskClientFrame(WS_OPCODE_BINARY, forbiddenBytes));

    const forbiddenFrame = await readFrame();
    expect(forbiddenFrame.opcode).toBe(WS_OPCODE_BINARY);
    const forbiddenEv = await decryptJsonFrame<ReadonlyClientEvent>(
      s2cKey,
      DIR_SERVER_TO_CLIENT,
      1,
      forbiddenFrame.payload
    );
    expect(forbiddenEv).toEqual({
      type: "error",
      code: 403,
      message: "Read-only session: mutating commands are forbidden",
    });
    expect(srv.getDiagnostics().lastReject).toContain("engine.logout");

    // 7. Subsequent valid encrypted control.ping -> expect encrypted control.pong
    const pingBytes = await encryptJsonFrame(c2sKey, DIR_CLIENT_TO_SERVER, 1, {
      type: "control.ping",
      ts: 4242,
    });
    await clientWriter.write(maskClientFrame(WS_OPCODE_BINARY, pingBytes));

    const pongFrame = await readFrame();
    expect(pongFrame.opcode).toBe(WS_OPCODE_BINARY);
    const pongEv = await decryptJsonFrame<ReadonlyClientEvent>(
      s2cKey,
      DIR_SERVER_TO_CLIENT,
      2,
      pongFrame.payload
    );
    expect(pongEv).toEqual({ type: "control.pong", ts: 4242 });

    // 8. Revoke client -> expect WS close frame 4003
    revoked = true;
    const disconnectPromise = srv.disconnectClient(clientId, "Revoked by host profile");
    const closeFrame = await readFrame();
    await disconnectPromise;
    expect(closeFrame.opcode).toBe(WS_OPCODE_CLOSE);
    const closeCode = new DataView(closeFrame.payload.buffer, closeFrame.payload.byteOffset, 2).getUint16(
      0,
      false
    );
    expect(closeCode).toBe(4003);

    await handlePromise;
  });

  it("records lastReject diagnostic when HTTP upgrade Origin does not match", async () => {
    const srv = new ReadonlyWsServer(
      extId,
      () => instanceId,
      () => makeStatus(),
      {
        authenticateClient: async () => ({ ok: false, reason: "n/a" }),
        onClientConnected: () => {},
        onClientDisconnected: () => {},
      }
    );
    srv.setPortForTest(31881);

    const { serverSocket, clientWriter, clientReader } = createMockSocketPair();
    const handlePromise = srv.handleClient(serverSocket);

    await clientWriter.write(
      enc.encode(
        [
          "GET /ws HTTP/1.1",
          "Host: 127.0.0.1:31881",
          "Origin: chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "",
          "",
        ].join("\r\n")
      )
    );

    const { value } = await clientReader.read();
    expect(dec.decode(value)).toContain("HTTP/1.1 403 Forbidden");
    await handlePromise;
    expect(srv.getDiagnostics().lastReject).toContain("Forbidden Origin");
  });

  it("completes single-use pair handshake, delivers encrypted pair.credentials before status.update, and rejects reused/expired invites with 4003", async () => {
    const inviteSecretBytes = randomBytes(32);
    const inviteSeq = 3;
    const expiresAt = Date.now() + 300_000;
    let inviteConsumed = false;
    let expiredMode = false;
    const pairedClients = new Map<string, Uint8Array>();

    const srv = new ReadonlyWsServer(
      extId,
      () => instanceId,
      () => makeStatus(),
      {
        authenticateClient: async (params) => {
          const sec = pairedClients.get(params.clientId);
          if (!sec) return { ok: false, reason: "This client was revoked by the host profile." };
          const valid = await verifyHandshakeMac(
            sec,
            "tsproxy-v1-client-auth",
            params.clientNonce,
            params.serverNonce,
            instanceId,
            params.clientId,
            params.macBytes
          );
          return valid ? { ok: true, secretBytes: sec } : { ok: false, reason: "Invalid client HMAC" };
        },
        authenticatePair: async (params) => {
          if (expiredMode) {
            return {
              ok: false,
              reason: "This key has expired — generate a new key from the host profile.",
            };
          }
          if (inviteConsumed || params.inviteSeq !== inviteSeq) {
            return {
              ok: false,
              reason: "This key is no longer valid — generate a new key from the host profile.",
            };
          }
          const valid = await verifyPairHandshakeMac(
            inviteSecretBytes,
            "tsproxy-v2-pair-client",
            params.clientNonce,
            params.serverNonce,
            instanceId,
            inviteSeq,
            expiresAt,
            params.macBytes
          );
          if (!valid) return { ok: false, reason: "Invalid pairing key (HMAC mismatch)." };
          inviteConsumed = true;
          const mintedId = "minted-client-42";
          const mintedSecretBytes = randomBytes(32);
          pairedClients.set(mintedId, mintedSecretBytes);
          return {
            ok: true,
            clientId: mintedId,
            clientSecret: toBase64Url(mintedSecretBytes),
            handshakeSecretBytes: inviteSecretBytes,
          };
        },
        onClientConnected: () => {},
        onClientDisconnected: () => {},
      }
    );
    srv.setPortForTest(31881);

    const openWs = async () => {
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
            "GET /ws HTTP/1.1",
            "Host: 127.0.0.1:31881",
            `Origin: chrome-extension://${extId}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "",
            "",
          ].join("\r\n")
        )
      );
      while (!dec.decode(pending).includes("\r\n\r\n")) await readMore();
      pending = pending.subarray(dec.decode(pending).indexOf("\r\n\r\n") + 4);
      const helloFrame = await readFrame();
      const hello = JSON.parse(dec.decode(helloFrame.payload)) as Extract<WsHandshakeMessage, { type: "hello" }>;
      return { pair, handlePromise, readFrame, hello };
    };

    // 1. Successful pairing
    const s1 = await openWs();
    const serverNonce1 = fromBase64Url(s1.hello.serverNonce);
    const clientNonce1 = randomBytes(32);
    const pairMac = await computePairHandshakeMac(
      inviteSecretBytes,
      "tsproxy-v2-pair-client",
      clientNonce1,
      serverNonce1,
      instanceId,
      inviteSeq,
      expiresAt
    );
    await s1.pair.clientWriter.write(
      maskClientFrame(
        WS_OPCODE_TEXT,
        enc.encode(
          JSON.stringify({
            type: "pair",
            instanceId,
            inviteSeq,
            expiresAt,
            label: "Secondary",
            clientNonce: toBase64Url(clientNonce1),
            mac: toBase64Url(pairMac),
          } satisfies WsHandshakeMessage)
        )
      )
    );
    const authOkFrame = await s1.readFrame();
    const authOk = JSON.parse(dec.decode(authOkFrame.payload)) as Extract<WsHandshakeMessage, { type: "auth_ok" }>;
    expect(
      await verifyPairHandshakeMac(
        inviteSecretBytes,
        "tsproxy-v2-pair-server",
        clientNonce1,
        serverNonce1,
        instanceId,
        inviteSeq,
        expiresAt,
        fromBase64Url(authOk.serverMac)
      )
    ).toBe(true);

    const { s2cKey } = await deriveSessionKeys(inviteSecretBytes, clientNonce1, serverNonce1);
    const credsFrame = await s1.readFrame();
    const credsEv = await decryptJsonFrame<ReadonlyClientEvent>(s2cKey, DIR_SERVER_TO_CLIENT, 0, credsFrame.payload);
    expect(credsEv.type).toBe("pair.credentials");
    if (credsEv.type !== "pair.credentials") throw new Error("Expected pair.credentials");
    expect(credsEv.clientId).toBe("minted-client-42");
    expect(credsEv.clientSecret).not.toBe(toBase64Url(inviteSecretBytes));

    const statusFrame = await s1.readFrame();
    const statusEv = await decryptJsonFrame<ReadonlyClientEvent>(s2cKey, DIR_SERVER_TO_CLIENT, 1, statusFrame.payload);
    expect(statusEv.type).toBe("status.update");
    if (statusEv.type === "status.update") {
      expect(statusEv.status.pendingInvite).toBeUndefined();
    }
    await s1.pair.clientWriter.close();
    await s1.handlePromise;

    // 2. Reconnect with minted clientSecret via "auth"
    const s2 = await openWs();
    const mintedSecretBytes = fromBase64Url(credsEv.clientSecret);
    const serverNonce2 = fromBase64Url(s2.hello.serverNonce);
    const clientNonce2 = randomBytes(32);
    const authMac = await computeHandshakeMac(
      mintedSecretBytes,
      "tsproxy-v1-client-auth",
      clientNonce2,
      serverNonce2,
      instanceId,
      credsEv.clientId
    );
    await s2.pair.clientWriter.write(
      maskClientFrame(
        WS_OPCODE_TEXT,
        enc.encode(
          JSON.stringify({
            type: "auth",
            instanceId,
            clientId: credsEv.clientId,
            label: "Secondary Renamed",
            clientNonce: toBase64Url(clientNonce2),
            mac: toBase64Url(authMac),
          } satisfies WsHandshakeMessage)
        )
      )
    );
    const authOk2 = JSON.parse(dec.decode((await s2.readFrame()).payload)) as WsHandshakeMessage;
    expect(authOk2.type).toBe("auth_ok");
    await s2.pair.clientWriter.close();
    await s2.handlePromise;

    // 3. Reusing spent invite closes 4003 with "no longer valid"
    const s3 = await openWs();
    await s3.pair.clientWriter.write(
      maskClientFrame(
        WS_OPCODE_TEXT,
        enc.encode(
          JSON.stringify({
            type: "pair",
            instanceId,
            inviteSeq,
            expiresAt,
            label: "Reuser",
            clientNonce: toBase64Url(clientNonce1),
            mac: toBase64Url(pairMac),
          } satisfies WsHandshakeMessage)
        )
      )
    );
    const close3 = await s3.readFrame();
    expect(close3.opcode).toBe(WS_OPCODE_CLOSE);
    expect(new DataView(close3.payload.buffer, close3.payload.byteOffset, 2).getUint16(0, false)).toBe(4003);
    expect(dec.decode(close3.payload.subarray(2))).toMatch(/no longer valid/i);
    await s3.handlePromise;

    // 4. Expired invite closes 4003 with "expired"
    expiredMode = true;
    const s4 = await openWs();
    await s4.pair.clientWriter.write(
      maskClientFrame(
        WS_OPCODE_TEXT,
        enc.encode(
          JSON.stringify({
            type: "pair",
            instanceId,
            inviteSeq: inviteSeq + 1,
            expiresAt,
            label: "Late",
            clientNonce: toBase64Url(clientNonce1),
            mac: toBase64Url(pairMac),
          } satisfies WsHandshakeMessage)
        )
      )
    );
    const close4 = await s4.readFrame();
    expect(close4.opcode).toBe(WS_OPCODE_CLOSE);
    expect(new DataView(close4.payload.buffer, close4.payload.byteOffset, 2).getUint16(0, false)).toBe(4003);
    expect(dec.decode(close4.payload.subarray(2))).toMatch(/expired/i);
    await s4.handlePromise;
  });

  it("enforces handshakeTimeoutMs on stalled HTTP upgrade and stalled auth frames", async () => {
    vi.useFakeTimers();
    try {
      const srv = new ReadonlyWsServer(
        extId,
        () => instanceId,
        () => makeStatus(),
        {
          authenticateClient: async () => ({ ok: false, reason: "unused" }),
          onClientConnected: () => {},
          onClientDisconnected: () => {},
        },
        { handshakeTimeoutMs: 150 }
      );
      srv.setPortForTest(31881);

      // 1. Stalled HTTP upgrade
      const p1 = createMockSocketPair();
      const close1 = vi.spyOn(p1.serverSocket, "close");
      const h1 = srv.handleClient(p1.serverSocket);
      await vi.advanceTimersByTimeAsync(150);
      await h1;
      expect(close1).toHaveBeenCalledTimes(1);

      // 2. Valid HTTP upgrade followed by stalled auth frame
      const p2 = createMockSocketPair();
      const close2 = vi.spyOn(p2.serverSocket, "close");
      const h2 = srv.handleClient(p2.serverSocket);
      await p2.clientWriter.write(
        enc.encode(
          [
            "GET /ws HTTP/1.1",
            "Host: 127.0.0.1:31881",
            `Origin: chrome-extension://${extId}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "",
            "",
          ].join("\r\n")
        )
      );
      // Drain 101 + hello frame so server reaches readNextWsFrame(deadline)
      await p2.clientReader.read();
      await vi.advanceTimersByTimeAsync(150);
      await h2;
      expect(close2).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces maxConnections and strict start(port, { allowFallback: false })", async () => {
    const orig = (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
    let controller: ReadableStreamDefaultController<TCPSocket> | null = null;
    const occupied = new Set<number>([62000]);
    const triedPorts: number[] = [];
    const closed: string[] = [];

    (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = class {
      opened: Promise<{ localPort: number; readable: ReadableStream<TCPSocket> }>;
      constructor(_host: string, opts?: { localPort?: number }) {
        const port = opts?.localPort ?? 62999;
        triedPorts.push(port);
        if (occupied.has(port)) {
          this.opened = Promise.reject(new Error(`EADDRINUSE ${port}`));
        } else {
          this.opened = Promise.resolve({
            localPort: port,
            readable: new ReadableStream<TCPSocket>({
              start(c) {
                controller = c;
              },
            }),
          });
        }
      }
      close = async () => {
        controller?.close();
      };
    };

    try {
      const srv = new ReadonlyWsServer(
        extId,
        () => instanceId,
        () => makeStatus(),
        {
          authenticateClient: async () => ({ ok: false, reason: "unused" }),
          onClientConnected: () => {},
          onClientDisconnected: () => {},
        },
        { maxConnections: 1, handshakeTimeoutMs: 5000 }
      );

      // Strict bind fails without trying fallback ports
      await expect(srv.start(62000, { allowFallback: false })).rejects.toThrow("EADDRINUSE 62000");
      expect(triedPorts).toEqual([62000]);

      // Binding free port succeeds
      const bound = await srv.start(62001, { allowFallback: false });
      expect(bound).toBe(62001);

      const sock1 = createMockSocketPair().serverSocket;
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
      expect(srv.getDiagnostics().lastReject).toContain("Too many control WS connections (1)");
      await srv.stop();
    } finally {
      if (orig === undefined) {
        delete (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
      } else {
        (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = orig;
      }
    }
  });

  it("enforces RFC 6455 control frame limits, close reason truncation, fragmentation rules, pre-auth cap, and auth field types", async () => {
    const maskWithFin = (opcode: number, payload: Uint8Array, fin: boolean) => {
      const raw = maskClientFrame(opcode, payload);
      raw[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
      return raw;
    };

    // 1. Control frame limits & RSV bits
    expect(tryDecodeWsClientFrame(maskWithFin(WS_OPCODE_PING, new Uint8Array(126), true)).status).toBe("error");
    expect(tryDecodeWsClientFrame(maskWithFin(WS_OPCODE_PING, new Uint8Array(1), false)).status).toBe("error");
    const rsv = maskWithFin(WS_OPCODE_TEXT, new Uint8Array(1), true);
    rsv[0] = rsv[0]! | 0x40;
    expect(tryDecodeWsClientFrame(rsv).status).toBe("error");

    // 2. Close reason UTF-8 truncation <= 123 bytes
    const closeFrame = encodeWsCloseFrame(4003, "é".repeat(100));
    const closePayloadLen = closeFrame[1]!;
    expect(closePayloadLen).toBeLessThanOrEqual(125);
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(closeFrame.subarray(4))).not.toThrow();

    const srv = new ReadonlyWsServer(
      extId,
      () => instanceId,
      () => makeStatus(),
      {
        authenticateClient: async () => ({ ok: false, reason: "revoked" }),
        onClientConnected: () => {},
        onClientDisconnected: () => {},
      }
    );
    srv.setPortForTest(31881);

    const openRaw = async () => {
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
            "GET /ws HTTP/1.1",
            "Host: 127.0.0.1:31881",
            `Origin: chrome-extension://${extId}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "",
            "",
          ].join("\r\n")
        )
      );
      while (!dec.decode(pending).includes("\r\n\r\n")) await readMore();
      pending = pending.subarray(dec.decode(pending).indexOf("\r\n\r\n") + 4);
      const helloFrame = await readFrame();
      const hello = JSON.parse(dec.decode(helloFrame.payload)) as Extract<WsHandshakeMessage, { type: "hello" }>;
      return { pair, handlePromise, readFrame, hello };
    };

    const readCloseCode = (payload: Uint8Array) =>
      new DataView(payload.buffer, payload.byteOffset, 2).getUint16(0, false);

    // 3. Repeated non-FIN data frames must close with 1002
    const c1 = await openRaw();
    await c1.pair.clientWriter.write(maskWithFin(WS_OPCODE_TEXT, enc.encode('{"a"'), false));
    await c1.pair.clientWriter.write(maskWithFin(WS_OPCODE_TEXT, enc.encode(':1}'), false));
    const close1 = await c1.readFrame();
    expect(close1.opcode).toBe(WS_OPCODE_CLOSE);
    expect(readCloseCode(close1.payload)).toBe(1002);
    await c1.handlePromise;

    // 4. Interleaved fin=true data frame during fragmentation must close with 1002
    const c2 = await openRaw();
    await c2.pair.clientWriter.write(maskWithFin(WS_OPCODE_TEXT, enc.encode("{"), false));
    await c2.pair.clientWriter.write(maskWithFin(WS_OPCODE_TEXT, enc.encode("{}"), true));
    const close2 = await c2.readFrame();
    expect(close2.opcode).toBe(WS_OPCODE_CLOSE);
    expect(readCloseCode(close2.payload)).toBe(1002);
    await c2.handlePromise;

    // 5. Pre-auth frame > 16 KiB is rejected
    const c3 = await openRaw();
    await c3.pair.clientWriter.write(maskWithFin(WS_OPCODE_TEXT, new Uint8Array(17 * 1024), true));
    const close3 = await c3.readFrame();
    expect(close3.opcode).toBe(WS_OPCODE_CLOSE);
    expect(readCloseCode(close3.payload)).toBe(1009);
    await c3.handlePromise;

    // 6. Non-string label / clientId rejected cleanly with 4003
    const c4 = await openRaw();
    await c4.pair.clientWriter.write(
      maskWithFin(
        WS_OPCODE_TEXT,
        enc.encode(
          JSON.stringify({
            type: "auth",
            instanceId,
            clientId: 12345,
            label: { bad: true },
            clientNonce: toBase64Url(randomBytes(32)),
            mac: toBase64Url(randomBytes(32)),
          })
        ),
        true
      )
    );
    const close4 = await c4.readFrame();
    expect(close4.opcode).toBe(WS_OPCODE_CLOSE);
    expect(readCloseCode(close4.payload)).toBe(4003);
    expect(dec.decode(close4.payload.subarray(2))).toBe("Invalid clientId");
    await c4.handlePromise;
  });

  it("enforces duplicate header rejection, fragment cap, strict cmd checks, HTTP reasons, coalescing, and revocation", async () => {
    // 1. Duplicate single-value HTTP header rejected with 400; multi-value Connection comma-joined
    const dupHost = enc.encode(
      [
        "GET /ws HTTP/1.1",
        "Host: 127.0.0.1:31882",
        "Host: evil.example:31882",
        `Origin: chrome-extension://${extId}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseHttpUpgradeRequest(dupHost, "127.0.0.1:31882", `chrome-extension://${extId}`)).toMatchObject({
      status: "reject",
      httpStatus: 400,
    });

    const multiConn = enc.encode(
      [
        "GET /ws HTTP/1.1",
        "Host: 127.0.0.1:31882",
        `Origin: chrome-extension://${extId}`,
        "Upgrade: websocket",
        "Connection: keep-alive",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n")
    );
    expect(parseHttpUpgradeRequest(multiConn, "127.0.0.1:31882", `chrome-extension://${extId}`)).toMatchObject({
      status: "ok",
    });

    // 2. Proper HTTP status phrase for 404
    const srv = new ReadonlyWsServer(
      extId,
      () => instanceId,
      () => ({
        instanceId,
        label: "Host",
        engineMode: "tailscale",
        backendState: "Running",
        controlUrl: "https://controlplane.tailscale.com",
        magicDnsSuffix: "tail.ts.net",
        searchDomains: [],
        derpHosts: [],
        socksPort: 41234,
        controlPort: 31882,
        selfNode: null,
        peers: [],
        acceptedSubnets: [],
        activeExitNode: null,
        prefs: defaultTailscalePrefs(),
      }),
      {
        authenticateClient: async () => ({ ok: true, secretBytes }),
        onClientConnected: vi.fn(),
        onClientDisconnected: vi.fn(),
      }
    );
    srv.setPortForTest(31882);
    const badPathPair = createMockSocketPair();
    const badPathDone = srv.handleClient(badPathPair.serverSocket);
    await badPathPair.clientWriter.write(
      enc.encode(
        [
          "GET /nope HTTP/1.1",
          "Host: 127.0.0.1:31882",
          `Origin: chrome-extension://${extId}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "",
          "",
        ].join("\r\n")
      )
    );
    const { value: badResp } = await badPathPair.clientReader.read();
    expect(new TextDecoder().decode(badResp)).toContain("HTTP/1.1 404 Not Found");
    await badPathDone;

    // 3. Zero-length WS_OPCODE_CONT fragment flood closes with 1009
    const floodPair = createMockSocketPair();
    const floodDone = srv.handleClient(floodPair.serverSocket);
    const dec = new TextDecoder();
    let pending = new Uint8Array(0);
    const readMore = async () => {
      const { value, done } = await floodPair.clientReader.read();
      if (done || !value) throw new Error("unexpected EOF");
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
    await floodPair.clientWriter.write(
      enc.encode(
        [
          "GET /ws HTTP/1.1",
          "Host: 127.0.0.1:31882",
          `Origin: chrome-extension://${extId}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "",
          "",
        ].join("\r\n")
      )
    );
    while (!dec.decode(pending).includes("\r\n\r\n")) await readMore();
    pending = pending.subarray(dec.decode(pending).indexOf("\r\n\r\n") + 4);
    await readFrame(); // hello
    const maskZero = (opcode: number, fin: boolean) =>
      new Uint8Array([fin ? 0x80 | opcode : opcode, 0x80, 0x01, 0x02, 0x03, 0x04]);
    await floodPair.clientWriter.write(maskZero(WS_OPCODE_TEXT, false));
    for (let i = 0; i < 1025; i++) {
      await floodPair.clientWriter.write(maskZero(0x0, false)).catch(() => {});
    }
    const floodClose = await readFrame();
    expect(floodClose.opcode).toBe(WS_OPCODE_CLOSE);
    expect(new DataView(floodClose.payload.buffer, floodClose.payload.byteOffset, 2).getUint16(0, false)).toBe(1009);
    await floodDone;

    // 4. Revocation mid-handshake (isClientAuthorized false) rejects with 4003
    let authChecks = 0;
    const revSrv = new ReadonlyWsServer(
      extId,
      () => instanceId,
      () => ({
        instanceId,
        label: "Host",
        engineMode: "tailscale",
        backendState: "Running",
        controlUrl: "https://controlplane.tailscale.com",
        magicDnsSuffix: "tail.ts.net",
        searchDomains: [],
        derpHosts: [],
        socksPort: 41234,
        controlPort: 31883,
        selfNode: null,
        peers: [],
        acceptedSubnets: [],
        activeExitNode: null,
        prefs: defaultTailscalePrefs(),
      }),
      {
        authenticateClient: async () => ({ ok: true, secretBytes }),
        isClientAuthorized: () => {
          authChecks += 1;
          return false;
        },
        onClientConnected: vi.fn(),
        onClientDisconnected: vi.fn(),
      }
    );
    revSrv.setPortForTest(31883);
    const revPair = createMockSocketPair();
    const revDone = revSrv.handleClient(revPair.serverSocket);
    let revPending = new Uint8Array(0);
    const readRevMore = async () => {
      const { value, done } = await revPair.clientReader.read();
      if (done || !value) throw new Error("unexpected EOF");
      const merged = new Uint8Array(revPending.length + value.length);
      merged.set(revPending, 0);
      merged.set(value, revPending.length);
      revPending = merged;
    };
    const readRevFrame = async () => {
      while (true) {
        const res = tryDecodeUnmaskedServerFrame(revPending);
        if (res.status === "ok") {
          revPending = revPending.subarray(res.bytesConsumed);
          return res;
        }
        await readRevMore();
      }
    };
    await revPair.clientWriter.write(
      enc.encode(
        [
          "GET /ws HTTP/1.1",
          "Host: 127.0.0.1:31883",
          `Origin: chrome-extension://${extId}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "",
          "",
        ].join("\r\n")
      )
    );
    while (!dec.decode(revPending).includes("\r\n\r\n")) await readRevMore();
    revPending = revPending.subarray(dec.decode(revPending).indexOf("\r\n\r\n") + 4);
    const revHelloFrame = await readRevFrame();
    const revHello = JSON.parse(dec.decode(revHelloFrame.payload)) as Extract<WsHandshakeMessage, { type: "hello" }>;
    const cn = randomBytes(32);
    const cmac = await computeHandshakeMac(
      secretBytes,
      "tsproxy-v1-client-auth",
      cn,
      fromBase64Url(revHello.serverNonce),
      instanceId,
      clientId
    );
    await revPair.clientWriter.write(
      maskClientFrame(
        WS_OPCODE_TEXT,
        enc.encode(
          JSON.stringify({
            type: "auth",
            instanceId,
            clientId,
            label: "Revoked Mid",
            clientNonce: toBase64Url(cn),
            mac: toBase64Url(cmac),
          })
        )
      )
    );
    const revClose = await readRevFrame();
    expect(revClose.opcode).toBe(WS_OPCODE_CLOSE);
    expect(new DataView(revClose.payload.buffer, revClose.payload.byteOffset, 2).getUint16(0, false)).toBe(4003);
    expect(authChecks).toBeGreaterThanOrEqual(1);
    await revDone;

    // 5. Strict TCPServerSocket.stop() unlocks acceptReader before srv.close()
    let acceptStream!: ReadableStream<TCPSocket>;
    let srvClosedWhileLocked = false;
    const origServer = (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
    (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = class {
      opened: Promise<TCPServerSocketOpenInfo>;
      constructor() {
        acceptStream = new ReadableStream<TCPSocket>({ start() {} });
        this.opened = Promise.resolve({ readable: acceptStream, localPort: 61888 });
      }
      async close() {
        srvClosedWhileLocked = acceptStream.locked;
      }
    };
    try {
      const strictSrv = new ReadonlyWsServer(
        extId,
        () => instanceId,
        () => ({
          instanceId,
          label: "Host",
          engineMode: "tailscale",
          backendState: "Running",
          controlUrl: "https://controlplane.tailscale.com",
          magicDnsSuffix: "tail.ts.net",
          searchDomains: [],
          derpHosts: [],
          socksPort: 41234,
          controlPort: 61888,
          selfNode: null,
          peers: [],
          acceptedSubnets: [],
          activeExitNode: null,
          prefs: defaultTailscalePrefs(),
        }),
        {
          authenticateClient: async () => ({ ok: true, secretBytes }),
          onClientConnected: vi.fn(),
          onClientDisconnected: vi.fn(),
        }
      );
      await strictSrv.start(61888, { allowFallback: false });
      expect(acceptStream.locked).toBe(true);
      await strictSrv.stop();
      expect(srvClosedWhileLocked).toBe(false);
    } finally {
      if (origServer === undefined) {
        delete (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
      } else {
        (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = origServer;
      }
    }
  });

  it("closes TCPServerSocket if fallback opened resolves without localPort", async () => {
    const origServer = (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
    let fallbackClosed = false;
    (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = class {
      opened: Promise<TCPServerSocketOpenInfo>;
      constructor(_host: string, opts?: { localPort?: number }) {
        if (opts?.localPort) {
          this.opened = Promise.reject(new Error("port in use"));
        } else {
          this.opened = Promise.resolve({
            readable: new ReadableStream<TCPSocket>({ start() {} }),
            localPort: 0,
          });
        }
      }
      async close() {
        fallbackClosed = true;
      }
    };
    try {
      const srv = new ReadonlyWsServer(
        extId,
        () => instanceId,
        () => ({
          instanceId,
          label: "Host",
          engineMode: "tailscale",
          backendState: "Running",
          controlUrl: "https://controlplane.tailscale.com",
          magicDnsSuffix: "tail.ts.net",
          searchDomains: [],
          derpHosts: [],
          socksPort: 41234,
          controlPort: 61888,
          selfNode: null,
          peers: [],
          acceptedSubnets: [],
          activeExitNode: null,
          prefs: defaultTailscalePrefs(),
        }),
        {
          authenticateClient: async () => ({ ok: true, secretBytes }),
          onClientConnected: vi.fn(),
          onClientDisconnected: vi.fn(),
        }
      );
      await expect(srv.start(61888, { allowFallback: true })).rejects.toThrow(/without localPort/);
      expect(fallbackClosed).toBe(true);
    } finally {
      if (origServer === undefined) {
        delete (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket;
      } else {
        (globalThis as { TCPServerSocket?: unknown }).TCPServerSocket = origServer;
      }
    }
  });
});
