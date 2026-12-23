import { afterEach, describe, expect, it, vi } from "vitest";
import { KEEPALIVE_ALARM_NAME } from "../src/background/proxy-controller.js";

describe("background/index.ts MV3 event wiring", () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;
  const originalConfig = (globalThis as { __TSPROXY_CONFIG__?: unknown }).__TSPROXY_CONFIG__;

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    if (originalChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      (globalThis as { chrome?: unknown }).chrome = originalChrome;
    }
    if (originalConfig === undefined) {
      delete (globalThis as { __TSPROXY_CONFIG__?: unknown }).__TSPROXY_CONFIG__;
    } else {
      (globalThis as { __TSPROXY_CONFIG__?: unknown }).__TSPROXY_CONFIG__ = originalConfig;
    }
  });

  it("wires onStartup, onAlarm, onConnect, and onMessage to ProxyController", async () => {
    let onStartupCb: (() => void) | undefined;
    let onAlarmCb: ((alarm: chrome.alarms.Alarm) => void) | undefined;
    let onConnectCb: ((port: chrome.runtime.Port) => void) | undefined;
    let onMessageCb:
      | ((
          raw: unknown,
          sender: chrome.runtime.MessageSender,
          sendResponse: (resp: unknown) => void
        ) => boolean)
      | undefined;

    (globalThis as { __TSPROXY_CONFIG__?: unknown }).__TSPROXY_CONFIG__ = {
      iwaBundleId: "testbundleid",
      iwaOrigin: "isolated-app://testbundleid",
      extensionId: "testextid",
      appVersion: "0.4.3",
      updateManifestUrl: "",
    };

    const chromeMock = {
      runtime: {
        lastError: undefined,
        onStartup: {
          addListener: vi.fn((fn: () => void) => {
            onStartupCb = fn;
          }),
        },
        onConnect: {
          addListener: vi.fn((fn: (port: chrome.runtime.Port) => void) => {
            onConnectCb = fn;
          }),
        },
        onConnectExternal: { addListener: vi.fn() },
        onMessage: {
          addListener: vi.fn((fn: typeof onMessageCb) => {
            onMessageCb = fn;
          }),
        },
        getPlatformInfo: vi.fn((cb: (info: { os: string }) => void) => cb({ os: "cros" })),
      },
      alarms: {
        onAlarm: {
          addListener: vi.fn((fn: (alarm: chrome.alarms.Alarm) => void) => {
            onAlarmCb = fn;
          }),
        },
        create: vi.fn(async () => {}),
        clear: vi.fn(async () => true),
      },
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => {}),
        },
        session: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => {}),
          remove: vi.fn(async () => {}),
        },
      },
      proxy: {
        settings: {
          get: vi.fn((_d: unknown, cb: (r: chrome.types.ChromeSettingGetResultDetails) => void) =>
            cb({ value: { mode: "system" }, levelOfControl: "controllable_by_this_extension" })
          ),
          set: vi.fn((_d: unknown, cb?: () => void) => cb?.()),
          clear: vi.fn((_d: unknown, cb?: () => void) => cb?.()),
          onChange: { addListener: vi.fn() },
        },
      },
      permissions: {
        contains: vi.fn((_q: unknown, cb: (ok: boolean) => void) => cb(true)),
        onAdded: { addListener: vi.fn() },
        onRemoved: { addListener: vi.fn() },
      },
      windows: {
        onCreated: { addListener: vi.fn() },
        onRemoved: { addListener: vi.fn() },
      },
      notifications: {
        create: vi.fn(),
        clear: vi.fn(),
        onButtonClicked: { addListener: vi.fn() },
      },
      action: {
        setIcon: vi.fn(async () => {}),
        setBadgeText: vi.fn(async () => {}),
        setTitle: vi.fn(async () => {}),
        setBadgeBackgroundColor: vi.fn(async () => {}),
        setBadgeTextColor: vi.fn(async () => {}),
      },
    };
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    await import("../src/background/index.js");

    expect(onStartupCb).toBeDefined();
    expect(onAlarmCb).toBeDefined();
    expect(onConnectCb).toBeDefined();
    expect(onMessageCb).toBeDefined();

    // onStartup runs without throwing
    onStartupCb!();

    // onAlarm ignores unrelated alarms and handles KEEPALIVE_ALARM_NAME
    onAlarmCb!({ name: "unrelated", scheduledTime: 0 });
    onAlarmCb!({ name: KEEPALIVE_ALARM_NAME, scheduledTime: 0 });

    // onConnect ignores unrelated ports and attaches popup ports
    const unrelatedPort = {
      name: "other",
      onDisconnect: { addListener: vi.fn() },
      postMessage: vi.fn(),
    } as unknown as chrome.runtime.Port;
    onConnectCb!(unrelatedPort);
    expect(unrelatedPort.onDisconnect.addListener).not.toHaveBeenCalled();

    const popupPort = {
      name: "popup",
      onDisconnect: { addListener: vi.fn() },
      postMessage: vi.fn(),
    } as unknown as chrome.runtime.Port;
    onConnectCb!(popupPort);
    expect(popupPort.onDisconnect.addListener).toHaveBeenCalledTimes(1);

    // onMessage ignores malformed payloads
    const noopSend = vi.fn();
    expect(onMessageCb!(null, {}, noopSend)).toBe(false);
    expect(onMessageCb!(["popup.getState"], {}, noopSend)).toBe(false);
    expect(onMessageCb!({ type: 42 }, {}, noopSend)).toBe(false);
    expect(noopSend).not.toHaveBeenCalled();

    // Valid command resolves { ok: true, data }
    const okResp = await new Promise<{ ok: boolean; data?: { proxyMode?: string } }>((resolve) => {
      const keepOpen = onMessageCb!({ type: "popup.getState" }, {}, (r) =>
        resolve(r as { ok: boolean; data?: { proxyMode?: string } })
      );
      expect(keepOpen).toBe(true);
    });
    expect(okResp.ok).toBe(true);
    expect(okResp.data?.proxyMode).toBe("default");

    // Failing command resolves { ok: false, error }
    const errResp = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const keepOpen = onMessageCb!({ type: "nonexistent.command" }, {}, (r) =>
        resolve(r as { ok: boolean; error?: string })
      );
      expect(keepOpen).toBe(true);
    });
    expect(errResp.ok).toBe(false);
    expect(errResp.error).toContain("Unknown popup command");
  });
});
