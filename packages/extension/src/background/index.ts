import { PopupCommand } from "../shared-types.js";
import { KEEPALIVE_ALARM_NAME, ProxyController } from "./proxy-controller.js";

const controller = new ProxyController();

chrome.runtime.onStartup?.addListener(() => {
  void controller.handleStartup();
});

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM_NAME) {
    void controller.handleHealthAlarm();
  }
});

chrome.storage?.onChanged?.addListener((changes, areaName) => {
  void controller.handleStorageChanged(changes, areaName);
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "popup") {
    controller.attachPopupPort(port);
  }
});

chrome.runtime.onMessage.addListener((raw: unknown, _sender, sendResponse) => {
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    typeof (raw as { type?: unknown }).type !== "string"
  ) {
    return false;
  }
  const cmd = raw as PopupCommand;
  void controller
    .handleCommand(cmd)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: (err as Error).message || String(err) }));
  return true; // keep async response channel open
});
