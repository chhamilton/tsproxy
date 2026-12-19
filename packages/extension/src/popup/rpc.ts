import { PopupCommand } from "../shared-types.js";

export async function sendCommand<T = unknown>(cmd: PopupCommand): Promise<T> {
  const resp = (await chrome.runtime.sendMessage(cmd)) as
    | { ok: true; data: T }
    | { ok: false; error: string }
    | undefined;

  if (!resp) {
    throw new Error("No response from background service worker");
  }
  if (!resp.ok) {
    throw new Error(resp.error);
  }
  return resp.data;
}
