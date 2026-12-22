import { FailClosedAlert, LocalAutoRestartState } from "../shared-types.js";
import {
  DEFAULT_FAIL_CLOSED_NOTIFY_GRACE_MS,
  FAIL_CLOSED_NOTIF_ID,
} from "./fail-closed-manager.js";

export type FailClosedNotificationAction = "relaunch" | "start" | "default" | "direct";

export const FAIL_CLOSED_NOTIFIER_STORAGE_KEY = "failClosedNotifierState";

export interface FailClosedNotificationSpec {
  message: string;
  primaryAction: "relaunch" | "start" | null;
  hasLocalEngine: boolean;
  updateKey?: string;
}

function safeNotifCall(fn: () => unknown): void {
  try {
    const p = fn();
    if (p && typeof (p as Promise<unknown>).catch === "function") {
      void (p as Promise<unknown>).catch(() => {});
    }
  } catch {
    // Ignore notification errors in restricted/mock environments
  }
}

export type NotificationPlan =
  | { kind: "none" }
  | { kind: "hold" }
  | { kind: "grace"; graceMs: number; alertAt: number; spec: FailClosedNotificationSpec }
  | { kind: "immediate"; spec: FailClosedNotificationSpec };

export interface FailClosedNotificationContext {
  alert: FailClosedAlert | null;
  hasLocalEngine: boolean;
  localEnginePaused: boolean;
  anyEngineStarting: boolean;
  startupDeferred: boolean;
  startupRecoveryPending: boolean;
  autoRestart: LocalAutoRestartState | null;
  remoteReconnecting: boolean;
  nowMs?: number;
}

export function deriveFailClosedNotification(
  ctx: FailClosedNotificationContext
): NotificationPlan {
  if (!ctx.alert?.active) {
    return { kind: "none" };
  }
  if (ctx.startupDeferred) {
    return { kind: "hold" };
  }

  const nowMs = ctx.nowMs ?? Date.now();
  const defaultSpec: FailClosedNotificationSpec = {
    message: `${ctx.alert.reason}. Targeted traffic is blocked until you relaunch or switch proxy mode.`,
    primaryAction: ctx.hasLocalEngine ? "relaunch" : null,
    hasLocalEngine: ctx.hasLocalEngine,
    updateKey: `default:${ctx.alert.reason}`,
  };

  if (ctx.localEnginePaused) {
    const message =
      ctx.alert.targetMode === "combined"
        ? "No running engines available because the local engine is paused. Targeted traffic is blocked until you start the engine or switch proxy mode."
        : "Active engine is paused. Targeted traffic is blocked until you start the engine or switch proxy mode.";
    return {
      kind: "immediate",
      spec: {
        message,
        primaryAction: "start",
        hasLocalEngine: true,
        updateKey: `paused:${ctx.alert.targetMode}`,
      },
    };
  }

  if (ctx.autoRestart) {
    if (ctx.autoRestart.status === "exhausted") {
      return {
        kind: "immediate",
        spec: {
          message: `${ctx.alert.reason}. Automatic recovery paused after ${ctx.autoRestart.maxAttempts} crashes. Targeted traffic is blocked until you relaunch or switch proxy mode.`,
          primaryAction: ctx.hasLocalEngine ? "relaunch" : null,
          hasLocalEngine: ctx.hasLocalEngine,
          updateKey: `exhausted:${ctx.alert.reason}`,
        },
      };
    }
    const notifyThreshold = Math.max(1, Math.min(3, ctx.autoRestart.maxAttempts));
    if (ctx.autoRestart.attempt >= notifyThreshold) {
      const message =
        ctx.autoRestart.status === "scheduled"
          ? `${ctx.alert.reason}. Retrying automatically in ${Math.max(
              1,
              Math.ceil(((ctx.autoRestart.retryAt ?? nowMs) - nowMs) / 1000)
            )}s (attempt ${ctx.autoRestart.attempt} of ${ctx.autoRestart.maxAttempts}). Targeted traffic is blocked until the engine recovers.`
          : `${ctx.alert.reason}. Relaunching engine automatically (attempt ${ctx.autoRestart.attempt} of ${ctx.autoRestart.maxAttempts}). Targeted traffic is blocked until the engine recovers.`;
      return {
        kind: "immediate",
        spec: {
          message,
          primaryAction: ctx.hasLocalEngine ? "relaunch" : null,
          hasLocalEngine: ctx.hasLocalEngine,
          updateKey: `retry-${ctx.autoRestart.status}:${ctx.autoRestart.attempt}:${ctx.alert.reason}`,
        },
      };
    }
    return {
      kind: "grace",
      graceMs: DEFAULT_FAIL_CLOSED_NOTIFY_GRACE_MS,
      alertAt: ctx.alert.at,
      spec: defaultSpec,
    };
  }

  if (ctx.startupRecoveryPending || ctx.anyEngineStarting || ctx.remoteReconnecting) {
    return {
      kind: "grace",
      graceMs: DEFAULT_FAIL_CLOSED_NOTIFY_GRACE_MS,
      alertAt: ctx.alert.at,
      spec: defaultSpec,
    };
  }

  return { kind: "immediate", spec: defaultSpec };
}

export class FailClosedNotifier {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastKind: NotificationPlan["kind"] = "none";
  private lastAlertAt: number | null = null;
  private graceStartedAt: number | null = null;
  private pendingSpec: FailClosedNotificationSpec | null = null;
  private shown = false;
  private shownSpec: FailClosedNotificationSpec | null = null;

  loadPersistedState(raw: unknown): void {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return;
    }
    const data = raw as {
      shown?: unknown;
      shownSpec?: unknown;
      lastAlertAt?: unknown;
    };
    const shown = data.shown === true;
    let shownSpec: FailClosedNotificationSpec | null = null;
    if (
      data.shownSpec &&
      typeof data.shownSpec === "object" &&
      !Array.isArray(data.shownSpec)
    ) {
      const s = data.shownSpec as Partial<FailClosedNotificationSpec>;
      if (
        typeof s.message === "string" &&
        typeof s.hasLocalEngine === "boolean" &&
        (s.primaryAction === "relaunch" || s.primaryAction === "start" || s.primaryAction === null)
      ) {
        shownSpec = {
          message: s.message,
          primaryAction: s.primaryAction,
          hasLocalEngine: s.hasLocalEngine,
          ...(typeof s.updateKey === "string" ? { updateKey: s.updateKey } : {}),
        };
      }
    }
    this.shown = shown;
    this.shownSpec = shown ? shownSpec : null;
    this.lastAlertAt =
      typeof data.lastAlertAt === "number" && Number.isFinite(data.lastAlertAt)
        ? data.lastAlertAt
        : null;
    this.lastKind = this.shown ? "immediate" : "none";
  }

  private persistState(): void {
    const session = chrome.storage?.session;
    if (!session) {
      return;
    }
    try {
      const p = this.shown
        ? session.set?.({
            [FAIL_CLOSED_NOTIFIER_STORAGE_KEY]: {
              shown: this.shown,
              shownSpec: this.shownSpec,
              lastAlertAt: this.lastAlertAt,
            },
          })
        : session.remove?.([FAIL_CLOSED_NOTIFIER_STORAGE_KEY]);
      if (p && typeof p.catch === "function") {
        void p.catch(() => {});
      }
    } catch {
      // Ignore storage errors in restricted/mock environments
    }
  }

  private specChanged(
    prev: FailClosedNotificationSpec | null,
    next: FailClosedNotificationSpec
  ): boolean {
    if (!prev) return true;
    if (
      prev.primaryAction !== next.primaryAction ||
      prev.hasLocalEngine !== next.hasLocalEngine
    ) {
      return true;
    }
    if (prev.updateKey && next.updateKey) {
      return prev.updateKey !== next.updateKey;
    }
    return prev.message !== next.message;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private show(spec: FailClosedNotificationSpec): void {
    this.clearTimer();
    this.shown = true;
    this.shownSpec = spec;
    this.pendingSpec = null;
    this.persistState();
    const primaryTitle = spec.primaryAction === "start" ? "Start Engine" : "Relaunch Engine";
    safeNotifCall(() =>
      chrome.notifications.create(FAIL_CLOSED_NOTIF_ID, {
        type: "basic",
        iconUrl: "icons/icon-128.png",
        title: "TsProxy: Tunnel Disconnected (Fail-Closed)",
        message: spec.message,
        requireInteraction: true,
        buttons: spec.hasLocalEngine
          ? [{ title: primaryTitle }, { title: "Switch to Default" }]
          : [{ title: "Switch to Default" }, { title: "Switch to Direct" }],
      })
    );
  }

  sync(plan: NotificationPlan, nowMs = Date.now()): void {
    switch (plan.kind) {
      case "none": {
        const wasActive = this.lastKind !== "none" || this.shown;
        this.clearTimer();
        this.lastKind = "none";
        this.lastAlertAt = null;
        this.graceStartedAt = null;
        this.pendingSpec = null;
        this.shown = false;
        this.shownSpec = null;
        if (wasActive) {
          this.persistState();
          safeNotifCall(() => chrome.notifications.clear(FAIL_CLOSED_NOTIF_ID));
        }
        return;
      }
      case "hold": {
        this.clearTimer();
        this.graceStartedAt = null;
        this.pendingSpec = null;
        this.lastKind = "hold";
        return;
      }
      case "grace": {
        if (this.lastAlertAt !== null && this.lastAlertAt !== plan.alertAt) {
          const wasShown = this.shown;
          this.clearTimer();
          this.shown = false;
          this.shownSpec = null;
          this.graceStartedAt = null;
          if (wasShown) {
            this.persistState();
          }
        }
        this.lastAlertAt = plan.alertAt;
        this.pendingSpec = plan.spec;
        if (this.shown) {
          this.lastKind = "grace";
          return;
        }
        if (this.graceStartedAt === null) {
          this.graceStartedAt =
            this.lastKind === "hold" ? nowMs : Math.min(nowMs, plan.alertAt);
        }
        const remainingMs = plan.graceMs - (nowMs - this.graceStartedAt);
        this.lastKind = "grace";
        if (remainingMs <= 0) {
          this.show(plan.spec);
          return;
        }
        if (this.timer === null) {
          this.timer = setTimeout(() => {
            this.timer = null;
            if (!this.shown && this.pendingSpec) {
              this.show(this.pendingSpec);
            }
          }, remainingMs);
        }
        return;
      }
      case "immediate": {
        this.clearTimer();
        this.graceStartedAt = null;
        this.pendingSpec = null;
        this.lastKind = "immediate";
        if (!this.shown || this.specChanged(this.shownSpec, plan.spec)) {
          this.show(plan.spec);
        }
        return;
      }
    }
  }

  resolveNotificationAction(
    btnIdx: number,
    fallbackHasLocalEngine: boolean
  ): FailClosedNotificationAction {
    const hasLocal = this.shownSpec?.hasLocalEngine ?? fallbackHasLocalEngine;
    if (hasLocal) {
      const primary = this.shownSpec?.primaryAction ?? "relaunch";
      return btnIdx === 0 ? primary : "default";
    }
    return btnIdx === 0 ? "default" : "direct";
  }
}
