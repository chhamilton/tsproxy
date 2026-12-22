import { FailClosedAlert, LocalAutoRestartState } from "../shared-types.js";
import {
  DEFAULT_FAIL_CLOSED_NOTIFY_GRACE_MS,
  FAIL_CLOSED_NOTIF_ID,
} from "./fail-closed-manager.js";

export type FailClosedNotificationAction = "relaunch" | "start" | "default" | "direct";

export interface FailClosedNotificationSpec {
  message: string;
  primaryAction: "relaunch" | "start" | null;
  hasLocalEngine: boolean;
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
  };

  if (ctx.localEnginePaused) {
    const message =
      ctx.alert.targetMode === "combined"
        ? "No running engines available because the local engine is paused. Targeted traffic is blocked until you start the engine or switch proxy mode."
        : "Active engine is paused. Targeted traffic is blocked until you start the engine or switch proxy mode.";
    return {
      kind: "immediate",
      spec: { message, primaryAction: "start", hasLocalEngine: true },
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
        },
      };
    }
    if (ctx.autoRestart.attempt >= 3) {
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
    const primaryTitle = spec.primaryAction === "start" ? "Start Engine" : "Relaunch Engine";
    chrome.notifications.create(FAIL_CLOSED_NOTIF_ID, {
      type: "basic",
      iconUrl: "icons/icon-128.png",
      title: "TsProxy: Tunnel Disconnected (Fail-Closed)",
      message: spec.message,
      requireInteraction: true,
      buttons: spec.hasLocalEngine
        ? [{ title: primaryTitle }, { title: "Switch to Default" }]
        : [{ title: "Switch to Default" }, { title: "Switch to Direct" }],
    });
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
          try {
            chrome.notifications.clear(FAIL_CLOSED_NOTIF_ID);
          } catch {
            // Ignore
          }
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
          this.clearTimer();
          this.shown = false;
          this.shownSpec = null;
          this.graceStartedAt = null;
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
        if (!this.shown) {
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
