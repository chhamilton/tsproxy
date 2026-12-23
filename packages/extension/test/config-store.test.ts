import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CONFIG,
  persistSessionKey,
  sanitizePersistedConfig,
} from "../src/background/config-store.js";

describe("config-store", () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;

  afterEach(() => {
    if (originalChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      (globalThis as { chrome?: unknown }).chrome = originalChrome;
    }
  });

  it("returns default config for null, undefined, primitives, and arrays", () => {
    for (const bad of [null, undefined, "str", 123, []]) {
      const cfg = sanitizePersistedConfig(bad);
      expect(cfg).toEqual({ ...DEFAULT_CONFIG, remoteEngines: {} });
      expect(cfg.remoteEngines).not.toBe(DEFAULT_CONFIG.remoteEngines);
    }
  });

  it("strips prototype-pollution, __local__, mismatched-id, and invalid remoteEngine entries", () => {
    const validRemote = {
      id: "remote-1",
      label: "Work",
      port: 49999,
      clientId: "cid-1",
      secret: "sec-1",
    };
    const raw: Record<string, unknown> = {
      proxyMode: "tailnet",
      profileLabel: "Personal",
      remoteEngines: Object.assign(Object.create(null), {
        __local__: { id: "__local__", label: "Bad", port: 49999, clientId: "", secret: "" },
        __proto__: { id: "__proto__", label: "Bad", port: 49999, clientId: "", secret: "" },
        constructor: { id: "constructor", label: "Bad", port: 49999, clientId: "", secret: "" },
        prototype: { id: "prototype", label: "Bad", port: 49999, clientId: "", secret: "" },
        mismatched: { id: "other", label: "Bad", port: 49999, clientId: "", secret: "" },
        arrEntry: [],
        nullEntry: null,
        "remote-1": validRemote,
      }),
    };

    const cfg = sanitizePersistedConfig(raw);
    expect(cfg.proxyMode).toBe("tailnet");
    expect(cfg.profileLabel).toBe("Personal");
    expect(Object.keys(cfg.remoteEngines)).toEqual(["remote-1"]);
    expect(cfg.remoteEngines["remote-1"]).toEqual(validRemote);
  });

  it("persistSessionKey handles set, remove on null/undefined, missing storage, rejections, and throws", async () => {
    // Missing chrome.storage.session is a no-op
    delete (globalThis as { chrome?: unknown }).chrome;
    expect(() => persistSessionKey("k", "v")).not.toThrow();

    const set = vi.fn(async () => {});
    const remove = vi.fn(async () => {});
    (globalThis as { chrome?: unknown }).chrome = {
      storage: { session: { set, remove } },
    };

    persistSessionKey("alpha", [1, 2]);
    expect(set).toHaveBeenCalledWith({ alpha: [1, 2] });
    persistSessionKey("alpha", null);
    expect(remove).toHaveBeenCalledWith(["alpha"]);
    persistSessionKey("beta", undefined);
    expect(remove).toHaveBeenCalledWith(["beta"]);

    // Rejected promises are swallowed safely
    set.mockRejectedValueOnce(new Error("quota"));
    remove.mockRejectedValueOnce(new Error("quota"));
    expect(() => persistSessionKey("alpha", "v")).not.toThrow();
    expect(() => persistSessionKey("alpha", null)).not.toThrow();
    await Promise.resolve();

    // Synchronous throws are swallowed safely
    set.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    expect(() => persistSessionKey("alpha", "v")).not.toThrow();
  });
});
