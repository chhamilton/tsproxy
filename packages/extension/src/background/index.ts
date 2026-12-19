import { PopupCommand } from "../shared-types.js";
import { ProxyController } from "./proxy-controller.js";

const controller = new ProxyController();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "popup") {
    controller.attachPopupPort(port);
  }
});

chrome.runtime.onMessage.addListener((raw: unknown, _sender, sendResponse) => {
  const cmd = raw as PopupCommand;
  if (!cmd || typeof cmd !== "object" || !("type" in cmd)) {
    return false;
  }
  void controller
    .handleCommand(cmd)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: (err as Error).message || String(err) }));
  return true; // keep async response channel open
});
