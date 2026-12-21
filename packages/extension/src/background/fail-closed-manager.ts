import { ProxyMode } from "@tsproxy/shared";
import { FailClosedAlert } from "../shared-types.js";

export const FAIL_CLOSED_NOTIF_ID = "tsproxy-fail-closed";
export const FAIL_OPEN_NOTIF_ID = "tsproxy-fail-open";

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
    hasLocalEngine: boolean,
    afterPersist?: () => Promise<void>
  ): Promise<FailClosedAlert> {
    this.alert = {
      active: true,
      reason,
      targetMode,
      at: Date.now(),
    };
    await chrome.storage.session.set({ failClosedAlert: this.alert });
    if (afterPersist) {
      await afterPersist();
    }

    chrome.notifications.create(FAIL_CLOSED_NOTIF_ID, {
      type: "basic",
      iconUrl: "icons/icon-128.png",
      title: "TsProxy: Tunnel Disconnected (Fail-Closed)",
      message: `${reason}. Targeted traffic is blocked until you relaunch or switch proxy mode.`,
      requireInteraction: true,
      buttons: hasLocalEngine
        ? [{ title: "Relaunch Engine" }, { title: "Switch to Default" }]
        : [{ title: "Switch to Default" }, { title: "Switch to Direct" }],
    });
    return this.alert;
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
  ): "relaunch" | "default" | "direct" {
    if (hasLocalEngine) {
      return btnIdx === 0 ? "relaunch" : "default";
    }
    return btnIdx === 0 ? "default" : "direct";
  }
}
