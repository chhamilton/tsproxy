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
});
