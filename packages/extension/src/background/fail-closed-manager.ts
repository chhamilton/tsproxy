import { ProxyMode } from "@tsproxy/shared";
import { FailClosedAlert } from "../shared-types.js";

export const FAIL_CLOSED_NOTIF_ID = "tsproxy-fail-closed";
export const FAIL_OPEN_NOTIF_ID = "tsproxy-fail-open";
export const DEFAULT_FAIL_CLOSED_NOTIFY_GRACE_MS = 12_000;

export interface FailClosedActivateOptions {
  notifyDelayMs?: number;
  notificationMessage?: string;
  primaryAction?: "relaunch" | "start";
}

export class FailClosedManager {
  private alert: FailClosedAlert | null = null;
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;
  private notificationShown = false;
  private pendingNotifyHasLocalEngine = false;
  private pendingNotifyMessage: string | null = null;
  private pendingPrimaryAction: "relaunch" | "start" = "relaunch";

  load(alert: FailClosedAlert | null): void {
    this.alert = alert;
    this.clearNotifyTimer();
    this.notificationShown = false;
    this.pendingNotifyMessage = null;
    this.pendingPrimaryAction = "relaunch";
  }

  getAlert(): FailClosedAlert | null {
    return this.alert;
  }

  isActive(): boolean {
    return Boolean(this.alert?.active);
  }

  private clearNotifyTimer(): void {
    if (this.notifyTimer !== null) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
  }

  flushPendingNotification(hasLocalEngine?: boolean): void {
    if (!this.alert?.active || this.notificationShown) {
      return;
    }
    this.clearNotifyTimer();
    this.notificationShown = true;
    const localEngine = hasLocalEngine ?? this.pendingNotifyHasLocalEngine;
    const primaryTitle = this.pendingPrimaryAction === "start" ? "Start Engine" : "Relaunch Engine";
    const message =
      this.pendingNotifyMessage ??
      `${this.alert.reason}. Targeted traffic is blocked until you relaunch or switch proxy mode.`;
    chrome.notifications.create(FAIL_CLOSED_NOTIF_ID, {
      type: "basic",
      iconUrl: "icons/icon-128.png",
      title: "TsProxy: Tunnel Disconnected (Fail-Closed)",
      message,
      requireInteraction: true,
      buttons: localEngine
        ? [{ title: primaryTitle }, { title: "Switch to Default" }]
        : [{ title: "Switch to Default" }, { title: "Switch to Direct" }],
    });
  }

  flushIfGraceElapsed(
    hasLocalEngine: boolean,
    graceMs = DEFAULT_FAIL_CLOSED_NOTIFY_GRACE_MS
  ): void {
    if (
      this.alert?.active &&
      !this.notificationShown &&
      Date.now() - this.alert.at >= graceMs
    ) {
      this.flushPendingNotification(hasLocalEngine);
    }
  }

  async activate(
    reason: string,
    targetMode: ProxyMode,
    hasLocalEngine: boolean,
    afterPersist?: () => Promise<void>,
    options?: FailClosedActivateOptions
  ): Promise<FailClosedAlert> {
    this.clearNotifyTimer();
    this.notificationShown = false;
    this.pendingNotifyHasLocalEngine = hasLocalEngine;
    this.pendingNotifyMessage = options?.notificationMessage ?? null;
    this.pendingPrimaryAction = options?.primaryAction ?? "relaunch";
    const nextAlert: FailClosedAlert = {
      active: true,
      reason,
      targetMode,
      at: Date.now(),
    };
    this.alert = nextAlert;
    await chrome.storage.session.set({ failClosedAlert: nextAlert });
    if (afterPersist) {
      await afterPersist();
    }

    if (!this.alert?.active || this.alert !== nextAlert) {
      return nextAlert;
    }

    const delayMs = options?.notifyDelayMs ?? 0;
    if (delayMs > 0) {
      this.notifyTimer = setTimeout(() => {
        this.notifyTimer = null;
        this.flushPendingNotification(this.pendingNotifyHasLocalEngine);
      }, delayMs);
    } else {
      this.flushPendingNotification(hasLocalEngine);
    }
    return nextAlert;
  }

  notifyFailOpen(reason: string): void {
    chrome.notifications.create(FAIL_OPEN_NOTIF_ID, {
      type: "basic",
      iconUrl: "icons/icon-128.png",
      title: "TsProxy: Reverted to Default Proxy",
      message: `${reason}. Fail-open policy restored default browser proxy.`,
    });
  }

  async clear(): Promise<void> {
    this.clearNotifyTimer();
    this.notificationShown = false;
    this.pendingNotifyMessage = null;
    this.pendingPrimaryAction = "relaunch";
    if (!this.alert) {
      return;
    }
    this.alert = null;
    await chrome.storage.session.remove(["failClosedAlert"]);
    try {
      chrome.notifications.clear(FAIL_CLOSED_NOTIF_ID);
    } catch {
      // Ignore
    }
  }

  resolveNotificationAction(
    btnIdx: number,
    hasLocalEngine: boolean
  ): "relaunch" | "start" | "default" | "direct" {
    if (hasLocalEngine) {
      return btnIdx === 0 ? this.pendingPrimaryAction : "default";
    }
    return btnIdx === 0 ? "default" : "direct";
  }
}
