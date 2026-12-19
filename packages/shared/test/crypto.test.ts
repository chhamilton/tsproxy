import { describe, expect, it } from "vitest";
import {
  DIR_CLIENT_TO_SERVER,
  DIR_SERVER_TO_CLIENT,
  computeHandshakeMac,
  computePairHandshakeMac,
  decryptJsonFrame,
  deriveSessionKeys,
  encryptJsonFrame,
  randomBytes,
  verifyHandshakeMac,
  verifyPairHandshakeMac,
} from "../src/crypto.js";

describe("shared crypto", () => {
  it("computes and verifies mutual handshake MACs and rejects mismatches", async () => {
    const secret = randomBytes(32);
    const wrongSecret = randomBytes(32);
    const clientNonce = randomBytes(32);
    const serverNonce = randomBytes(32);

    const mac = await computeHandshakeMac(
      secret,
      "tsproxy-v1-client-auth",
      clientNonce,
      serverNonce,
      "inst-1",
      "client-1"
    );

    expect(
      await verifyHandshakeMac(
        secret,
        "tsproxy-v1-client-auth",
        clientNonce,
        serverNonce,
        "inst-1",
        "client-1",
        mac
      )
    ).toBe(true);

    expect(
      await verifyHandshakeMac(
        wrongSecret,
        "tsproxy-v1-client-auth",
        clientNonce,
        serverNonce,
        "inst-1",
        "client-1",
        mac
      )
    ).toBe(false);

    expect(
      await verifyHandshakeMac(
        secret,
        "tsproxy-v1-client-auth",
        clientNonce,
        serverNonce,
        "inst-2",
        "client-1",
        mac
      )
    ).toBe(false);

    expect(
      await verifyHandshakeMac(
        secret,
        "tsproxy-v1-client-auth",
        clientNonce,
        serverNonce,
        "inst-1",
        "client-2",
        mac
      )
    ).toBe(false);
  });

  it("derives directional AES-256-GCM keys and enforces strict monotonic sequences", async () => {
    const secret = randomBytes(32);
    const clientNonce = randomBytes(32);
    const serverNonce = randomBytes(32);

    const { c2sKey, s2cKey } = await deriveSessionKeys(secret, clientNonce, serverNonce);

    const frame0 = await encryptJsonFrame(c2sKey, DIR_CLIENT_TO_SERVER, 0, { type: "control.ping", ts: 123 });
    expect(await decryptJsonFrame(c2sKey, DIR_CLIENT_TO_SERVER, 0, frame0)).toEqual({
      type: "control.ping",
      ts: 123,
    });

    // Replay or wrong sequence rejected
    await expect(decryptJsonFrame(c2sKey, DIR_CLIENT_TO_SERVER, 1, frame0)).rejects.toThrow(/sequence/i);

    // Wrong direction rejected (AAD mismatch)
    await expect(decryptJsonFrame(s2cKey, DIR_SERVER_TO_CLIENT, 0, frame0)).rejects.toThrow();

    // Tampered ciphertext rejected
    const tampered = new Uint8Array(frame0);
    tampered[tampered.length - 1] ^= 0xff;
    await expect(decryptJsonFrame(c2sKey, DIR_CLIENT_TO_SERVER, 0, tampered)).rejects.toThrow();
  });

  it("computes and verifies pairing handshake MACs bound to seq, exp, instanceId, and label", async () => {
    const secret = randomBytes(32);
    const wrongSecret = randomBytes(32);
    const clientNonce = randomBytes(32);
    const serverNonce = randomBytes(32);
    const exp = 1_700_000_300_000;

    const mac = await computePairHandshakeMac(
      secret,
      "tsproxy-v2-pair-client",
      clientNonce,
      serverNonce,
      "inst-1",
      7,
      exp
    );

    expect(
      await verifyPairHandshakeMac(
        secret,
        "tsproxy-v2-pair-client",
        clientNonce,
        serverNonce,
        "inst-1",
        7,
        exp,
        mac
      )
    ).toBe(true);

    expect(
      await verifyPairHandshakeMac(
        wrongSecret,
        "tsproxy-v2-pair-client",
        clientNonce,
        serverNonce,
        "inst-1",
        7,
        exp,
        mac
      )
    ).toBe(false);

    expect(
      await verifyPairHandshakeMac(
        secret,
        "tsproxy-v2-pair-client",
        clientNonce,
        serverNonce,
        "inst-1",
        8,
        exp,
        mac
      )
    ).toBe(false);

    expect(
      await verifyPairHandshakeMac(
        secret,
        "tsproxy-v2-pair-client",
        clientNonce,
        serverNonce,
        "inst-1",
        7,
        exp + 1,
        mac
      )
    ).toBe(false);

    expect(
      await verifyPairHandshakeMac(
        secret,
        "tsproxy-v2-pair-client",
        clientNonce,
        serverNonce,
        "inst-2",
        7,
        exp,
        mac
      )
    ).toBe(false);

    // Domain separation vs computeHandshakeMac
    expect(
      await verifyHandshakeMac(
        secret,
        "tsproxy-v2-pair-client",
        clientNonce,
        serverNonce,
        "inst-1",
        "7",
        mac
      )
    ).toBe(false);
  });
});
