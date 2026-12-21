import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminPortInbound, EngineStatus, defaultTailscalePrefs } from "@tsproxy/shared";
import { KEEPALIVE_ALARM_NAME, ProxyController } from "../src/background/proxy-controller.js";

const TEST_IWA_ORIGIN = "isolated-app://testbundleid";

function makeStatus(overrides: Partial<EngineStatus> = {}): EngineStatus {
  return {
    instanceId: "local-inst-1",
    label: "Local Engine",
    appVersion: "0.4.1",
    engineMode: "tailscale",
    backendState: "Running",
    controlUrl: "https://controlplane.tailscale.com",
    magicDnsSuffix: "tail.ts.net",
    searchDomains: [],
    derpHosts: [],
    socksPort: 41234,
    controlPort: 61234,
    selfNode: null,
    peers: [],
    acceptedSubnets: [],
    activeExitNode: null,
    prefs: defaultTailscalePrefs(),
    browseToUrl: null,
    errorMessage: null,
    ...overrides,
  };
}

function createControllerEnv(initialConfig?: Record<string, unknown>) {
  const storageLocal = new Map<string, unknown>(
    initialConfig ? [["tsproxyConfig", initialConfig]] : []
  );
  const storageSession = new Map<string, unknown>();
  const onConnectListeners: Array<(port: chrome.runtime.Port) => void> = [];
  const onRemovedListeners: Array<(windowId: number) => void> = [];
  const alarmsCreate = vi.fn(async () => {});
  const alarmsClear = vi.fn(async () => true);
  const windowsCreate = vi.fn(async () => ({ id: 200 } as chrome.windows.Window));
  const windowsRemove = vi.fn(async () => {});
  const proxySet = vi.fn((_d: unknown, cb?: () => void) => cb?.());
  const proxyClear = vi.fn((_d: unknown, cb?: () => void) => cb?.());

  const chromeMock = {
    runtime: {
      lastError: undefined,
      onConnectExternal: {
        addListener(fn: (port: chrome.runtime.Port) => void) {
          onConnectListeners.push(fn);
        },
      },
    },
    storage: {
      local: {
        get: vi.fn(async (keys: string[]) => {
          const out: Record<string, unknown> = {};
          for (const k of keys) {
            if (storageLocal.has(k)) out[k] = structuredClone(storageLocal.get(k));
          }
          return out;
        }),
        set: vi.fn(async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) storageLocal.set(k, structuredClone(v));
        }),
      },
      session: {
        get: vi.fn(async (keys: string[]) => {
          const out: Record<string, unknown> = {};
          for (const k of keys) {
            if (storageSession.has(k)) out[k] = structuredClone(storageSession.get(k));
          }
          return out;
        }),
        set: vi.fn(async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) storageSession.set(k, structuredClone(v));
        }),
        remove: vi.fn(async (keys: string[]) => {
          for (const k of keys) storageSession.delete(k);
        }),
      },
    },
    windows: {
      onRemoved: {
        addListener(fn: (windowId: number) => void) {
          onRemovedListeners.push(fn);
        },
      },
      create: windowsCreate,
      remove: windowsRemove,
      get: vi.fn(async (id: number) => ({ id, state: "normal" } as chrome.windows.Window)),
      update: vi.fn(async (id: number) => ({ id, state: "normal" } as chrome.windows.Window)),
    },
    alarms: {
      create: alarmsCreate,
      clear: alarmsClear,
    },
    proxy: {
      settings: {
        set: proxySet,
        clear: proxyClear,
        get: vi.fn((_d: unknown, cb: (r: chrome.types.ChromeSettingGetResultDetails) => void) =>
          cb({ value: { mode: "system" }, levelOfControl: "controllable_by_this_extension" })
        ),
        onChange: { addListener: vi.fn() },
      },
    },
    permissions: {
      contains: vi.fn((_p: unknown, cb: (ok: boolean) => void) => cb(true)),
      onAdded: { addListener: vi.fn() },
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
    tabs: {
      create: vi.fn(async () => ({})),
    },
  };

  function connectLocalIwa(windowId = 50) {
    const msgListeners: Array<(msg: unknown) => void> = [];
    const discListeners: Array<() => void> = [];
    const posted: unknown[] = [];
    const port = {
      name: "tsproxy-admin",
      sender: { origin: TEST_IWA_ORIGIN, tab: { windowId } },
      onMessage: {
        addListener(fn: (msg: unknown) => void) {
          msgListeners.push(fn);
        },
      },
      onDisconnect: {
        addListener(fn: () => void) {
          discListeners.push(fn);
        },
      },
      postMessage(msg: unknown) {
        posted.push(msg);
      },
      disconnect() {
        for (const fn of [...discListeners]) fn();
      },
    } as unknown as chrome.runtime.Port;

    for (const fn of onConnectListeners) fn(port);
    return {
      posted,
      emit(msg: AdminPortInbound) {
        for (const fn of msgListeners) fn(msg);
      },
      emitDisconnect() {
        for (const fn of [...discListeners]) fn();
      },
    };
  }

  return {
    chromeMock,
    alarmsCreate,
    alarmsClear,
    windowsCreate,
    connectLocalIwa,
  };
}

const realSetImmediate = globalThis.setImmediate;

async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((r) => realSetImmediate(r));
  }
}

describe("ProxyController lifecycle hardening", () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;
  const originalConfig = (globalThis as { __TSPROXY_CONFIG__?: unknown }).__TSPROXY_CONFIG__;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { __TSPROXY_CONFIG__?: unknown }).__TSPROXY_CONFIG__ = {
      iwaBundleId: "testbundleid",
      iwaOrigin: TEST_IWA_ORIGIN,
      extensionId: "testextid",
      appVersion: "0.4.1",
      updateManifestUrl: "",
    };
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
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

  it("creates health alarm when local engine is active and clears it when intentionally closed", async () => {
    const env = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();
    expect(env.alarmsClear).toHaveBeenCalledWith(KEEPALIVE_ALARM_NAME);

    const iwa = env.connectLocalIwa();
    iwa.emit({ type: "ANNOUNCE", status: makeStatus() });
    await flush();
    expect(env.alarmsCreate).toHaveBeenCalledWith(KEEPALIVE_ALARM_NAME, { periodInMinutes: 1 });

    env.alarmsClear.mockClear();
    iwa.emit({ type: "SHUTTING_DOWN" });
    iwa.emitDisconnect();
    await flush();
    expect(env.alarmsClear).toHaveBeenCalledWith(KEEPALIVE_ALARM_NAME);
  });

  it("handleStartup and handleHealthAlarm auto-restart an offline desired local engine", async () => {
    const env = createControllerEnv({
      proxyMode: "default",
      failSafeMode: "fail_closed",
      theme: "system",
      activeEngineId: "local-inst-1",
      localEngineId: "local-inst-1",
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: true,
      profileLabel: "Primary",
      remoteEngines: {},
    });
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleStartup();
    expect(env.alarmsCreate).toHaveBeenCalledWith(KEEPALIVE_ALARM_NAME, { periodInMinutes: 1 });

    // First auto-restart backoff is 1500ms
    await vi.advanceTimersByTimeAsync(1500);
    await flush();
    expect(env.windowsCreate).toHaveBeenCalledTimes(1);

    // Health alarm while still offline does not stack duplicate launches
    await controller.handleHealthAlarm();
    await vi.advanceTimersByTimeAsync(4000);
    await flush();
    expect(env.windowsCreate).toHaveBeenCalledTimes(1);
  });

  it("asserts fail-closed immediately when a running local engine transitions to Error", async () => {
    const env = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa = env.connectLocalIwa();
    iwa.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();

    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    expect(controller.getSnapshot().proxyMode).toBe("tailnet");
    expect(controller.getSnapshot().failClosedAlert?.active).toBeFalsy();

    // Simulate post-startup fatal WASM error reported as backendState: "Error"
    iwa.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({
        backendState: "Error",
        errorMessage: "WASM runtime exited: trap",
      }),
    });
    await flush();

    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(env.chromeMock.notifications.create).toHaveBeenCalled();
  });

  it("handleHealthAlarm probes a stale connected local port and triggers relaunch if unresponsive", async () => {
    const env = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa = env.connectLocalIwa(77);
    iwa.emit({ type: "ANNOUNCE", status: makeStatus() });
    await flush();

    // Advance 16s without inbound traffic (> 15s checkLivenessIfStale threshold passed by alarm)
    await vi.advanceTimersByTimeAsync(16_000);
    const alarmPromise = controller.handleHealthAlarm();
    await vi.advanceTimersByTimeAsync(3000); // ping timeout
    await alarmPromise;

    const sentPing = iwa.posted.some(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        (m as { type?: string; req?: { method?: string } }).type === "RPC_REQUEST" &&
        (m as { req?: { method?: string } }).req?.method === "control.ping"
    );
    expect(sentPing).toBe(true);

    // Wait for auto-restart backoff (1500ms)
    await vi.advanceTimersByTimeAsync(1500);
    await flush();
    expect(env.windowsCreate).toHaveBeenCalledTimes(1);
  });

  it("blocks disallowed browseToUrl schemes while permitting https and matching http control servers", async () => {
    const env = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa = env.connectLocalIwa();
    // 1. Disallowed chrome:// URL on engine.login RPC
    iwa.emit({
      type: "ANNOUNCE",
      status: makeStatus({
        backendState: "NeedsLogin",
        controlUrl: "https://controlplane.tailscale.com",
        browseToUrl: "chrome://settings",
      }),
    });
    await flush();
    await expect(
      controller.handleCommand({ type: "engine.adminRpc", req: { method: "engine.login" } })
    ).rejects.toThrow("disallowed scheme");
    expect(env.chromeMock.tabs.create).not.toHaveBeenCalled();

    // 2. Disallowed http:// URL when controlUrl is https:// on pending STATUS_UPDATE
    iwa.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({
        backendState: "NeedsLogin",
        controlUrl: "https://controlplane.tailscale.com",
        browseToUrl: null,
      }),
    });
    await flush();
    // Send engine.login while browseToUrl is null so pendingOpenLoginUrl becomes true
    const loginPromise = controller.handleCommand({
      type: "engine.adminRpc",
      req: { method: "engine.login" },
    });
    await flush();
    const loginReq = iwa.posted.find(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        (m as { req?: { method?: string } }).req?.method === "engine.login"
    ) as { req: { reqId: string } };
    iwa.emit({ type: "RPC_RESPONSE", reqId: loginReq.req.reqId, ok: true, result: { ok: true } });
    await loginPromise;
    iwa.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({
        backendState: "NeedsLogin",
        controlUrl: "https://controlplane.tailscale.com",
        browseToUrl: "http://evil.example/login",
      }),
    });
    await flush();
    expect(env.chromeMock.tabs.create).not.toHaveBeenCalled();
    expect(controller.getSnapshot().lastError).toContain("disallowed scheme");

    // 3. Allowed https:// URL opens tab
    iwa.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({
        backendState: "NeedsLogin",
        controlUrl: "https://controlplane.tailscale.com",
        browseToUrl: "https://login.tailscale.com/a/abc123",
      }),
    });
    await flush();
    await controller.handleCommand({ type: "engine.adminRpc", req: { method: "engine.login" } });
    expect(env.chromeMock.tabs.create).toHaveBeenCalledWith({
      url: "https://login.tailscale.com/a/abc123",
    });

    // 4. Allowed http:// URL when controlUrl itself is http:// (e.g. local Headscale/E2E)
    env.chromeMock.tabs.create.mockClear();
    iwa.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({
        backendState: "NeedsLogin",
        controlUrl: "http://127.0.0.1:8080",
        browseToUrl: "http://127.0.0.1:8080/register/xyz",
      }),
    });
    await flush();
    await controller.handleCommand({ type: "engine.adminRpc", req: { method: "engine.login" } });
    expect(env.chromeMock.tabs.create).toHaveBeenCalledWith({
      url: "http://127.0.0.1:8080/register/xyz",
    });
  });
});
