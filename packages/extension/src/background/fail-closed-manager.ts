import { ProxyMode } from "@tsproxy/shared";
import { FailClosedAlert } from "../shared-types.js";

export const FAIL_CLOSED_NOTIF_ID = "tsproxy-fail-closed";
export const FAIL_OPEN_NOTIF_ID = "tsproxy-fail-open";
export const DEFAULT_FAIL_CLOSED_NOTIFY_GRACE_MS = 12_000;

export class FailClosedManager {
  private alert: FailClosedAlert | null = null;

  load(alert: FailClosedAlert | null): void {
    this.alert = alert;
  }

  getAlert(): FailClosedAlert | null {
    return this.alert;
  }

  isActive(): boolean {
    return Boolean(this.alert?.active);
  }

  async activate(
    reason: string,
    targetMode: ProxyMode,
    afterPersist?: () => Promise<void>
  ): Promise<FailClosedAlert> {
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
    return nextAlert;
  }

  notifyFailOpen(reason: string): void {
    try {
      const p = chrome.notifications.create(FAIL_OPEN_NOTIF_ID, {
        type: "basic",
        iconUrl: "icons/icon-128.png",
        title: "TsProxy: Reverted to Default Proxy",
        message: `${reason}. Fail-open policy restored default browser proxy.`,
      }) as unknown as Promise<unknown> | undefined;
      if (p && typeof p.catch === "function") {
        void p.catch(() => {});
      }
    } catch {
      // Ignore notification errors in restricted/mock environments
    }
  }

  async clear(): Promise<void> {
    if (!this.alert) {
      return;
    }
    this.alert = null;
    await chrome.storage.session.remove(["failClosedAlert"]);
  }
}
