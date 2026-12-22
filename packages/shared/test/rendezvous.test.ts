import { describe, expect, it } from "vitest";
import { randomBytes, toBase64Url } from "../src/crypto.js";
import {
  CONTROL_PORT_MAX,
  CONTROL_PORT_MIN,
  INVITE_TTL_MS,
  LEGACY_RENDEZVOUS_SCHEME_V1,
  MAX_RENDEZVOUS_URI_LENGTH,
  RENDEZVOUS_SCHEME,
  decodeRendezvousUri,
  encodeRendezvousUri,
} from "../src/rendezvous.js";

describe("rendezvous codec", () => {
  it("uses control ports within Chromium Direct Sockets permitted range (>= 32768)", () => {
    expect(CONTROL_PORT_MIN).toBeGreaterThanOrEqual(32768);
    expect(CONTROL_PORT_MAX).toBeLessThanOrEqual(65535);
    expect(CONTROL_PORT_MAX).toBeGreaterThan(CONTROL_PORT_MIN);
    expect(INVITE_TTL_MS).toBe(5 * 60 * 1000);
  });

  it("encodes and decodes valid tsproxy://v2/ tokens with seq and exp", () => {
    const now = 1_700_000_000_000;
    const payload = {
      v: 2 as const,
      id: "inst-abc123",
      seq: 1,
      port: 61417,
      secret: toBase64Url(randomBytes(32)),
      exp: now + INVITE_TTL_MS,
      label: "Personal Tailnet",
    };

    const uri = encodeRendezvousUri(payload);
    expect(uri.startsWith(RENDEZVOUS_SCHEME)).toBe(true);
    expect(decodeRendezvousUri(uri, { nowMs: now })).toEqual(payload);
    expect(decodeRendezvousUri(`  ${uri}  `, { nowMs: now + INVITE_TTL_MS })).toEqual(payload);
  });

  it("rejects legacy tsproxy://v1/ URIs with an explicit message", () => {
    const legacy = `${LEGACY_RENDEZVOUS_SCHEME_V1}${toBase64Url(
      new TextEncoder().encode(
        JSON.stringify({
          v: 1,
          id: "inst-abc123",
          cid: "cli-def456",
          port: 61417,
          secret: toBase64Url(randomBytes(32)),
          label: "Legacy",
        })
      )
    )}`;
    expect(() => decodeRendezvousUri(legacy)).toThrow(/legacy tsproxy:\/\/v1\//i);
  });

  it("rejects expired tsproxy://v2/ URIs unless ignoreExpiry is set", () => {
    const now = 1_700_000_000_000;
    const payload = {
      v: 2 as const,
      id: "inst-abc123",
      seq: 2,
      port: 61417,
      secret: toBase64Url(randomBytes(32)),
      exp: now + 1000,
      label: "Personal Tailnet",
    };
    const uri = encodeRendezvousUri(payload);
    expect(() => decodeRendezvousUri(uri, { nowMs: now + 1001 })).toThrow(/expired/i);
    expect(decodeRendezvousUri(uri, { nowMs: now + 1001, ignoreExpiry: true })).toEqual(payload);
  });

  it("rejects malformed scheme, invalid seq/exp, short secret, and out-of-range port", () => {
    const now = 1_700_000_000_000;
    expect(() => decodeRendezvousUri("https://example.com")).toThrow();
    expect(() => decodeRendezvousUri(`${RENDEZVOUS_SCHEME}not-json`)).toThrow();

    const shortSecretPayload = {
      v: 2 as const,
      id: "inst-abc123",
      seq: 1,
      port: 61417,
      secret: toBase64Url(randomBytes(16)),
      exp: now + INVITE_TTL_MS,
      label: "Bad Secret",
    };
    const badUri = `${RENDEZVOUS_SCHEME}${toBase64Url(new TextEncoder().encode(JSON.stringify(shortSecretPayload)))}`;
    expect(() => decodeRendezvousUri(badUri, { nowMs: now })).toThrow(/32 bytes/);

    expect(() =>
      encodeRendezvousUri({
        v: 2,
        id: "inst-abc123",
        seq: 0,
        port: 61417,
        secret: toBase64Url(randomBytes(32)),
        exp: now + INVITE_TTL_MS,
        label: "Bad Seq",
      })
    ).toThrow(/sequence/i);

    expect(() =>
      encodeRendezvousUri({
        v: 2,
        id: "inst-abc123",
        seq: 1,
        port: 61417,
        secret: toBase64Url(randomBytes(32)),
        exp: 0,
        label: "Bad Exp",
      })
    ).toThrow(/expiration/i);

    expect(() =>
      encodeRendezvousUri({
        v: 2,
        id: "inst-abc123",
        seq: 1,
        port: 80,
        secret: toBase64Url(randomBytes(32)),
        exp: now + INVITE_TTL_MS,
        label: "Bad Port",
      })
    ).toThrow(/port/i);

    expect(() =>
      encodeRendezvousUri({
        v: 2,
        id: "inst-abc123",
        seq: 1,
        port: 8080,
        secret: toBase64Url(randomBytes(32)),
        exp: now + INVITE_TTL_MS,
        label: "Low Port",
      })
    ).toThrow(/port/i);

    for (const badId of ["__proto__", "constructor", "prototype", "__local__", "bad id!"]) {
      expect(() =>
        encodeRendezvousUri({
          v: 2,
          id: badId,
          seq: 1,
          port: 61417,
          secret: toBase64Url(randomBytes(32)),
          exp: now + INVITE_TTL_MS,
          label: "Bad ID",
        })
      ).toThrow(/instance id/i);
    }

    const oversized = `${RENDEZVOUS_SCHEME}${"a".repeat(MAX_RENDEZVOUS_URI_LENGTH)}`;
    expect(() => decodeRendezvousUri(oversized, { nowMs: now })).toThrow(/maximum length/i);
  });
});
