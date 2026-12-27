import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  INVITE_TTL_MS,
  computeHandshakeMac,
  computePairHandshakeMac,
  decodeRendezvousUri,
  fromBase64Url,
  randomBytes,
  toBase64Url,
} from "@tsproxy/shared";
import { IwaStateStore } from "../src/storage/state.js";

class MemoryObjectStore {
  constructor(private readonly data: Map<string, unknown>) {}

  get(key: string) {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      req.result = this.data.has(key) ? structuredClone(this.data.get(key)) : undefined;
      if (typeof req.onsuccess === "function") (req.onsuccess as () => void)();
    });
    return req;
  }

  put(value: unknown, key: string) {
    this.data.set(key, structuredClone(value));
    const req: Record<string, unknown> = {
      result: key,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      if (typeof req.onsuccess === "function") (req.onsuccess as () => void)();
    });
    return req;
  }

  openCursor() {
    const entries = [...this.data.entries()];
    let idx = 0;
    const req: Record<string, unknown> = {
      result: null,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    const emitNext = () => {
      if (idx >= entries.length) {
        req.result = null;
      } else {
        const [key, value] = entries[idx]!;
        idx += 1;
        req.result = {
          key,
          value: structuredClone(value),
          continue: () => queueMicrotask(emitNext),
        };
      }
      if (typeof req.onsuccess === "function") (req.onsuccess as () => void)();
    };
    queueMicrotask(emitNext);
    return req;
  }
}

function createMemoryIndexedDb() {
  const dbs = new Map<string, Map<string, Map<string, unknown>>>();

  const api = {
    open(name: string) {
      const req: Record<string, unknown> = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      queueMicrotask(() => {
        let stores = dbs.get(name);
        const created = !stores;
        if (!stores) {
          stores = new Map();
          dbs.set(name, stores);
        }
        const db = {
          objectStoreNames: {
            contains: (storeName: string) => stores!.has(storeName),
          },
          createObjectStore: (storeName: string) => {
            if (!stores!.has(storeName)) {
              stores!.set(storeName, new Map());
            }
          },
          transaction: (storeName: string) => {
            const storeData = stores!.get(storeName)!;
            const tx: Record<string, unknown> = {
              error: null,
              oncomplete: null,
              onerror: null,
              objectStore: () => new MemoryObjectStore(storeData),
            };
            queueMicrotask(() => {
              queueMicrotask(() => {
                if (typeof tx.oncomplete === "function") (tx.oncomplete as () => void)();
              });
            });
            return tx;
          },
        };
        req.result = db;
        if (created && typeof req.onupgradeneeded === "function") {
          (req.onupgradeneeded as () => void)();
        }
        if (typeof req.onsuccess === "function") {
          (req.onsuccess as () => void)();
        }
      });
      return req;
    },
  };

  return { api, dbs };
}

describe("IwaStateStore single-use invites", () => {
  let origIndexedDb: unknown;
  let memDb: ReturnType<typeof createMemoryIndexedDb>;

  beforeEach(() => {
    origIndexedDb = (globalThis as unknown as { indexedDB?: unknown }).indexedDB;
    memDb = createMemoryIndexedDb();
    (globalThis as unknown as { indexedDB?: unknown }).indexedDB = memDb.api;
  });

  afterEach(() => {
    (globalThis as unknown as { indexedDB?: unknown }).indexedDB = origIndexedDb;
  });

  it("starts idle with no active invite and mints sequential 5-min invites on demand", async () => {
    const store = new IwaStateStore();
    const st = await store.init();
    expect(st.pendingInvite).toBeNull();
    expect(st.nextInviteSeq).toBe(1);
    expect(store.getPendingInviteStatus()).toBeNull();

    const now = 1_700_000_000_000;
    const inv = await store.createInvite(now);
    expect(inv.seq).toBe(1);
    expect(inv.createdAt).toBe(now);
    expect(inv.expiresAt).toBe(now + INVITE_TTL_MS);

    const decoded = decodeRendezvousUri(inv.uri, { nowMs: now });
    expect(decoded.v).toBe(2);
    expect(decoded.seq).toBe(1);
    expect(decoded.exp).toBe(now + INVITE_TTL_MS);
    expect(decoded.id).toBe(st.instanceId);

    // Reading unused invite leaves it active
    expect(store.getPendingInviteStatus(now + 10_000)?.seq).toBe(1);
    expect(store.getPendingInviteStatus(now + 20_000)?.uri).toBe(inv.uri);
  });

  it("exchanges invite for fresh client credentials, blocks reuse, and blocks double-claim races", async () => {
    const store = new IwaStateStore();
    const st = await store.init();
    const now = 1_700_000_000_000;
    const inv = await store.createInvite(now);
    const decoded = decodeRendezvousUri(inv.uri, { nowMs: now });
    const inviteSecretBytes = fromBase64Url(decoded.secret);

    const makePairReq = async (label: string) => {
      const clientNonce = randomBytes(32);
      const serverNonce = randomBytes(32);
      const macBytes = await computePairHandshakeMac(
        inviteSecretBytes,
        "tsproxy-v2-pair-client",
        clientNonce,
        serverNonce,
        st.instanceId,
        decoded.seq,
        decoded.exp
      );
      return {
        inviteSeq: decoded.seq,
        expiresAt: decoded.exp,
        label,
        clientNonce,
        serverNonce,
        macBytes,
        now: now + 1000,
      };
    };

    const reqA = await makePairReq("Profile A");
    const reqB = await makePairReq("Profile B");
    const [resA, resB] = await Promise.all([
      store.authenticatePair(reqA),
      store.authenticatePair(reqB),
    ]);

    const winners = [resA, resB].filter((r) => r.ok);
    const losers = [resA, resB].filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const winner = winners[0] as Extract<typeof resA, { ok: true }>;
    const loser = losers[0] as Extract<typeof resA, { ok: false }>;

    expect(winner.clientSecret).not.toBe(decoded.secret);
    expect(loser.reason).toMatch(/no longer valid/i);
    expect(store.getPendingInviteStatus(now + 2000)).toBeNull();

    // Subsequent sequential reuse also fails with "no longer valid"
    const reuse = await store.authenticatePair(await makePairReq("Profile C"));
    expect(reuse.ok).toBe(false);
    if (!reuse.ok) {
      expect(reuse.reason).toMatch(/no longer valid/i);
    }

    // Paired client succeeds with minted clientSecret, fails with old inviteSecret
    const cNonce = randomBytes(32);
    const sNonce = randomBytes(32);
    const goodMac = await computeHandshakeMac(
      fromBase64Url(winner.clientSecret),
      "tsproxy-v1-client-auth",
      cNonce,
      sNonce,
      st.instanceId,
      winner.clientId
    );
    const authOk = await store.authenticateClient({
      clientId: winner.clientId,
      label: "Updated Label",
      clientNonce: cNonce,
      serverNonce: sNonce,
      macBytes: goodMac,
    });
    expect(authOk.ok).toBe(true);

    const badMac = await computeHandshakeMac(
      inviteSecretBytes,
      "tsproxy-v1-client-auth",
      cNonce,
      sNonce,
      st.instanceId,
      winner.clientId
    );
    const authWrongSecret = await store.authenticateClient({
      clientId: winner.clientId,
      label: "Updated Label",
      clientNonce: cNonce,
      serverNonce: sNonce,
      macBytes: badMac,
    });
    expect(authWrongSecret.ok).toBe(false);

    // Revoking client returns explicit revocation message
    expect(await store.revokeClient(winner.clientId)).toBe(true);
    const authRevoked = await store.authenticateClient({
      clientId: winner.clientId,
      label: "Updated Label",
      clientNonce: cNonce,
      serverNonce: sNonce,
      macBytes: goodMac,
    });
    expect(authRevoked.ok).toBe(false);
    if (!authRevoked.ok) {
      expect(authRevoked.reason).toMatch(/revoked/i);
    }
  });

  it("enforces server-side expiration, preserves invite on HMAC mismatch, and supersedes on new invite", async () => {
    const store = new IwaStateStore();
    const st = await store.init();
    const now = 1_700_000_000_000;

    // 1. Bad HMAC and tampered expiresAt do NOT consume active invite
    const inv1 = await store.createInvite(now);
    const d1 = decodeRendezvousUri(inv1.uri, { nowMs: now });
    const badSecretRes = await store.authenticatePair({
      inviteSeq: d1.seq,
      expiresAt: d1.exp,
      label: "Attacker",
      clientNonce: randomBytes(32),
      serverNonce: randomBytes(32),
      macBytes: randomBytes(32),
      now,
    });
    expect(badSecretRes.ok).toBe(false);
    if (!badSecretRes.ok) expect(badSecretRes.reason).toMatch(/HMAC mismatch/i);
    expect(store.getPendingInviteStatus(now)?.seq).toBe(1);

    const tamperedExpMac = await computePairHandshakeMac(
      fromBase64Url(d1.secret),
      "tsproxy-v2-pair-client",
      randomBytes(32),
      randomBytes(32),
      st.instanceId,
      d1.seq,
      d1.exp + 999999
    );
    const tamperedExpRes = await store.authenticatePair({
      inviteSeq: d1.seq,
      expiresAt: d1.exp + 999999,
      label: "Attacker",
      clientNonce: randomBytes(32),
      serverNonce: randomBytes(32),
      macBytes: tamperedExpMac,
      now,
    });
    expect(tamperedExpRes.ok).toBe(false);
    expect(store.getPendingInviteStatus(now)?.seq).toBe(1);

    // 2. Superseding invite #1 with invite #2 invalidates invite #1
    const inv2 = await store.createInvite(now + 1000);
    expect(inv2.seq).toBe(2);
    const stale1 = await store.authenticatePair({
      inviteSeq: d1.seq,
      expiresAt: d1.exp,
      label: "Old",
      clientNonce: randomBytes(32),
      serverNonce: randomBytes(32),
      macBytes: randomBytes(32),
      now: now + 2000,
    });
    expect(stale1.ok).toBe(false);
    if (!stale1.ok) expect(stale1.reason).toMatch(/no longer valid/i);

    // 3. Expired invite #2 fails with "expired" and clears pendingInvite
    const d2 = decodeRendezvousUri(inv2.uri, { nowMs: now + 1000 });
    const expiredRes = await store.authenticatePair({
      inviteSeq: d2.seq,
      expiresAt: d2.exp,
      label: "Late",
      clientNonce: randomBytes(32),
      serverNonce: randomBytes(32),
      macBytes: randomBytes(32),
      now: d2.exp + 1,
    });
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) expect(expiredRes.reason).toMatch(/expired/i);
    expect(store.getPendingInviteStatus(d2.exp + 1)).toBeNull();

    // 4. Subsequent check for expired seq still reports expired
    const expiredAgain = await store.authenticatePair({
      inviteSeq: d2.seq,
      expiresAt: d2.exp,
      label: "Late",
      clientNonce: randomBytes(32),
      serverNonce: randomBytes(32),
      macBytes: randomBytes(32),
      now: d2.exp + 5000,
    });
    expect(expiredAgain.ok).toBe(false);
    if (!expiredAgain.ok) expect(expiredAgain.reason).toMatch(/expired/i);

    // 5. revokeAllClients clears active unclaimed invite
    await store.createInvite(d2.exp + 6000);
    expect(store.getPendingInviteStatus(d2.exp + 6000)).not.toBeNull();
    await store.revokeAllClients();
    expect(store.getPendingInviteStatus(d2.exp + 6000)).toBeNull();
  });

  it("migrates legacy v1 persisted state and reloads pendingInvite=null without wiping clients", async () => {
    const kvStore = new Map<string, unknown>();
    const tsStore = new Map<string, unknown>();
    const existingClientSecret = toBase64Url(randomBytes(32));
    kvStore.set("engine_state", {
      instanceId: "legacy-inst-001",
      label: "Legacy Tailnet",
      controlPort: 62001,
      prefs: {
        controlUrl: "",
        exitNodeId: null,
        acceptRoutes: true,
        acceptDns: true,
        shieldsUp: false,
        hostname: "",
      },
      sshRelay: { enabled: false, port: 62002 },
      lastProxyMode: "default",
      clients: {
        "existing-client-1": {
          clientId: "existing-client-1",
          label: "Existing Corp",
          secret: existingClientSecret,
          createdAt: 100,
          lastSeenAt: 200,
        },
      },
      // Legacy v1 pendingInvite format without seq/expiresAt
      pendingInvite: {
        clientId: "legacy-invite-cid",
        secret: toBase64Url(randomBytes(32)),
      },
    });
    memDb.dbs.set(
      "tsproxy-iwa-v1",
      new Map([
        ["kv", kvStore],
        ["ts_state", tsStore],
      ])
    );

    const store1 = new IwaStateStore();
    const migrated = await store1.init();
    expect(migrated.instanceId).toBe("legacy-inst-001");
    expect(migrated.pendingInvite).toBeNull();
    expect(migrated.nextInviteSeq).toBe(1);
    expect(migrated.clients["existing-client-1"]?.secret).toBe(existingClientSecret);

    // Reloading again with pendingInvite === null must NOT reset instanceId or clients
    const store2 = new IwaStateStore();
    const reloaded = await store2.init();
    expect(reloaded.instanceId).toBe("legacy-inst-001");
    expect(reloaded.pendingInvite).toBeNull();
    expect(reloaded.clients["existing-client-1"]?.secret).toBe(existingClientSecret);
  });

  it("requests persistent storage during init and reports then clears IndexedDB write errors", async () => {
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const persistMock = vi.fn(async () => true);
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { storage: { persist: persistMock } },
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onErr = vi.fn();

    try {
      const store = new IwaStateStore({ onStorageErrorChange: onErr });
      await store.init();
      expect(persistMock).toHaveBeenCalledTimes(1);
      expect(store.isStoragePersisted()).toBe(true);

      // Inject a one-shot write failure on ts_state put
      const tsMap = memDb.dbs.get("tsproxy-iwa-v1")!.get("ts_state")!;
      const origSet = tsMap.set.bind(tsMap);
      let failOnce = true;
      tsMap.set = (key: string, val: unknown) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("QuotaExceededError");
        }
        return origSet(key, val);
      };

      store.setTailscaleState("k1", "aa");
      await store.flushTailscaleState();
      expect(store.getLastWriteError()).toContain("QuotaExceededError");
      expect(onErr).toHaveBeenLastCalledWith(expect.stringContaining("QuotaExceededError"));
      expect(errSpy).toHaveBeenCalled();

      // Subsequent write succeeds, keeps queue alive, and clears lastWriteError
      store.setTailscaleState("k2", "bb");
      await store.flushTailscaleState();
      expect(store.getLastWriteError()).toBeNull();
      expect(onErr).toHaveBeenLastCalledWith(null);
      expect(tsMap.get("k2")).toBe("bb");
    } finally {
      errSpy.mockRestore();
      if (origNav) {
        Object.defineProperty(globalThis, "navigator", origNav);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  });

  it("rejects invalid controlUrl schemes in updatePrefs and ignores prototype-key clientIds", async () => {
    const store = new IwaStateStore();
    await store.init();

    await expect(store.updatePrefs({ controlUrl: "javascript:alert(1)" })).rejects.toThrow(
      /http:\/\/|https:\/\//
    );
    await expect(store.updatePrefs({ controlUrl: "ftp://example.com" })).rejects.toThrow(
      /http:\/\/|https:\/\//
    );
    await expect(store.updatePrefs({ controlUrl: "not-a-url" })).rejects.toThrow(
      /http:\/\/|https:\/\//
    );
    const okPrefs = await store.updatePrefs({ controlUrl: "https://hs.example.org" });
    expect(okPrefs.controlUrl).toBe("https://hs.example.org");

    for (const protoKey of ["toString", "constructor", "__proto__"]) {
      expect(await store.revokeClient(protoKey)).toBe(false);
      const auth = await store.authenticateClient({
        clientId: protoKey,
        label: "Bad",
        clientNonce: randomBytes(32),
        serverNonce: randomBytes(32),
        macBytes: randomBytes(32),
      });
      expect(auth).toEqual({ ok: false, reason: "This client was revoked by the host profile." });
    }
  });

  it("serializes createInvite, revokeAllClients, revokeClient, and auth ops under authLock", async () => {
    const store = new IwaStateStore();
    const st = await store.init();
    const now = Date.now();
    const inv1 = await store.createInvite(now);
    const d1 = decodeRendezvousUri(inv1.uri, { nowMs: now });
    const cNonce = randomBytes(32);
    const sNonce = randomBytes(32);
    const pairMac = await computePairHandshakeMac(
      fromBase64Url(d1.secret),
      "tsproxy-v2-pair-client",
      cNonce,
      sNonce,
      st.instanceId,
      d1.seq,
      d1.exp
    );

    // Queue authenticatePair followed immediately by createInvite -> inv2 must NOT be clobbered
    const [pairRes, inv2] = await Promise.all([
      store.authenticatePair({
        inviteSeq: d1.seq,
        expiresAt: d1.exp,
        label: "Client 1",
        clientNonce: cNonce,
        serverNonce: sNonce,
        macBytes: pairMac,
        now,
      }),
      store.createInvite(now + 10),
    ]);
    expect(pairRes.ok).toBe(true);
    expect(store.getPendingInviteStatus(now + 10)?.seq).toBe(inv2.seq);
    if (!pairRes.ok) return;
    expect(store.isClientAuthorized(pairRes.clientId)).toBe(true);

    // Concurrent authenticateClient followed immediately by revokeClient -> client is revoked
    const authMac = await computeHandshakeMac(
      fromBase64Url(pairRes.clientSecret),
      "tsproxy-v1-client-auth",
      cNonce,
      sNonce,
      st.instanceId,
      pairRes.clientId
    );
    const [, removed] = await Promise.all([
      store.authenticateClient({
        clientId: pairRes.clientId,
        label: "Updated",
        clientNonce: cNonce,
        serverNonce: sNonce,
        macBytes: authMac,
      }),
      store.revokeClient(pairRes.clientId),
    ]);
    expect(removed).toBe(true);
    expect(store.isClientAuthorized(pairRes.clientId)).toBe(false);

    // revokeAllClients clears everything cleanly
    await store.revokeAllClients();
    expect(store.getPendingInviteStatus(now + 10)).toBeNull();
  });

  it("normalizes legacy sshRelay state and preserves local customPort overrides independently of defaultPort", async () => {
    // Seed legacy persisted state lacking defaultPort / customPort
    const first = new IwaStateStore();
    const initial = await first.init();
    const kv = memDb.dbs.get("tsproxy-iwa-v1")!.get("kv")!;
    kv.set("engine_state", {
      ...initial,
      sshRelay: { enabled: true, port: 64123 },
    });

    const reloaded = new IwaStateStore();
    const st = await reloaded.init();
    expect(st.sshRelay).toEqual({
      enabled: true,
      port: 64123,
      defaultPort: 64123,
      customPort: null,
    });

    // Updating derived defaultPort updates effective port when no local override is set
    const afterDerived = await reloaded.updateSshRelayConfig({ defaultPort: 62417 });
    expect(afterDerived).toEqual({
      enabled: true,
      port: 62417,
      defaultPort: 62417,
      customPort: null,
    });

    // Setting a local custom override keeps defaultPort intact
    const afterCustom = await reloaded.updateSshRelayConfig({ customPort: 63999 });
    expect(afterCustom).toEqual({
      enabled: true,
      port: 63999,
      defaultPort: 62417,
      customPort: 63999,
    });

    // Updating defaultPort later does NOT overwrite active local customPort
    const afterDerived2 = await reloaded.updateSshRelayConfig({ defaultPort: 62888 });
    expect(afterDerived2).toEqual({
      enabled: true,
      port: 63999,
      defaultPort: 62888,
      customPort: 63999,
    });

    // Clearing customPort reverts effective port to defaultPort
    const afterClear = await reloaded.updateSshRelayConfig({ customPort: null });
    expect(afterClear).toEqual({
      enabled: true,
      port: 62888,
      defaultPort: 62888,
      customPort: null,
    });
  });
});
