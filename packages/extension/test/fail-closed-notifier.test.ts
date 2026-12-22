import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAIL_CLOSED_NOTIF_ID } from "../src/background/fail-closed-manager.js";
import {
  FailClosedNotificationContext,
  FailClosedNotifier,
  deriveFailClosedNotification,
} from "../src/background/fail-closed-notifier.js";

function makeCtx(
  overrides: Partial<FailClosedNotificationContext> = {}
): FailClosedNotificationContext {
  return {
    alert: {
      active: true,
      reason: "Engine lost",
      targetMode: "tailnet",
      at: 100_000,
    },
    hasLocalEngine: true,
    localEnginePaused: false,
    anyEngineStarting: false,
    startupDeferred: false,
    startupRecoveryPending: false,
    autoRestart: null,
    remoteReconnecting: false,
    nowMs: 100_000,
    ...overrides,
  };
}

function installNotificationMock() {
  const notifCreate = vi.fn();
  const notifClear = vi.fn();
  (globalThis as { chrome?: unknown }).chrome = {
    notifications: {
      create: notifCreate,
      clear: notifClear,
    },
  };
  return { notifCreate, notifClear };
}

describe("deriveFailClosedNotification", () => {
  it("returns none when alert is inactive or null", () => {
    expect(deriveFailClosedNotification(makeCtx({ alert: null }))).toEqual({ kind: "none" });
    expect(
      deriveFailClosedNotification(
        makeCtx({
          alert: { active: false, reason: "x", targetMode: "tailnet", at: 1 },
        })
      )
    ).toEqual({ kind: "none" });
  });

  it("returns hold while startupDeferred is true", () => {
    expect(
      deriveFailClosedNotification(
        makeCtx({
          startupDeferred: true,
          localEnginePaused: true,
          autoRestart: { status: "exhausted", attempt: 3, maxAttempts: 3, retryAt: null },
        })
      )
    ).toEqual({ kind: "hold" });
  });

  it("returns immediate Start Engine spec when local engine is paused", () => {
    const single = deriveFailClosedNotification(makeCtx({ localEnginePaused: true }));
    expect(single.kind).toBe("immediate");
    if (single.kind === "immediate") {
      expect(single.spec.primaryAction).toBe("start");
      expect(single.spec.hasLocalEngine).toBe(true);
      expect(single.spec.message).toContain("Active engine is paused");
    }

    const combined = deriveFailClosedNotification(
      makeCtx({
        localEnginePaused: true,
        alert: { active: true, reason: "Active engine paused", targetMode: "combined", at: 1 },
      })
    );
    expect(combined.kind).toBe("immediate");
    if (combined.kind === "immediate") {
      expect(combined.spec.primaryAction).toBe("start");
      expect(combined.spec.message).toContain("local engine is paused");
    }
  });

  it("maps autoRestart states across attempts #1-#2, #3 scheduled/relaunching, and exhausted", () => {
    for (const attempt of [1, 2]) {
      for (const status of ["scheduled", "relaunching"] as const) {
        const plan = deriveFailClosedNotification(
          makeCtx({
            autoRestart: { status, attempt, maxAttempts: 3, retryAt: 104_000 },
          })
        );
        expect(plan.kind).toBe("grace");
      }
    }

    const attempt3Scheduled = deriveFailClosedNotification(
      makeCtx({
        autoRestart: { status: "scheduled", attempt: 3, maxAttempts: 3, retryAt: 110_000 },
        nowMs: 100_000,
      })
    );
    expect(attempt3Scheduled.kind).toBe("immediate");
    if (attempt3Scheduled.kind === "immediate") {
      expect(attempt3Scheduled.spec.message).toContain(
        "Retrying automatically in 10s (attempt 3 of 3)"
      );
    }

    const attempt3Relaunching = deriveFailClosedNotification(
      makeCtx({
        autoRestart: { status: "relaunching", attempt: 3, maxAttempts: 3, retryAt: null },
      })
    );
    expect(attempt3Relaunching.kind).toBe("immediate");
    if (attempt3Relaunching.kind === "immediate") {
      expect(attempt3Relaunching.spec.message).toContain(
        "Relaunching engine automatically (attempt 3 of 3)"
      );
    }

    const exhausted = deriveFailClosedNotification(
      makeCtx({
        autoRestart: { status: "exhausted", attempt: 3, maxAttempts: 3, retryAt: null },
      })
    );
    expect(exhausted.kind).toBe("immediate");
    if (exhausted.kind === "immediate") {
      expect(exhausted.spec.message).toContain("Automatic recovery paused after 3 crashes");
    }
  });

  it("returns grace for startupRecoveryPending, anyEngineStarting, and remoteReconnecting", () => {
    expect(deriveFailClosedNotification(makeCtx({ startupRecoveryPending: true })).kind).toBe(
      "grace"
    );
    expect(deriveFailClosedNotification(makeCtx({ anyEngineStarting: true })).kind).toBe("grace");
    expect(deriveFailClosedNotification(makeCtx({ remoteReconnecting: true })).kind).toBe("grace");
  });

  it("returns immediate default spec for local vs remote-only fallback", () => {
    const local = deriveFailClosedNotification(makeCtx({ hasLocalEngine: true }));
    expect(local.kind).toBe("immediate");
    if (local.kind === "immediate") {
      expect(local.spec.primaryAction).toBe("relaunch");
      expect(local.spec.hasLocalEngine).toBe(true);
    }

    const remote = deriveFailClosedNotification(makeCtx({ hasLocalEngine: false }));
    expect(remote.kind).toBe("immediate");
    if (remote.kind === "immediate") {
      expect(remote.spec.primaryAction).toBeNull();
      expect(remote.spec.hasLocalEngine).toBe(false);
    }
  });
});

describe("FailClosedNotifier", () => {
  let mock: ReturnType<typeof installNotificationMock>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    mock = installNotificationMock();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("suppresses toast on none -> grace -> none before 12s and fires once if unrecovered", async () => {
    const notifier = new FailClosedNotifier();
    const spec = { message: "Lost", primaryAction: "relaunch" as const, hasLocalEngine: true };

    notifier.sync({ kind: "grace", graceMs: 12_000, alertAt: 100_000, spec });
    await vi.advanceTimersByTimeAsync(11_999);
    expect(mock.notifCreate).not.toHaveBeenCalled();

    notifier.sync({ kind: "none" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(mock.notifCreate).not.toHaveBeenCalled();
    expect(mock.notifClear).toHaveBeenCalledWith(FAIL_CLOSED_NOTIF_ID);

    mock.notifCreate.mockClear();
    notifier.sync({ kind: "grace", graceMs: 12_000, alertAt: 120_000, spec });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(mock.notifCreate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(mock.notifCreate).toHaveBeenCalledTimes(1);
  });

  it("starts a fresh 12s grace window on hold -> grace even when alertAt is stale", async () => {
    const notifier = new FailClosedNotifier();
    const spec = { message: "Boot", primaryAction: "relaunch" as const, hasLocalEngine: true };

    notifier.sync({ kind: "hold" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.notifCreate).not.toHaveBeenCalled();

    notifier.sync({ kind: "grace", graceMs: 12_000, alertAt: 100_000, spec });
    await vi.advanceTimersByTimeAsync(11_999);
    expect(mock.notifCreate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mock.notifCreate).toHaveBeenCalledTimes(1);
  });

  it("cancels an in-flight grace timer on grace -> hold", async () => {
    const notifier = new FailClosedNotifier();
    const spec = { message: "Wait", primaryAction: "relaunch" as const, hasLocalEngine: true };

    notifier.sync({ kind: "grace", graceMs: 12_000, alertAt: 100_000, spec });
    await vi.advanceTimersByTimeAsync(5_000);
    notifier.sync({ kind: "hold" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mock.notifCreate).not.toHaveBeenCalled();
  });

  it("preserves original deadline on grace -> grace while updating spec", async () => {
    const notifier = new FailClosedNotifier();
    notifier.sync({
      kind: "grace",
      graceMs: 12_000,
      alertAt: 100_000,
      spec: { message: "First", primaryAction: "relaunch", hasLocalEngine: true },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    notifier.sync({
      kind: "grace",
      graceMs: 12_000,
      alertAt: 100_000,
      spec: { message: "Updated", primaryAction: "start", hasLocalEngine: true },
    });
    await vi.advanceTimersByTimeAsync(6_999);
    expect(mock.notifCreate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mock.notifCreate).toHaveBeenCalledWith(
      FAIL_CLOSED_NOTIF_ID,
      expect.objectContaining({
        message: "Updated",
        buttons: [{ title: "Start Engine" }, { title: "Switch to Default" }],
      })
    );
  });

  it("escalates grace -> immediate and cancels the pending timer", async () => {
    const notifier = new FailClosedNotifier();
    notifier.sync({
      kind: "grace",
      graceMs: 12_000,
      alertAt: 100_000,
      spec: { message: "Grace", primaryAction: "relaunch", hasLocalEngine: true },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    notifier.sync({
      kind: "immediate",
      spec: { message: "Escalated", primaryAction: "relaunch", hasLocalEngine: true },
    });
    expect(mock.notifCreate).toHaveBeenCalledTimes(1);
    expect(mock.notifCreate).toHaveBeenCalledWith(
      FAIL_CLOSED_NOTIF_ID,
      expect.objectContaining({ message: "Escalated" })
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mock.notifCreate).toHaveBeenCalledTimes(1);
  });

  it("fires immediately on none -> grace when alertAt has already elapsed past graceMs", () => {
    const notifier = new FailClosedNotifier();
    vi.setSystemTime(120_000);
    notifier.sync({
      kind: "grace",
      graceMs: 12_000,
      alertAt: 100_000,
      spec: { message: "Stale alert", primaryAction: "relaunch", hasLocalEngine: true },
    });
    expect(mock.notifCreate).toHaveBeenCalledTimes(1);
  });

  it("resolves notification actions for start, relaunch, and remote-only", () => {
    const notifier = new FailClosedNotifier();
    expect(notifier.resolveNotificationAction(0, true)).toBe("relaunch");
    expect(notifier.resolveNotificationAction(1, true)).toBe("default");
    expect(notifier.resolveNotificationAction(0, false)).toBe("default");
    expect(notifier.resolveNotificationAction(1, false)).toBe("direct");

    notifier.sync({
      kind: "immediate",
      spec: { message: "Paused", primaryAction: "start", hasLocalEngine: true },
    });
    expect(notifier.resolveNotificationAction(0, false)).toBe("start");
    expect(notifier.resolveNotificationAction(1, false)).toBe("default");

    notifier.sync({ kind: "none" });
    notifier.sync({
      kind: "immediate",
      spec: { message: "Remote lost", primaryAction: null, hasLocalEngine: false },
    });
    expect(notifier.resolveNotificationAction(0, true)).toBe("default");
    expect(notifier.resolveNotificationAction(1, true)).toBe("direct");
  });

  it("updates shown notification on spec/action escalation, skips 1s countdown re-shows, supports custom maxAttempts, persists across wake, and catches notification rejections", async () => {
    const sessionStore = new Map<string, unknown>();
    const notifCreate = vi.fn(() => Promise.reject(new Error("notif rejected")));
    const notifClear = vi.fn(() => Promise.reject(new Error("clear rejected")));
    (globalThis as { chrome?: unknown }).chrome = {
      notifications: { create: notifCreate, clear: notifClear },
      storage: {
        session: {
          set: vi.fn(async (obj: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(obj)) sessionStore.set(k, structuredClone(v));
          }),
          remove: vi.fn(async (keys: string[]) => {
            for (const k of keys) sessionStore.delete(k);
          }),
        },
      },
    };

    // Custom maxAttempts: 2 warns immediately on attempt #2
    const planMax2 = deriveFailClosedNotification(
      makeCtx({
        autoRestart: { status: "scheduled", attempt: 2, maxAttempts: 2, retryAt: 105_000 },
        nowMs: 100_000,
      })
    );
    expect(planMax2.kind).toBe("immediate");

    const notifier = new FailClosedNotifier();
    const pSched10 = deriveFailClosedNotification(
      makeCtx({
        autoRestart: { status: "scheduled", attempt: 3, maxAttempts: 3, retryAt: 110_000 },
        nowMs: 100_000,
      })
    );
    const pSched9 = deriveFailClosedNotification(
      makeCtx({
        autoRestart: { status: "scheduled", attempt: 3, maxAttempts: 3, retryAt: 110_000 },
        nowMs: 101_000,
      })
    );
    const pRelaunch = deriveFailClosedNotification(
      makeCtx({
        autoRestart: { status: "relaunching", attempt: 3, maxAttempts: 3, retryAt: null },
      })
    );
    const pExhausted = deriveFailClosedNotification(
      makeCtx({
        autoRestart: { status: "exhausted", attempt: 3, maxAttempts: 3, retryAt: null },
      })
    );
    const pPaused = deriveFailClosedNotification(makeCtx({ localEnginePaused: true }));

    notifier.sync(pSched10);
    expect(notifCreate).toHaveBeenCalledTimes(1);

    // 1s countdown tick with same updateKey does NOT re-show
    notifier.sync(pSched9);
    expect(notifCreate).toHaveBeenCalledTimes(1);

    // Escalation scheduled -> relaunching -> exhausted -> paused updates shown notification
    notifier.sync(pRelaunch);
    expect(notifCreate).toHaveBeenCalledTimes(2);
    notifier.sync(pExhausted);
    expect(notifCreate).toHaveBeenCalledTimes(3);
    notifier.sync(pPaused);
    expect(notifCreate).toHaveBeenCalledTimes(4);

    // Simulated SW wake restores shown state & primaryAction without duplicate create
    const restored = new FailClosedNotifier();
    restored.loadPersistedState(sessionStore.get("failClosedNotifierState"));
    expect(restored.resolveNotificationAction(0, false)).toBe("start");
    restored.sync(pPaused);
    expect(notifCreate).toHaveBeenCalledTimes(4);

    restored.sync({ kind: "none" });
    expect(notifClear).toHaveBeenCalledWith(FAIL_CLOSED_NOTIF_ID);
    await Promise.resolve();
  });
});
