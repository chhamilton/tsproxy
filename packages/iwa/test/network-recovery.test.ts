import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NetworkRecoveryScheduler,
  NetworkRefreshResult,
} from "../src/net/network-recovery.js";

describe("NetworkRecoveryScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces bursty recovery triggers into a single initial refresh and stops settle early once healthy", async () => {
    const calls: { reason: string; forceReset: boolean }[] = [];
    const refresh = vi.fn(async (reason: string, forceReset: boolean): Promise<NetworkRefreshResult> => {
      calls.push({ reason, forceReset });
      return {
        changed: false,
        hasIP: true,
        resetRan: forceReset,
        healthy: true,
      };
    });

    const scheduler = new NetworkRecoveryScheduler({
      refresh,
      isRunning: () => true,
      debounceMs: 250,
      settleDelaysMs: [2500, 6500, 15_000],
      pollIntervalMs: 15_000,
    });

    scheduler.triggerRecovery("online");
    await vi.advanceTimersByTimeAsync(100);
    scheduler.triggerRecovery("connection-change");
    await vi.advanceTimersByTimeAsync(100);
    scheduler.triggerRecovery("wake-jump");

    // Still debouncing
    expect(calls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toEqual([{ reason: "wake-jump", forceReset: true }]);

    // First settle check runs at +2500ms with forceReset=false because reset already ran
    await vi.advanceTimersByTimeAsync(2500);
    expect(calls).toEqual([
      { reason: "wake-jump", forceReset: true },
      { reason: "settle", forceReset: false },
    ]);

    // Healthy & unchanged IP with reset already done -> remaining settle timers cancelled
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(2);

    scheduler.stop();
  });

  it("keeps retrying settle steps with forceReset=true while DHCP has no IP, then stops once reset and healthy", async () => {
    const calls: { reason: string; forceReset: boolean }[] = [];
    let step = 0;
    const refresh = vi.fn(async (reason: string, forceReset: boolean): Promise<NetworkRefreshResult> => {
      calls.push({ reason, forceReset });
      step += 1;
      if (step === 1) {
        return { changed: false, hasIP: false, resetRan: false, healthy: false };
      }
      if (step === 2) {
        return { changed: true, hasIP: true, resetRan: true, healthy: false };
      }
      return { changed: false, hasIP: true, resetRan: false, healthy: true };
    });

    const scheduler = new NetworkRecoveryScheduler({
      refresh,
      isRunning: () => true,
      debounceMs: 200,
      settleDelaysMs: [2500, 6500, 15_000],
      pollIntervalMs: 0,
    });

    scheduler.triggerRecovery("online");
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toEqual([{ reason: "online", forceReset: true }]);

    // +2500ms: still wants forceReset=true because step 1 did not run a reset
    await vi.advanceTimersByTimeAsync(2500);
    expect(calls).toEqual([
      { reason: "online", forceReset: true },
      { reason: "settle", forceReset: true },
    ]);

    // +4000ms (total 6500ms): reset ran in step 2, so forceReset=false now; becomes healthy
    await vi.advanceTimersByTimeAsync(4000);
    expect(calls).toEqual([
      { reason: "online", forceReset: true },
      { reason: "settle", forceReset: true },
      { reason: "settle", forceReset: false },
    ]);

    // No further settle step runs at 15000ms
    await vi.advanceTimersByTimeAsync(15_000);
    expect(calls).toHaveLength(3);

    scheduler.stop();
  });

  it("cancels pending debounce and settle retries on notifyOffline()", async () => {
    const calls: { reason: string; forceReset: boolean }[] = [];
    const refresh = vi.fn(async (reason: string, forceReset: boolean): Promise<NetworkRefreshResult> => {
      calls.push({ reason, forceReset });
      return { changed: false, hasIP: false, resetRan: false, healthy: false };
    });

    const scheduler = new NetworkRecoveryScheduler({
      refresh,
      isRunning: () => true,
      debounceMs: 250,
      settleDelaysMs: [2500, 6500],
      pollIntervalMs: 0,
    });

    scheduler.triggerRecovery("online");
    await vi.advanceTimersByTimeAsync(100);
    scheduler.notifyOffline();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(calls).toEqual([{ reason: "offline", forceReset: false }]);

    // Start a real sequence, then cancel its settle timers with offline
    scheduler.triggerRecovery("resume");
    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toHaveLength(2);
    scheduler.notifyOffline();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toEqual([
      { reason: "offline", forceReset: false },
      { reason: "resume", forceReset: true },
      { reason: "offline", forceReset: false },
    ]);

    scheduler.stop();
  });

  it("runs periodic poll only while isRunning() is true", async () => {
    let running = false;
    const calls: { reason: string; forceReset: boolean }[] = [];
    const refresh = vi.fn(async (reason: string, forceReset: boolean): Promise<NetworkRefreshResult> => {
      calls.push({ reason, forceReset });
      return { changed: false, hasIP: true, resetRan: false, healthy: true };
    });

    const scheduler = new NetworkRecoveryScheduler({
      refresh,
      isRunning: () => running,
      pollIntervalMs: 15_000,
    });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(0);

    running = true;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(calls).toEqual([{ reason: "poll", forceReset: false }]);

    scheduler.stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(1);
  });

  it("triggerImmediate executes immediately and schedules settle follow-up only when unhealthy or missing IP", async () => {
    const calls: { reason: string; forceReset: boolean }[] = [];
    let healthy = true;
    const refresh = vi.fn(async (reason: string, forceReset: boolean): Promise<NetworkRefreshResult> => {
      calls.push({ reason, forceReset });
      return { changed: false, hasIP: true, resetRan: forceReset, healthy };
    });

    const scheduler = new NetworkRecoveryScheduler({
      refresh,
      isRunning: () => true,
      settleDelaysMs: [2500, 6500],
      pollIntervalMs: 0,
    });

    await scheduler.triggerImmediate("rpc-healthy", true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toEqual([{ reason: "rpc-healthy", forceReset: true }]);

    healthy = false;
    await scheduler.triggerImmediate("rpc-unhealthy", true);
    await vi.advanceTimersByTimeAsync(2500);
    expect(calls).toEqual([
      { reason: "rpc-healthy", forceReset: true },
      { reason: "rpc-unhealthy", forceReset: true },
      { reason: "settle", forceReset: false },
    ]);

    scheduler.stop();
  });

  it("triggerImmediate waits for an in-flight poll, returns the queued forced result, and skips settle when healthy", async () => {
    const calls: { reason: string; forceReset: boolean }[] = [];
    let releaseFirst!: (r: NetworkRefreshResult) => void;
    let firstStarted = false;
    const refresh = vi.fn((reason: string, forceReset: boolean) => {
      calls.push({ reason, forceReset });
      if (!firstStarted) {
        firstStarted = true;
        return new Promise<NetworkRefreshResult>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve({
        changed: false,
        hasIP: true,
        resetRan: forceReset,
        healthy: true,
      });
    });

    const scheduler = new NetworkRecoveryScheduler({
      refresh,
      isRunning: () => true,
      settleDelaysMs: [2500],
      pollIntervalMs: 15_000,
    });
    scheduler.start();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(calls).toEqual([{ reason: "poll", forceReset: false }]);

    const wakePromise = scheduler.triggerImmediate("e2e-wake", true);
    let wakeResolved = false;
    void wakePromise.then(() => {
      wakeResolved = true;
    });
    await Promise.resolve();
    expect(wakeResolved).toBe(false);

    releaseFirst({ changed: false, hasIP: true, resetRan: false, healthy: true });
    const res = await wakePromise;
    expect(res).toEqual({
      changed: false,
      hasIP: true,
      resetRan: true,
      healthy: true,
    });
    expect(calls).toEqual([
      { reason: "poll", forceReset: false },
      { reason: "e2e-wake", forceReset: true },
    ]);

    // Healthy + resetRan=true -> no follow-up settle timer scheduled
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(2);
    scheduler.stop();
  });

  it("coalesces multiple overlapping callers with OR-merged forceReset and resolves queued waiters on stop()", async () => {
    const calls: { reason: string; forceReset: boolean }[] = [];
    let release!: (r: NetworkRefreshResult) => void;
    const refresh = vi.fn((reason: string, forceReset: boolean) => {
      calls.push({ reason, forceReset });
      if (calls.length === 1) {
        return new Promise<NetworkRefreshResult>((resolve) => {
          release = resolve;
        });
      }
      return Promise.resolve({ changed: true, hasIP: true, resetRan: forceReset, healthy: true });
    });

    const scheduler = new NetworkRecoveryScheduler({
      refresh,
      isRunning: () => true,
      pollIntervalMs: 0,
    });

    const p1 = scheduler.triggerImmediate("first", false);
    const p2 = scheduler.triggerImmediate("second", true);
    const p3 = scheduler.triggerImmediate("third", false);
    release({ changed: false, hasIP: true, resetRan: false, healthy: true });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual({ changed: false, hasIP: true, resetRan: false, healthy: true });
    expect(r2).toEqual({ changed: true, hasIP: true, resetRan: true, healthy: true });
    expect(r3).toEqual({ changed: true, hasIP: true, resetRan: true, healthy: true });
    expect(calls).toEqual([
      { reason: "first", forceReset: false },
      { reason: "third", forceReset: true },
    ]);

    // Queued offline clears forceReset from an earlier queued online, and queued refresh error resolves null without failing first caller
    const callsErr: { reason: string; forceReset: boolean }[] = [];
    let releaseFirstErr!: (r: NetworkRefreshResult) => void;
    const errScheduler = new NetworkRecoveryScheduler({
      refresh: vi.fn((reason: string, forceReset: boolean) => {
        callsErr.push({ reason, forceReset });
        if (callsErr.length === 1) {
          return new Promise<NetworkRefreshResult>((r) => {
            releaseFirstErr = r;
          });
        }
        return Promise.reject(new Error("boom"));
      }),
      isRunning: () => true,
      pollIntervalMs: 0,
    });
    const f1 = errScheduler.triggerImmediate("first", false);
    const f2 = errScheduler.triggerImmediate("online", true);
    const f3 = errScheduler.triggerImmediate("offline", false);
    releaseFirstErr({ changed: false, hasIP: true, resetRan: false, healthy: true });
    expect(await Promise.all([f1, f2, f3])).toEqual([
      { changed: false, hasIP: true, resetRan: false, healthy: true },
      null,
      null,
    ]);
    expect(callsErr).toEqual([
      { reason: "first", forceReset: false },
      { reason: "offline", forceReset: false },
    ]);
    errScheduler.stop();

    // stop() while queued resolves pending waiter with null
    const calls2: { reason: string; forceReset: boolean }[] = [];
    let release2!: (r: NetworkRefreshResult) => void;
    const s2 = new NetworkRecoveryScheduler({
      refresh: (reason, forceReset) => {
        calls2.push({ reason, forceReset });
        return new Promise<NetworkRefreshResult>((resolve) => {
          release2 = resolve;
        });
      },
      isRunning: () => true,
      pollIntervalMs: 0,
    });
    const active = s2.triggerImmediate("active", true);
    const queued = s2.triggerImmediate("queued", true);
    s2.stop();
    expect(await queued).toBeNull();
    release2({ changed: false, hasIP: true, resetRan: true, healthy: true });
    await active;
    expect(calls2).toEqual([{ reason: "active", forceReset: true }]);
  });

  it("deduplicates redundant notifyOffline() calls while offline refresh is already in flight", async () => {
    const calls: { reason: string; forceReset: boolean }[] = [];
    let release!: (r: NetworkRefreshResult) => void;
    const scheduler = new NetworkRecoveryScheduler({
      refresh: (reason, forceReset) => {
        calls.push({ reason, forceReset });
        return new Promise<NetworkRefreshResult>((resolve) => {
          release = resolve;
        });
      },
      isRunning: () => true,
      pollIntervalMs: 0,
    });

    scheduler.notifyOffline();
    scheduler.notifyOffline();
    release({ changed: false, hasIP: false, resetRan: false, healthy: false });
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual([{ reason: "offline", forceReset: false }]);
    scheduler.stop();
  });

  it("handles non-forced triggerRecovery('visible', false) without settle when healthy and preserves forced flag when coalesced", async () => {
    const calls: { reason: string; forceReset: boolean }[] = [];
    let healthy = true;
    const scheduler = new NetworkRecoveryScheduler({
      refresh: async (reason, forceReset) => {
        calls.push({ reason, forceReset });
        return { changed: false, hasIP: true, resetRan: forceReset, healthy };
      },
      isRunning: () => true,
      debounceMs: 250,
      settleDelaysMs: [2500, 6500],
      pollIntervalMs: 0,
    });

    // Healthy & unchanged -> non-forced refresh, no settle follow-ups
    scheduler.triggerRecovery("visible", false);
    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toEqual([{ reason: "visible", forceReset: false }]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(1);

    // Unhealthy -> non-forced refresh triggers settle retry
    healthy = false;
    scheduler.triggerRecovery("visible", false);
    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toEqual([
      { reason: "visible", forceReset: false },
      { reason: "visible", forceReset: false },
    ]);
    await vi.advanceTimersByTimeAsync(2500);
    expect(calls).toEqual([
      { reason: "visible", forceReset: false },
      { reason: "visible", forceReset: false },
      { reason: "settle", forceReset: true },
    ]);

    // Coalescing visible(false) after connection-change(true) must NOT downgrade forceReset
    calls.length = 0;
    healthy = true;
    scheduler.triggerRecovery("connection-change", true);
    await vi.advanceTimersByTimeAsync(100);
    scheduler.triggerRecovery("visible", false);
    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toEqual([{ reason: "visible", forceReset: true }]);

    scheduler.stop();
  });
});
