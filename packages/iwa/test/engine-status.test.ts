import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  combineErrorMessages,
  resolveBackendState,
  retryPreferredPort,
} from "../src/worker/status-helpers.js";

describe("worker status-helpers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolveBackendState reports Error on post-startup wasmError even when snapshotState is Running", () => {
    expect(
      resolveBackendState({
        snapshotState: "Running",
        wasmError: "WASM runtime exited: crash",
        socksBindError: null,
      })
    ).toBe("Error");

    expect(
      resolveBackendState({
        snapshotState: "Running",
        wasmError: null,
        socksBindError: "SOCKS5 bind failed",
      })
    ).toBe("Error");

    expect(
      resolveBackendState({
        snapshotState: "Running",
        wasmError: null,
        socksBindError: null,
      })
    ).toBe("Running");

    expect(
      resolveBackendState({
        snapshotState: null,
        wasmError: null,
        socksBindError: null,
      })
    ).toBe("Starting");
  });

  it("combineErrorMessages filters empty values and deduplicates", () => {
    expect(combineErrorMessages([null, undefined, ""])).toBeNull();
    expect(combineErrorMessages(["a", null, "b", "a", "", "c"])).toBe("a | b | c");
  });

  it("retryPreferredPort retries strictBind before falling back", async () => {
    let strictCalls = 0;
    const strictBind = vi.fn(async () => {
      strictCalls += 1;
      if (strictCalls < 3) throw new Error("EADDRINUSE");
      return 65022;
    });
    const fallbackBind = vi.fn(async () => 65100);

    const p = retryPreferredPort(5, 100, strictBind, fallbackBind);
    await vi.advanceTimersByTimeAsync(200);
    await expect(p).resolves.toBe(65022);
    expect(strictBind).toHaveBeenCalledTimes(3);
    expect(fallbackBind).not.toHaveBeenCalled();

    const alwaysFail = vi.fn(async () => {
      throw new Error("EADDRINUSE");
    });
    const fallback = vi.fn(async () => 65200);
    const p2 = retryPreferredPort(3, 50, alwaysFail, fallback);
    await vi.advanceTimersByTimeAsync(100);
    await expect(p2).resolves.toBe(65200);
    expect(alwaysFail).toHaveBeenCalledTimes(3);
    expect(fallback).toHaveBeenCalledTimes(1);

    // Without fallbackBind, retries strictBind and rethrows without switching ports
    const strictOnlyFail = vi.fn(async () => {
      throw new Error("EADDRINUSE strict");
    });
    const p3 = retryPreferredPort(3, 50, strictOnlyFail);
    const p3Expect = expect(p3).rejects.toThrow("EADDRINUSE strict");
    await vi.advanceTimersByTimeAsync(100);
    await p3Expect;
    expect(strictOnlyFail).toHaveBeenCalledTimes(3);
  });
});
