import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AdminPortInbound,
  EngineStatus,
  computeHandshakeMac,
  defaultTailscalePrefs,
  deriveTailnetSshRelayPort,
  fromBase64Url,
  randomBytes,
  toBase64Url,
} from "@tsproxy/shared";
import { FAIL_CLOSED_NOTIF_ID } from "../src/background/fail-closed-manager.js";
import { FAIL_CLOSED_NOTIFIER_STORAGE_KEY } from "../src/background/fail-closed-notifier.js";
import {
  KEEPALIVE_ALARM_NAME,
  ProxyController,
  SSH_RELAY_SYNC_STORAGE_KEY,
} from "../src/background/proxy-controller.js";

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
  const storageSync = new Map<string, unknown>();
  const onConnectListeners: Array<(port: chrome.runtime.Port) => void> = [];
  const onRemovedListeners: Array<(windowId: number) => void> = [];
  const onNotificationBtnListeners: Array<(notifId: string, btnIdx: number) => void> = [];
  const onProxyChangeListeners: Array<() => void> = [];
  const alarmsCreate = vi.fn(async () => {});
  const alarmsClear = vi.fn(async () => true);
  const windowsCreate = vi.fn(async () => ({ id: 200 } as chrome.windows.Window));
  const windowsRemove = vi.fn(async (id: number) => {
    for (const fn of [...onRemovedListeners]) fn(id);
  });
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
      sync: {
        get: vi.fn(async (keys: string[]) => {
          const out: Record<string, unknown> = {};
          for (const k of keys) {
            if (storageSync.has(k)) out[k] = structuredClone(storageSync.get(k));
          }
          return out;
        }),
        set: vi.fn(async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) storageSync.set(k, structuredClone(v));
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
        onChange: {
          addListener: vi.fn((fn: () => void) => {
            onProxyChangeListeners.push(fn);
          }),
        },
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
      onButtonClicked: {
        addListener: vi.fn((fn: (notifId: string, btnIdx: number) => void) => {
          onNotificationBtnListeners.push(fn);
        }),
      },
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
      port,
      posted,
      emit(msg: AdminPortInbound) {
        for (const fn of msgListeners) fn(msg);
      },
      emitDisconnect() {
        for (const fn of [...discListeners]) fn();
      },
    };
  }

  function emitNotificationClick(notifId: string, btnIdx: number) {
    for (const fn of onNotificationBtnListeners) fn(notifId, btnIdx);
  }

  function emitProxyChange() {
    for (const fn of onProxyChangeListeners) fn();
  }

  return {
    chromeMock,
    storageLocal,
    storageSession,
    storageSync,
    alarmsCreate,
    alarmsClear,
    windowsCreate,
    connectLocalIwa,
    emitNotificationClick,
    emitProxyChange,
  };
}

const realSetImmediate = globalThis.setImmediate;
const realSetTimeout = globalThis.setTimeout;

async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((r) => realSetImmediate(r));
  }
}

describe("ProxyController lifecycle hardening", () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;
  const originalConfig = (globalThis as { __TSPROXY_CONFIG__?: unknown }).__TSPROXY_CONFIG__;
  const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;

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
    if (originalWebSocket === undefined) {
      delete (globalThis as { WebSocket?: unknown }).WebSocket;
    } else {
      (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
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

  it("handles fail-closed notification buttons and ignores unrelated notification IDs", async () => {
    const env = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa = env.connectLocalIwa();
    iwa.emit({ type: "ANNOUNCE", status: makeStatus() });
    await flush();
    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();

    // Trigger fail-closed via Error transition
    iwa.emit({ type: "STATUS_UPDATE", status: makeStatus({ backendState: "Error" }) });
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);

    // Unrelated notification ID is ignored
    env.emitNotificationClick("other-notification", 1);
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(env.windowsCreate).not.toHaveBeenCalled();

    // Button 0 triggers launchOrFocusIwa (relaunch)
    env.emitNotificationClick(FAIL_CLOSED_NOTIF_ID, 0);
    await flush();
    expect(env.chromeMock.windows.update).toHaveBeenCalledWith(50, {
      focused: true,
      state: "normal",
    });

    // Button 1 switches proxy mode to default and clears fail-closed alert
    env.emitNotificationClick(FAIL_CLOSED_NOTIF_ID, 1);
    await flush();
    expect(controller.getSnapshot().proxyMode).toBe("default");
    expect(controller.getSnapshot().failClosedAlert?.active).toBeFalsy();
  });

  it("triggers engine.refreshNetwork when watchdog ping succeeds after a sleep gap", async () => {
    const env = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa = env.connectLocalIwa();
    iwa.emit({ type: "ANNOUNCE", status: makeStatus() });
    await flush();

    // Acknowledge initial proxy.syncMode RPC so its 10s timeout does not trigger a liveness probe at t=10s
    const syncReq = iwa.posted.find(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        (m as { req?: { method?: string } }).req?.method === "proxy.syncMode"
    ) as { req: { reqId: string } } | undefined;
    expect(syncReq).toBeDefined();
    iwa.emit({ type: "RPC_RESPONSE", reqId: syncReq!.req.reqId, ok: true, result: { ok: true } });
    await flush();

    await vi.advanceTimersByTimeAsync(16_000);
    const alarmPromise = controller.handleHealthAlarm();
    await flush();

    const pingReq = iwa.posted.find(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        (m as { req?: { method?: string } }).req?.method === "control.ping"
    ) as { req: { reqId: string } } | undefined;
    expect(pingReq).toBeDefined();

    iwa.emit({
      type: "RPC_RESPONSE",
      reqId: pingReq!.req.reqId,
      ok: true,
      result: { ts: Date.now() },
    });
    await alarmPromise;
    await flush(30);

    const refreshReq = iwa.posted.find(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        (m as { req?: { method?: string } }).req?.method === "engine.refreshNetwork"
    ) as { req: { params: { reason: string; forceReset: boolean } } } | undefined;
    expect(refreshReq?.req.params).toEqual({
      reason: "extension-wake",
      forceReset: true,
    });
  });

  it("clears localEngineDesiredRunning, localEngineId, and health alarm on launch timeout (not installed)", async () => {
    const env = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa = env.connectLocalIwa();
    iwa.emit({ type: "ANNOUNCE", status: makeStatus({ instanceId: "local-inst-9" }) });
    await flush();
    expect(controller.getSnapshot().engines.some((e) => e.id === "local-inst-9")).toBe(true);

    // Drop port cleanly, then launch a new window that never connects
    iwa.emit({ type: "SHUTTING_DOWN" });
    iwa.emitDisconnect();
    await flush();
    env.alarmsClear.mockClear();

    await controller.handleCommand({ type: "engine.launchLocal" });
    await vi.advanceTimersByTimeAsync(8500);
    await flush();

    const snap = controller.getSnapshot();
    expect(snap.localIwaLaunchState).toBe("not_installed");
    expect(env.alarmsClear).toHaveBeenCalledWith(KEEPALIVE_ALARM_NAME);
    const saved = env.storageLocal.get("tsproxyConfig") as {
      localEngineDesiredRunning: boolean;
      localEngineId: string | null;
    };
    expect(saved.localEngineDesiredRunning).toBe(false);
    expect(saved.localEngineId).toBeNull();
  });

  it("engine.setProfileLabel persists label and reconnects remote WS transports without fail-closed", async () => {
    const wsInstances: FakeWs[] = [];
    class FakeWs {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = FakeWs.OPEN;
      binaryType = "arraybuffer";
      sent: Array<string | Uint8Array> = [];
      closedWith: Array<{ code?: number; reason?: string }> = [];
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      constructor(public readonly url: string) {
        wsInstances.push(this);
      }
      send(data: string | Uint8Array) {
        this.sent.push(data);
      }
      close(code?: number, reason?: string) {
        if (this.readyState === FakeWs.CLOSED) return;
        this.readyState = FakeWs.CLOSED;
        this.closedWith.push({ code, reason });
        queueMicrotask(() => this.onclose?.({ code: code ?? 1000, reason: reason ?? "" } as CloseEvent));
      }
      emitMessage(data: string | ArrayBuffer) {
        this.onmessage?.({ data } as MessageEvent);
      }
    }
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWs;

    const secret = randomBytes(32);
    const remoteRec = {
      id: "rem-1",
      clientId: "cid-1",
      port: 61250,
      secret: toBase64Url(secret),
      label: "Host",
      addedAt: Date.now(),
    };
    const env = createControllerEnv({
      proxyMode: "default",
      failSafeMode: "fail_closed",
      theme: "system",
      activeEngineId: null,
      localEngineId: null,
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: false,
      profileLabel: "Before Rename",
      remoteEngines: { "rem-1": remoteRec },
    });
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    // Complete initial WS handshake using real WebCrypto polled with real setTimeout
    const ws1 = wsInstances[0]!;
    const serverNonce = randomBytes(32);
    ws1.emitMessage(
      JSON.stringify({
        type: "hello",
        v: 1,
        instanceId: remoteRec.id,
        serverNonce: toBase64Url(serverNonce),
      })
    );
    const waitReal = async (pred: () => boolean, label: string) => {
      for (let i = 0; i < 2000; i++) {
        if (pred()) return;
        await new Promise<void>((r) => realSetTimeout(r, 1));
      }
      throw new Error(`timeout waiting for ${label}`);
    };
    await waitReal(() => ws1.sent.length >= 1, "auth frame sent");
    const auth1 = JSON.parse(String(ws1.sent[0])) as { clientNonce: string; label: string };
    expect(auth1.label).toBe("Before Rename");
    const serverMac = await computeHandshakeMac(
      fromBase64Url(remoteRec.secret),
      "tsproxy-v1-server-auth",
      fromBase64Url(auth1.clientNonce),
      serverNonce,
      remoteRec.id,
      remoteRec.clientId
    );
    ws1.emitMessage(JSON.stringify({ type: "auth_ok", serverMac: toBase64Url(serverMac) }));
    await waitReal(
      () => controller.getSnapshot().engines.some((e) => e.id === "rem-1" && e.connected),
      "remote engine connected"
    );

    await controller.handleCommand({ type: "engine.setProfileLabel", label: "After Rename" });
    await flush();

    expect(controller.getSnapshot().profileLabel).toBe("After Rename");
    expect((env.storageLocal.get("tsproxyConfig") as { profileLabel: string }).profileLabel).toBe(
      "After Rename"
    );
    expect(ws1.closedWith).toEqual([{ code: 1000, reason: "Label updated" }]);
    expect(wsInstances).toHaveLength(2);
    expect(controller.getSnapshot().failClosedAlert?.active).toBeFalsy();
  });

  it("stops auto-restarting after maxAttempts and restores persisted tunnel mode via init()", async () => {
    // 1. Exhaust AutoRestartPolicy (3 attempts)
    const env1 = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env1.chromeMock;
    const c1 = new ProxyController();
    await c1.handleCommand({ type: "popup.getState" });
    await flush();

    for (let attempt = 0; attempt < 4; attempt++) {
      const iwa = env1.connectLocalIwa(80 + attempt);
      iwa.emit({ type: "ANNOUNCE", status: makeStatus() });
      await flush();
      iwa.emitDisconnect();
      // Grace window (2500ms) + max backoff (10_000ms)
      await vi.advanceTimersByTimeAsync(15_000);
      await flush();
    }
    expect(env1.windowsCreate).toHaveBeenCalledTimes(3);
    expect(c1.getSnapshot().lastError).toContain("Local IWA stopped unexpectedly multiple times");

    // 2. init() with persisted tailnet mode + desired local engine asserts fail-closed at 3s and restarts at 4s + 1.5s
    const env2 = createControllerEnv({
      proxyMode: "tailnet",
      failSafeMode: "fail_closed",
      theme: "system",
      activeEngineId: "local-inst-1",
      localEngineId: "local-inst-1",
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: true,
      profileLabel: "Primary",
      remoteEngines: {},
    });
    (globalThis as { chrome?: unknown }).chrome = env2.chromeMock;
    const c2 = new ProxyController();
    await c2.handleCommand({ type: "popup.getState" });
    await flush();

    expect(c2.getSnapshot().failClosedAlert?.active).toBeFalsy();
    await vi.advanceTimersByTimeAsync(3000);
    await flush();
    expect(c2.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(env2.windowsCreate).not.toHaveBeenCalled();

    // 4000ms init timer schedules auto-restart with 1500ms backoff
    await vi.advanceTimersByTimeAsync(2500);
    await flush();
    expect(env2.windowsCreate).toHaveBeenCalledTimes(1);
  });

  it("serializes overlapping applyEffectiveProxy calls so the latest mode wins", async () => {
    const env = createControllerEnv();
    const order: string[] = [];
    let releaseFirstSet!: () => void;
    let firstSetStarted = false;

    env.chromeMock.proxy.settings.set = vi.fn((details: unknown, cb?: () => void) => {
      const mode = (details as { value?: { mode?: string } }).value?.mode ?? "unknown";
      order.push(`set:${mode}`);
      if (!firstSetStarted) {
        firstSetStarted = true;
        releaseFirstSet = () => cb?.();
        return;
      }
      cb?.();
    });
    env.chromeMock.proxy.settings.clear = vi.fn((_details: unknown, cb?: () => void) => {
      order.push("clear");
      cb?.();
    });
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa = env.connectLocalIwa();
    iwa.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    order.length = 0;

    // Start tailnet apply (blocks inside proxy.settings.set), then switch to default
    const tailnetPromise = controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    expect(order).toEqual(["set:pac_script"]);

    const defaultPromise = controller.handleCommand({ type: "proxy.setMode", mode: "default" });
    await flush();
    // Must not interleave clear before first set completes
    expect(order).toEqual(["set:pac_script"]);

    releaseFirstSet();
    await Promise.all([tailnetPromise, defaultPromise]);
    await flush();

    expect(order).toEqual(["set:pac_script", "clear"]);
    expect(controller.getSnapshot().proxyMode).toBe("default");
  });

  it("suppresses fail-closed notification on attempts #1 and #2 when auto-recovery succeeds, and fires immediately on attempt #3, attempt #4, timeout, relaunch failure, or intentional close", async () => {
    const ackSyncMode = (port: ReturnType<ReturnType<typeof createControllerEnv>["connectLocalIwa"]>) => {
      for (const m of port.posted) {
        if (
          typeof m === "object" &&
          m !== null &&
          (m as { req?: { method?: string } }).req?.method === "proxy.syncMode"
        ) {
          const reqId = (m as { req: { reqId: string } }).req.reqId;
          port.emit({ type: "RPC_RESPONSE", reqId, ok: true, result: { ok: true } });
        }
      }
    };

    // 1. Attempt #1 crash recovers within 12s -> fail-closed immediate, zero toast, minimized background relaunch
    const env1 = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env1.chromeMock;
    const c1 = new ProxyController();
    await c1.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa1 = env1.connectLocalIwa(10);
    iwa1.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    await c1.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    env1.chromeMock.notifications.create.mockClear();
    env1.chromeMock.windows.update.mockClear();

    iwa1.emitDisconnect();
    await vi.advanceTimersByTimeAsync(2500); // disconnect grace
    await flush();
    expect(c1.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(c1.getSnapshot().localAutoRestart).toEqual(
      expect.objectContaining({ status: "scheduled", attempt: 1, maxAttempts: 3 })
    );
    expect(env1.chromeMock.notifications.create).not.toHaveBeenCalled();

    // Auto-restart triggers at +1500ms, minimizes immediately, engine reconnects Running within 12s
    await vi.advanceTimersByTimeAsync(1500);
    await flush();
    expect(env1.windowsCreate).toHaveBeenCalledTimes(1);
    expect(env1.chromeMock.windows.update).toHaveBeenCalledWith(200, { state: "minimized" });
    expect(c1.getSnapshot().localAutoRestart).toEqual({
      status: "relaunching",
      attempt: 1,
      maxAttempts: 3,
      retryAt: null,
    });
    const iwa1Recovered = env1.connectLocalIwa(11);
    iwa1Recovered.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    expect(c1.getSnapshot().failClosedAlert?.active).toBeFalsy();
    expect(c1.getSnapshot().localAutoRestart).toBeNull();

    ackSyncMode(iwa1Recovered);
    await flush();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(env1.chromeMock.notifications.create).not.toHaveBeenCalled();

    // 2. Second crash within the 5-minute window (attempt #2) also suppresses toast when recovering cleanly
    iwa1Recovered.emitDisconnect();
    await vi.advanceTimersByTimeAsync(2500);
    await flush();
    expect(c1.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(c1.getSnapshot().localAutoRestart).toEqual(
      expect.objectContaining({ status: "scheduled", attempt: 2, maxAttempts: 3 })
    );
    expect(env1.chromeMock.notifications.create).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(4000); // attempt #2 backoff
    await flush();
    expect(env1.windowsCreate).toHaveBeenCalledTimes(2);
    const iwa1Recovered2 = env1.connectLocalIwa(12);
    iwa1Recovered2.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    expect(c1.getSnapshot().failClosedAlert?.active).toBeFalsy();
    expect(c1.getSnapshot().localAutoRestart).toBeNull();
    ackSyncMode(iwa1Recovered2);
    await flush();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(env1.chromeMock.notifications.create).not.toHaveBeenCalled();

    // 3. Third crash within the 5-minute window (attempt #3) notifies immediately with auto-retry wording
    iwa1Recovered2.emitDisconnect();
    await vi.advanceTimersByTimeAsync(2500);
    await flush();
    expect(c1.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(c1.getSnapshot().localAutoRestart).toEqual(
      expect.objectContaining({ status: "scheduled", attempt: 3, maxAttempts: 3 })
    );
    expect(env1.chromeMock.notifications.create).toHaveBeenCalledTimes(1);
    expect(env1.chromeMock.notifications.create).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        message: expect.stringContaining("Retrying automatically in 10s (attempt 3 of 3)"),
      })
    );

    await vi.advanceTimersByTimeAsync(10_000); // attempt #3 backoff
    await flush();
    expect(env1.windowsCreate).toHaveBeenCalledTimes(3);
    const iwa1Recovered3 = env1.connectLocalIwa(13);
    iwa1Recovered3.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    env1.chromeMock.notifications.create.mockClear();

    // 4. Fourth crash (attempt #4, budget exhausted) notifies immediately with exhausted wording
    iwa1Recovered3.emitDisconnect();
    await vi.advanceTimersByTimeAsync(2500);
    await flush();
    expect(c1.getSnapshot().localAutoRestart).toEqual({
      status: "exhausted",
      attempt: 3,
      maxAttempts: 3,
      retryAt: null,
    });
    expect(env1.chromeMock.notifications.create).toHaveBeenCalledTimes(1);
    expect(env1.chromeMock.notifications.create).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        message: expect.stringContaining("Automatic recovery paused after 3 crashes"),
      })
    );

    // 5a. Attempt #1 crash that connects during relaunch but stays in "Starting" notifies at exact 12s
    const env2 = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env2.chromeMock;
    const c2 = new ProxyController();
    await c2.handleCommand({ type: "popup.getState" });
    await flush();
    const iwa2 = env2.connectLocalIwa(20);
    iwa2.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    await c2.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    env2.chromeMock.notifications.create.mockClear();

    iwa2.emitDisconnect();
    await vi.advanceTimersByTimeAsync(2500);
    await flush();
    expect(env2.chromeMock.notifications.create).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500); // auto-restart launches window
    await flush();
    const iwa2Recovered = env2.connectLocalIwa(21);
    iwa2Recovered.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Starting" }) });
    await flush();
    for (const m of iwa2Recovered.posted) {
      if (
        typeof m === "object" &&
        m !== null &&
        (m as { req?: { method?: string } }).req?.method === "proxy.syncMode"
      ) {
        const reqId = (m as { req: { reqId: string } }).req.reqId;
        iwa2Recovered.emit({ type: "RPC_RESPONSE", reqId, ok: true, result: { ok: true } });
      }
    }
    await flush();
    await vi.advanceTimersByTimeAsync(10_499);
    expect(env2.chromeMock.notifications.create).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(env2.chromeMock.notifications.create).toHaveBeenCalledTimes(1);

    // 3b. Relaunched window never connects -> launch verify timeout (8000ms) flushes early at +9500ms
    const env2b = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env2b.chromeMock;
    const c2b = new ProxyController();
    await c2b.handleCommand({ type: "popup.getState" });
    await flush();
    const iwa2b = env2b.connectLocalIwa(22);
    iwa2b.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    await c2b.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    env2b.chromeMock.notifications.create.mockClear();

    iwa2b.emitDisconnect();
    await vi.advanceTimersByTimeAsync(2500);
    await flush();
    expect(env2b.chromeMock.notifications.create).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500); // auto-restart launches window; no port connects
    await flush();
    await vi.advanceTimersByTimeAsync(7999);
    expect(env2b.chromeMock.notifications.create).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(env2b.chromeMock.notifications.create).toHaveBeenCalledTimes(1);

    // 4. Relaunch failure flushes pending notification immediately
    const env3 = createControllerEnv();
    env3.windowsCreate.mockRejectedValueOnce(new Error("launch failed"));
    (globalThis as { chrome?: unknown }).chrome = env3.chromeMock;
    const c3 = new ProxyController();
    await c3.handleCommand({ type: "popup.getState" });
    await flush();
    const iwa3 = env3.connectLocalIwa(30);
    iwa3.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    await c3.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    env3.chromeMock.notifications.create.mockClear();

    iwa3.emitDisconnect();
    await vi.advanceTimersByTimeAsync(2500);
    await flush();
    expect(env3.chromeMock.notifications.create).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500); // auto-restart fires and fails
    await flush();
    expect(env3.chromeMock.notifications.create).toHaveBeenCalledTimes(1);

    // 5. Intentional SHUTTING_DOWN notifies immediately
    const env4 = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env4.chromeMock;
    const c4 = new ProxyController();
    await c4.handleCommand({ type: "popup.getState" });
    await flush();
    const iwa4 = env4.connectLocalIwa(40);
    iwa4.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    await c4.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    env4.chromeMock.notifications.create.mockClear();

    iwa4.emit({ type: "SHUTTING_DOWN" });
    iwa4.emitDisconnect();
    await flush();
    expect(c4.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(env4.chromeMock.notifications.create).toHaveBeenCalledTimes(1);
  });

  it("focuses local IWA and sends requestLocalNetworkPermission RPC on engine.focusLocal", async () => {
    const env = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa = env.connectLocalIwa(77);
    iwa.emit({ type: "ANNOUNCE", status: makeStatus() });
    await flush();

    const focusPromise = controller.handleCommand({
      type: "engine.focusLocal",
      requestLocalNetworkPermission: true,
    });
    await flush();
    const res = await focusPromise;

    expect(res).toEqual({ ok: true, windowId: 77 });
    expect(env.chromeMock.windows.update).toHaveBeenCalledWith(77, {
      focused: true,
      state: "normal",
    });
    expect(iwa.posted).toContainEqual(
      expect.objectContaining({
        type: "RPC_REQUEST",
        req: expect.objectContaining({ method: "engine.requestLocalNetworkPermission" }),
      })
    );
  });

  it("skips auto-minimize on restart when local-network permission is prompt, but minimizes when granted", async () => {
    const env1 = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env1.chromeMock;
    const c1 = new ProxyController();
    await c1.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa1 = env1.connectLocalIwa(60);
    iwa1.emit({ type: "ANNOUNCE", status: makeStatus() });
    await flush();
    // Minimize once so auto-restart sets pendingMinimizeOnAutoRestart = true
    await c1.handleCommand({ type: "engine.minimizeLocal" });
    env1.chromeMock.windows.update.mockClear();

    iwa1.emitDisconnect();
    await vi.advanceTimersByTimeAsync(4000);
    await flush();
    expect(env1.windowsCreate).toHaveBeenCalledTimes(1);
    const iwa1Recovered = env1.connectLocalIwa(61);
    iwa1Recovered.emit({
      type: "ANNOUNCE",
      status: makeStatus({
        udpDiag: {
          available: true,
          enabled: false,
          activeSockets: 0,
          txPackets: 0,
          rxPackets: 0,
          txDropped: 0,
          rxDropped: 0,
          txErrors: 0,
          rebinds: 0,
          localNetworkPermission: "prompt",
          lastError: "Local network permission required for direct P2P",
        },
      }),
    });
    await flush();
    expect(env1.chromeMock.windows.update).not.toHaveBeenCalledWith(61, { state: "minimized" });

    // Contrast: when local-network permission is granted, auto-minimize still runs
    const env2 = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env2.chromeMock;
    const c2 = new ProxyController();
    await c2.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa2 = env2.connectLocalIwa(70);
    iwa2.emit({ type: "ANNOUNCE", status: makeStatus() });
    await flush();
    await c2.handleCommand({ type: "engine.minimizeLocal" });
    env2.chromeMock.windows.update.mockClear();

    iwa2.emitDisconnect();
    await vi.advanceTimersByTimeAsync(4000);
    await flush();
    expect(env2.windowsCreate).toHaveBeenCalledTimes(1);
    const iwa2Recovered = env2.connectLocalIwa(71);
    iwa2Recovered.emit({
      type: "ANNOUNCE",
      status: makeStatus({
        udpDiag: {
          available: true,
          enabled: true,
          activeSockets: 2,
          txPackets: 1,
          rxPackets: 1,
          txDropped: 0,
          rxDropped: 0,
          txErrors: 0,
          rebinds: 0,
          localNetworkPermission: "granted",
          lastError: null,
        },
      }),
    });
    await flush();
    expect(env2.chromeMock.windows.update).toHaveBeenCalledWith(71, { state: "minimized" });
  });

  it("delays fail-closed toast when backendState transitions to Starting and suppresses it on recovery", async () => {
    const env = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa = env.connectLocalIwa(50);
    iwa.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    env.chromeMock.notifications.create.mockClear();

    iwa.emit({ type: "STATUS_UPDATE", status: makeStatus({ backendState: "Starting" }) });
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(controller.getSnapshot().failClosedAlert?.reason).toBe("Active engine restarting");
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();

    iwa.emit({ type: "STATUS_UPDATE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBeFalsy();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();
  });

  it("uses Start Engine notification button and sends engine.up when local engine is paused", async () => {
    const env = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa = env.connectLocalIwa(50);
    iwa.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    env.chromeMock.notifications.create.mockClear();
    env.chromeMock.windows.update.mockClear();
    iwa.posted.length = 0;

    iwa.emit({ type: "STATUS_UPDATE", status: makeStatus({ backendState: "Stopped" }) });
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(controller.getSnapshot().failClosedAlert?.reason).toBe("Active engine paused");
    expect(env.chromeMock.notifications.create).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        buttons: [{ title: "Start Engine" }, { title: "Switch to Default" }],
      })
    );

    // Trigger recovery via failClosed.recover action: "start"
    const recoverPromise = controller.handleCommand({
      type: "failClosed.recover",
      action: "start",
    });
    await flush();
    const upReq1 = iwa.posted.find(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        (m as { req?: { method?: string } }).req?.method === "engine.up"
    ) as { req: { reqId: string } } | undefined;
    expect(upReq1).toBeDefined();
    iwa.emit({ type: "RPC_RESPONSE", reqId: upReq1!.req.reqId, ok: true, result: { ok: true } });
    await recoverPromise;
    expect(env.chromeMock.windows.update).not.toHaveBeenCalled();

    // Trigger recovery via notification button 0
    iwa.posted.length = 0;
    env.emitNotificationClick("tsproxy-fail-closed", 0);
    await flush();
    const upReq2 = iwa.posted.find(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        (m as { req?: { method?: string } }).req?.method === "engine.up"
    ) as { req: { reqId: string } } | undefined;
    expect(upReq2).toBeDefined();
    iwa.emit({ type: "RPC_RESPONSE", reqId: upReq2!.req.reqId, ok: true, result: { ok: true } });
    await flush();
    expect(env.chromeMock.windows.update).not.toHaveBeenCalled();
  });

  it("defers startup and health-alarm auto-launch while zero windows exist until windows.onCreated fires", async () => {
    const onCreatedListeners: Array<(win: chrome.windows.Window) => void> = [];
    const env = createControllerEnv({
      proxyMode: "tailnet",
      failSafeMode: "fail_closed",
      theme: "system",
      activeEngineId: "local-inst-1",
      localEngineId: "local-inst-1",
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: true,
      profileLabel: "Primary",
      remoteEngines: {},
    });
    const windowsGetAll = vi.fn(async () => [] as chrome.windows.Window[]);
    const chromeWithWindows = {
      ...env.chromeMock,
      windows: {
        ...env.chromeMock.windows,
        getAll: windowsGetAll,
        onCreated: {
          addListener: (fn: (win: chrome.windows.Window) => void) => {
            onCreatedListeners.push(fn);
          },
          removeListener: (fn: (win: chrome.windows.Window) => void) => {
            const idx = onCreatedListeners.indexOf(fn);
            if (idx >= 0) onCreatedListeners.splice(idx, 1);
          },
        },
      },
    };
    (globalThis as { chrome?: unknown }).chrome = chromeWithWindows;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await controller.handleStartup();
    await controller.handleHealthAlarm();
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();

    // Still zero windows -> no IWA window created
    expect(env.windowsCreate).not.toHaveBeenCalled();
    expect(onCreatedListeners.length).toBe(1);

    // User opens Chrome window (e.g. after Full Restore prompt)
    windowsGetAll.mockResolvedValue([{ id: 1 } as chrome.windows.Window]);
    onCreatedListeners[0]!({ id: 1 } as chrome.windows.Window);
    await flush();

    // Settle delay is 2500ms before launching minimized
    await vi.advanceTimersByTimeAsync(2499);
    expect(env.windowsCreate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(env.windowsCreate).toHaveBeenCalledTimes(1);
    expect(env.chromeMock.windows.update).toHaveBeenCalledWith(200, { state: "minimized" });
    // Top-level MV3 listener stays registered, and a second onCreated event does not relaunch.
    expect(onCreatedListeners.length).toBe(1);
    onCreatedListeners[0]!({ id: 2 } as chrome.windows.Window);
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(env.windowsCreate).toHaveBeenCalledTimes(1);
  });

  it("holds fail-closed toast indefinitely while zero windows exist at boot, starts fresh 12s grace on first window, and fires if unrecovered", async () => {
    const onCreatedListeners: Array<(win: chrome.windows.Window) => void> = [];
    const env = createControllerEnv({
      proxyMode: "tailnet",
      failSafeMode: "fail_closed",
      theme: "system",
      activeEngineId: "local-inst-1",
      localEngineId: "local-inst-1",
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: true,
      profileLabel: "Primary",
      remoteEngines: {},
    });
    const windowsGetAll = vi.fn(async () => [] as chrome.windows.Window[]);
    (globalThis as { chrome?: unknown }).chrome = {
      ...env.chromeMock,
      windows: {
        ...env.chromeMock.windows,
        getAll: windowsGetAll,
        onCreated: {
          addListener: (fn: (win: chrome.windows.Window) => void) => {
            onCreatedListeners.push(fn);
          },
          removeListener: (fn: (win: chrome.windows.Window) => void) => {
            const idx = onCreatedListeners.indexOf(fn);
            if (idx >= 0) onCreatedListeners.splice(idx, 1);
          },
        },
      },
    };

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await controller.handleStartup();

    // Sit at login / Full Restore for 60s (past 3s fail-closed + 12s grace + health alarm)
    await vi.advanceTimersByTimeAsync(60_000);
    await controller.handleHealthAlarm();
    await flush();

    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(env.windowsCreate).not.toHaveBeenCalled();
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();

    // First window opens -> fresh 12s grace window starts
    windowsGetAll.mockResolvedValue([{ id: 1 } as chrome.windows.Window]);
    onCreatedListeners[0]!({ id: 1 } as chrome.windows.Window);
    await flush();
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();

    // Relaunch happens at +2500ms; engine connects Running within 12s -> 0 toasts total
    await vi.advanceTimersByTimeAsync(2500);
    await flush();
    expect(env.windowsCreate).toHaveBeenCalledTimes(1);
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();

    const iwa = env.connectLocalIwa(200);
    iwa.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    for (const m of iwa.posted) {
      if (
        typeof m === "object" &&
        m !== null &&
        (m as { req?: { method?: string } }).req?.method === "proxy.syncMode"
      ) {
        const reqId = (m as { req: { reqId: string } }).req.reqId;
        iwa.emit({ type: "RPC_RESPONSE", reqId, ok: true, result: { ok: true } });
      }
    }
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBeFalsy();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();

    // Cleanly close first controller's port so its heartbeat watchdog doesn't leak into controller2
    iwa.emit({ type: "SHUTTING_DOWN" });
    iwa.emitDisconnect();
    await flush();

    // Contrast: unrecovered after first window opens -> toast fires at +12s from window creation
    const onCreatedListeners2: Array<(win: chrome.windows.Window) => void> = [];
    const env2 = createControllerEnv({
      proxyMode: "tailnet",
      failSafeMode: "fail_closed",
      theme: "system",
      activeEngineId: "local-inst-1",
      localEngineId: "local-inst-1",
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: true,
      profileLabel: "Primary",
      remoteEngines: {},
    });
    const windowsGetAll2 = vi.fn(async () => [] as chrome.windows.Window[]);
    (globalThis as { chrome?: unknown }).chrome = {
      ...env2.chromeMock,
      windows: {
        ...env2.chromeMock.windows,
        getAll: windowsGetAll2,
        onCreated: {
          addListener: (fn: (win: chrome.windows.Window) => void) => {
            onCreatedListeners2.push(fn);
          },
          removeListener: (fn: (win: chrome.windows.Window) => void) => {
            const idx = onCreatedListeners2.indexOf(fn);
            if (idx >= 0) onCreatedListeners2.splice(idx, 1);
          },
        },
      },
    };
    const controller2 = new ProxyController();
    await controller2.handleCommand({ type: "popup.getState" });
    await controller2.handleStartup();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(env2.chromeMock.notifications.create).not.toHaveBeenCalled();

    windowsGetAll2.mockResolvedValue([{ id: 1 } as chrome.windows.Window]);
    onCreatedListeners2[0]!({ id: 1 } as chrome.windows.Window);
    await flush();
    await vi.advanceTimersByTimeAsync(2500);
    await flush();
    const iwa2 = env2.connectLocalIwa(200);
    iwa2.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Starting" }) });
    await flush();
    for (const m of iwa2.posted) {
      if (
        typeof m === "object" &&
        m !== null &&
        (m as { req?: { method?: string } }).req?.method === "proxy.syncMode"
      ) {
        const reqId = (m as { req: { reqId: string } }).req.reqId;
        iwa2.emit({ type: "RPC_RESPONSE", reqId, ok: true, result: { ok: true } });
      }
    }
    await flush();
    await vi.advanceTimersByTimeAsync(9_499);
    expect(env2.chromeMock.notifications.create).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(env2.chromeMock.notifications.create).toHaveBeenCalledTimes(1);
  });

  it("suppresses fail-closed toast when the first window opens within 3s of boot and auto-launch connects", async () => {
    const onCreatedListeners: Array<(win: chrome.windows.Window) => void> = [];
    const env = createControllerEnv({
      proxyMode: "tailnet",
      failSafeMode: "fail_closed",
      theme: "system",
      activeEngineId: "local-inst-1",
      localEngineId: "local-inst-1",
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: true,
      profileLabel: "Primary",
      remoteEngines: {},
    });
    const windowsGetAll = vi.fn(async () => [] as chrome.windows.Window[]);
    (globalThis as { chrome?: unknown }).chrome = {
      ...env.chromeMock,
      windows: {
        ...env.chromeMock.windows,
        getAll: windowsGetAll,
        onCreated: {
          addListener: (fn: (win: chrome.windows.Window) => void) => {
            onCreatedListeners.push(fn);
          },
          removeListener: (fn: (win: chrome.windows.Window) => void) => {
            const idx = onCreatedListeners.indexOf(fn);
            if (idx >= 0) onCreatedListeners.splice(idx, 1);
          },
        },
      },
    };

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await controller.handleStartup();

    // First window opens at t=1000ms (schedules auto-restart for t=3500ms)
    await vi.advanceTimersByTimeAsync(1000);
    windowsGetAll.mockResolvedValue([{ id: 1 } as chrome.windows.Window]);
    onCreatedListeners[0]!({ id: 1 } as chrome.windows.Window);
    await flush();

    // At t=3000ms init() asserts fail-closed, but toast must remain suppressed
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();

    // At t=3500ms engine launches; at t=4000ms engine announces Running -> 0 toasts total
    await vi.advanceTimersByTimeAsync(500);
    await flush();
    expect(env.windowsCreate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    const iwa = env.connectLocalIwa(200);
    iwa.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    for (const m of iwa.posted) {
      if (
        typeof m === "object" &&
        m !== null &&
        (m as { req?: { method?: string } }).req?.method === "proxy.syncMode"
      ) {
        const reqId = (m as { req: { reqId: string } }).req.reqId;
        iwa.emit({ type: "RPC_RESPONSE", reqId, ok: true, result: { ok: true } });
      }
    }
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBeFalsy();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();
  });

  it("suppresses fail-closed toast across transient Stopped -> Starting -> Running on crash relaunch, then notifies on Running -> Stopped pause", async () => {
    const env = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    const iwa = env.connectLocalIwa(50);
    iwa.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    env.chromeMock.notifications.create.mockClear();

    // Crash and auto-restart
    iwa.emitDisconnect();
    await vi.advanceTimersByTimeAsync(2500);
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1500);
    await flush();
    const iwaRecovered = env.connectLocalIwa(51);
    iwaRecovered.emit({ type: "ANNOUNCE", status: makeStatus({ backendState: "Stopped" }) });
    await flush();
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();

    iwaRecovered.emit({ type: "STATUS_UPDATE", status: makeStatus({ backendState: "Starting" }) });
    await flush();
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();

    iwaRecovered.emit({ type: "STATUS_UPDATE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBeFalsy();
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();

    // Subsequent user pause (Running -> Stopped) fires immediate Start Engine toast
    iwaRecovered.emit({ type: "STATUS_UPDATE", status: makeStatus({ backendState: "Stopped" }) });
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(env.chromeMock.notifications.create).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        message: expect.stringContaining("Active engine is paused"),
        buttons: [{ title: "Start Engine" }, { title: "Switch to Default" }],
      })
    );
  });

  it("registers MV3 event listeners synchronously, guards auto-restart re-entry, and clears stuck relaunching on close", async () => {
    const env = createControllerEnv({
      proxyMode: "tailnet",
      failSafeMode: "fail_closed",
      activeEngineId: "local-inst-1",
      localEngineId: "local-inst-1",
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: true,
      profileLabel: "Secondary Profile",
      remoteEngines: {},
    });
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    // Listeners must be attached synchronously in constructor before init() resolves
    expect(env.chromeMock.proxy.settings.onChange.addListener).toHaveBeenCalledTimes(1);
    expect(env.chromeMock.permissions.onAdded.addListener).toHaveBeenCalledTimes(1);
    expect(env.chromeMock.permissions.onRemoved.addListener).toHaveBeenCalledTimes(1);
    expect(env.chromeMock.notifications.onButtonClicked.addListener).toHaveBeenCalledTimes(1);

    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    // Advance past startup recovery (4s) + first auto-restart delay (1.5s)
    await vi.advanceTimersByTimeAsync(4000);
    await flush();
    await vi.advanceTimersByTimeAsync(1500);
    await flush();
    expect(env.windowsCreate).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().localAutoRestart?.status).toBe("relaunching");

    // Health alarm while relaunching must NOT start a second launch or overwrite relaunching state
    await controller.handleHealthAlarm();
    await flush();
    expect(env.windowsCreate).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().localAutoRestart?.status).toBe("relaunching");

    // Closing the relaunch window before connect clears stuck relaunching state
    await env.chromeMock.windows.remove(200);
    await flush();
    expect(controller.getSnapshot().localAutoRestart).toBeNull();
  });

  it("handles __local__ pre-announce, refuses setProxyMode on non-Running engine, clears fail-closed on selectActive/removeRemote, and reapplies on regain control", async () => {
    const env = createControllerEnv({
      proxyMode: "default",
      failSafeMode: "fail_closed",
      activeEngineId: "__local__",
      localEngineId: null,
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: false,
      profileLabel: "Secondary Profile",
      remoteEngines: {
        "remote-1": {
          id: "remote-1",
          clientId: "cid-1",
          port: 61900,
          secret: toBase64Url(randomBytes(32)),
          label: "Remote 1",
          addedAt: 1,
        },
      },
    });
    // Stub WebSocket so RemoteWsTransport stays inert
    const wsInstances: Array<{
      onclose: ((ev: CloseEvent) => void) | null;
      onmessage: ((ev: MessageEvent) => void) | null;
      onerror: (() => void) | null;
      sent: unknown[];
      readyState: number;
      binaryType: string;
      send: (d: unknown) => void;
      close: () => void;
    }> = [];
    (globalThis as { WebSocket?: unknown }).WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      binaryType = "arraybuffer";
      onclose: ((ev: CloseEvent) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      sent: unknown[] = [];
      constructor() {
        wsInstances.push(this);
      }
      send(d: unknown) {
        this.sent.push(d);
      }
      close() {}
    };
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    // 1. __local__ resolves local status and updates activeEngineId to instanceId on ANNOUNCE
    const iwa = env.connectLocalIwa(70);
    iwa.emit({ type: "ANNOUNCE", status: makeStatus({ instanceId: "real-local-id", backendState: "Stopped" }) });
    await flush();
    expect(controller.getSnapshot().activeEngineId).toBe("real-local-id");

    // 2. setProxyMode("tailnet" | "exit_node") refuses non-Running engine
    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    expect(controller.getSnapshot().proxyMode).toBe("default");
    expect(controller.getSnapshot().lastError).toContain("must be running");

    await controller.handleCommand({ type: "proxy.setMode", mode: "exit_node" });
    await flush();
    expect(controller.getSnapshot().proxyMode).toBe("default");
    expect(controller.getSnapshot().lastError).toContain("must be running");

    // Switch to Running and tailnet mode, then select offline remote-1 -> fail-closed
    iwa.emit({ type: "STATUS_UPDATE", status: makeStatus({ instanceId: "real-local-id", backendState: "Running" }) });
    await flush();
    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    expect(controller.getSnapshot().proxyMode).toBe("tailnet");

    await controller.handleCommand({ type: "engine.selectActive", engineId: "remote-1" });
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);

    // Selecting ready local engine clears fail-closed
    await controller.handleCommand({ type: "engine.selectActive", engineId: "real-local-id" });
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBeFalsy();

    // Fail-closed via remote-1 again, then removeRemote falls back to ready local engine & clears fail-closed
    await controller.handleCommand({ type: "engine.selectActive", engineId: "remote-1" });
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);
    await controller.handleCommand({ type: "engine.removeRemote", engineId: "remote-1" });
    await flush();
    expect(controller.getSnapshot().activeEngineId).toBe("real-local-id");
    expect(controller.getSnapshot().failClosedAlert?.active).toBeFalsy();

    // 3. onEnvChange regaining proxy control re-applies effective proxy
    let levelOfControl = "controlled_by_other_extensions";
    env.chromeMock.proxy.settings.get = vi.fn(
      (_d: unknown, cb: (r: chrome.types.ChromeSettingGetResultDetails) => void) =>
        cb({
          value: { mode: "system" },
          levelOfControl: levelOfControl as chrome.types.LevelOfControl,
        })
    );
    env.emitProxyChange();
    await flush();
    expect(controller.getSnapshot().preflight.proxyLevelOfControl).toBe(
      "controlled_by_other_extensions"
    );

    env.chromeMock.proxy.settings.set.mockClear();
    levelOfControl = "controllable_by_this_extension";
    env.emitProxyChange();
    await flush();
    expect(env.chromeMock.proxy.settings.set).toHaveBeenCalledTimes(1);
    expect(wsInstances.length).toBeGreaterThanOrEqual(0);
  });

  it("restores autoRestartAttempts, startupDeferredReason, and failClosedNotifierState across SW wake", async () => {
    const now = Date.now();
    const onCreatedListeners: Array<(win: chrome.windows.Window) => void> = [];
    const env = createControllerEnv({
      proxyMode: "tailnet",
      failSafeMode: "fail_closed",
      theme: "system",
      activeEngineId: "local-inst-1",
      localEngineId: "local-inst-1",
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: true,
      profileLabel: "Primary",
      remoteEngines: {},
    });
    env.storageSession.set("autoRestartAttempts", [now - 5_000, now - 4_000, now - 3_000]);
    env.storageSession.set("startupDeferredReason", "Engine offline before SW sleep");
    env.storageSession.set("failClosedAlert", {
      active: true,
      reason: "Engine offline before SW sleep",
      targetMode: "tailnet",
      at: now - 10_000,
    });
    env.storageSession.set(FAIL_CLOSED_NOTIFIER_STORAGE_KEY, {
      shown: true,
      shownSpec: {
        message: "Engine offline before SW sleep. Targeted traffic is blocked.",
        primaryAction: "relaunch",
        hasLocalEngine: true,
        updateKey: "default:Engine offline before SW sleep",
      },
      lastAlertAt: now - 10_000,
    });
    (globalThis as { chrome?: unknown }).chrome = {
      ...env.chromeMock,
      windows: {
        ...env.chromeMock.windows,
        getAll: vi.fn(async () => [] as chrome.windows.Window[]),
        onCreated: {
          addListener: (fn: (win: chrome.windows.Window) => void) => {
            onCreatedListeners.push(fn);
          },
          removeListener: (fn: (win: chrome.windows.Window) => void) => {
            const idx = onCreatedListeners.indexOf(fn);
            if (idx >= 0) onCreatedListeners.splice(idx, 1);
          },
        },
      },
    };

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    // Already-shown persisted notification should not be re-created on wake.
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();
    expect(onCreatedListeners.length).toBe(1);

    // Firing windows.onCreated consumes restored startupDeferredReason and hits exhausted autoRestartAttempts.
    onCreatedListeners[0]!({ id: 1 } as chrome.windows.Window);
    await vi.advanceTimersByTimeAsync(3_000);
    await flush();

    expect(env.windowsCreate).not.toHaveBeenCalled();
    expect(controller.getSnapshot().localAutoRestart?.status).toBe("exhausted");
    expect(env.storageSession.has("startupDeferredReason")).toBe(false);
    // Escalates persisted notification to exhausted copy via specChanged(updateKey).
    expect(env.chromeMock.notifications.create).toHaveBeenCalledTimes(1);
    const notifOpts = env.chromeMock.notifications.create.mock.calls[0]?.[1] as {
      message?: string;
    };
    expect(notifOpts.message).toContain("Automatic recovery paused after 3 crashes");

    // Verify fresh controller also relaunches on windows.onCreated when attempts are not exhausted.
    const env2 = createControllerEnv({
      proxyMode: "tailnet",
      failSafeMode: "fail_closed",
      theme: "system",
      activeEngineId: "local-inst-1",
      localEngineId: "local-inst-1",
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: true,
      profileLabel: "Primary",
      remoteEngines: {},
    });
    const onCreated2: Array<(win: chrome.windows.Window) => void> = [];
    env2.storageSession.set("startupDeferredReason", "Deferred across wake");
    (globalThis as { chrome?: unknown }).chrome = {
      ...env2.chromeMock,
      windows: {
        ...env2.chromeMock.windows,
        getAll: vi.fn(async () => [] as chrome.windows.Window[]),
        onCreated: {
          addListener: (fn: (win: chrome.windows.Window) => void) => {
            onCreated2.push(fn);
          },
          removeListener: vi.fn(),
        },
      },
    };
    const controller2 = new ProxyController();
    await controller2.handleCommand({ type: "popup.getState" });
    onCreated2[0]!({ id: 10 } as chrome.windows.Window);
    await vi.advanceTimersByTimeAsync(2_500);
    await flush();
    expect(env2.windowsCreate).toHaveBeenCalledTimes(1);
  });

  it("bounds localEngineBooting grace to 5s on ANNOUNCE(Stopped) before switching notification to Start Engine", async () => {
    const env = createControllerEnv({
      proxyMode: "tailnet",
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
    await controller.handleCommand({ type: "popup.getState" });
    await flush();

    // Activate fail-closed (via 3s wake timer).
    await vi.advanceTimersByTimeAsync(3_000);
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);

    // Local IWA announces Stopped (e.g. cold boot before Go/WASM enters Starting).
    const iwa = env.connectLocalIwa(70);
    iwa.emit({
      type: "ANNOUNCE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Stopped", socksPort: null }),
    });
    await flush();

    // During the 5s boot grace, notification stays suppressed (not "Start Engine" yet).
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(4_999);
    await flush();
    expect(env.chromeMock.notifications.create).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(env.chromeMock.notifications.create).toHaveBeenCalledTimes(1);
    const notifOpts = env.chromeMock.notifications.create.mock.calls[0]?.[1] as {
      buttons?: Array<{ title: string }>;
      message?: string;
    };
    expect(notifOpts.buttons?.[0]?.title).toBe("Start Engine");
    expect(notifOpts.message).toContain("paused");

    // Also verify ANNOUNCE(Starting) -> STATUS_UPDATE(Stopped) starts a single non-extended 5s grace
    // and recovers cleanly with 0 toasts when Running arrives within 5s.
    const env2 = createControllerEnv({
      proxyMode: "tailnet",
      failSafeMode: "fail_closed",
      theme: "system",
      activeEngineId: "local-inst-1",
      localEngineId: "local-inst-1",
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: true,
      profileLabel: "Primary",
      remoteEngines: {},
    });
    (globalThis as { chrome?: unknown }).chrome = env2.chromeMock;
    const c2 = new ProxyController();
    await c2.handleCommand({ type: "popup.getState" });
    await vi.advanceTimersByTimeAsync(3_000);
    await flush();
    expect(c2.getSnapshot().failClosedAlert?.active).toBe(true);

    const iwa2 = env2.connectLocalIwa(71);
    iwa2.emit({
      type: "ANNOUNCE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Starting", socksPort: null }),
    });
    await flush();
    iwa2.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Stopped", socksPort: null }),
    });
    await flush();
    await vi.advanceTimersByTimeAsync(2_000);
    // Second Stopped heartbeat must not extend the 5s grace timer.
    iwa2.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Stopped", socksPort: null }),
    });
    await flush();
    expect(env2.chromeMock.notifications.create).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_999);
    await flush();
    expect(env2.chromeMock.notifications.create).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(env2.chromeMock.notifications.create).toHaveBeenCalledTimes(1);
    const notifOpts2 = env2.chromeMock.notifications.create.mock.calls[0]?.[1] as {
      buttons?: Array<{ title: string }>;
    };
    expect(notifOpts2.buttons?.[0]?.title).toBe("Start Engine");

    // Third controller: ANNOUNCE(Starting) -> STATUS_UPDATE(Stopped) -> Running within 5s -> 0 toasts.
    const env3 = createControllerEnv({
      proxyMode: "tailnet",
      failSafeMode: "fail_closed",
      theme: "system",
      activeEngineId: "local-inst-1",
      localEngineId: "local-inst-1",
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: true,
      profileLabel: "Primary",
      remoteEngines: {},
    });
    (globalThis as { chrome?: unknown }).chrome = env3.chromeMock;
    const c3 = new ProxyController();
    await c3.handleCommand({ type: "popup.getState" });
    await vi.advanceTimersByTimeAsync(3_000);
    await flush();
    const iwa3 = env3.connectLocalIwa(72);
    iwa3.emit({
      type: "ANNOUNCE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Starting", socksPort: null }),
    });
    await flush();
    iwa3.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Stopped", socksPort: null }),
    });
    await flush();
    await vi.advanceTimersByTimeAsync(1_500);
    iwa3.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Running", socksPort: 41234 }),
    });
    await flush();
    expect(env3.chromeMock.notifications.create).not.toHaveBeenCalled();
  });

  it("holds pendingTailnetAutoSwitch until engine reaches Running with valid socksPort", async () => {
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
    await controller.handleCommand({ type: "popup.getState" });

    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    await flush();
    expect(controller.getSnapshot().proxyMode).toBe("default");
    expect(env.windowsCreate).toHaveBeenCalledTimes(1);

    const iwa = env.connectLocalIwa(200);
    iwa.emit({
      type: "ANNOUNCE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Stopped", socksPort: null }),
    });
    await flush();
    expect(controller.getSnapshot().proxyMode).toBe("default");
    expect(controller.getSnapshot().failClosedAlert).toBeNull();

    iwa.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Starting", socksPort: null }),
    });
    await flush();
    expect(controller.getSnapshot().proxyMode).toBe("default");
    expect(controller.getSnapshot().failClosedAlert).toBeNull();

    iwa.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Running", socksPort: 41234 }),
    });
    await flush();
    expect(controller.getSnapshot().proxyMode).toBe("tailnet");
    expect(controller.getSnapshot().failClosedAlert).toBeNull();
  });

  it("handles ui.clearError, pendingOpenLoginUrl reset on RPC error, notification button RPC error, and preflight coalescing", async () => {
    const env = createControllerEnv({
      proxyMode: "tailnet",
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
    await controller.handleCommand({ type: "popup.getState" });

    // 1. ui.clearError clears lastError and broadcasts to popup ports
    const postedToPopup: unknown[] = [];
    const popupPort = {
      name: "popup",
      onMessage: { addListener: vi.fn() },
      onDisconnect: { addListener: vi.fn() },
      postMessage: (m: unknown) => postedToPopup.push(m),
    } as unknown as chrome.runtime.Port;
    controller.attachPopupPort(popupPort);
    await flush();

    // Advance past 250ms coalesce window, then fire attachPopupPort + popup.getState simultaneously.
    await vi.advanceTimersByTimeAsync(300);
    env.chromeMock.proxy.settings.get.mockClear();
    const popupPort2 = {
      name: "popup",
      onMessage: { addListener: vi.fn() },
      onDisconnect: { addListener: vi.fn() },
      postMessage: vi.fn(),
    } as unknown as chrome.runtime.Port;
    controller.attachPopupPort(popupPort2);
    const getStatePromise = controller.handleCommand({ type: "popup.getState" });
    await getStatePromise;
    await flush();
    expect(env.chromeMock.proxy.settings.get).toHaveBeenCalledTimes(1);

    // After >250ms, a new popup.getState probes again.
    await vi.advanceTimersByTimeAsync(300);
    await controller.handleCommand({ type: "popup.getState" });
    expect(env.chromeMock.proxy.settings.get).toHaveBeenCalledTimes(2);

    // Trigger an error via proxy.setMode in a disconnected state, then clear via ui.clearError.
    await controller.handleCommand({ type: "proxy.setMode", mode: "exit_node" });
    expect(controller.getSnapshot().lastError).toBeTruthy();
    postedToPopup.length = 0;
    await controller.handleCommand({ type: "ui.clearError" });
    expect(controller.getSnapshot().lastError).toBeNull();
    expect(postedToPopup.length).toBeGreaterThanOrEqual(1);

    // 2. Connect local IWA, reject engine.login RPC, verify browseToUrl does not auto-open tab.
    const iwa = env.connectLocalIwa(88);
    iwa.emit({
      type: "ANNOUNCE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Running", socksPort: 41234 }),
    });
    await flush();

    const respondNextRpcWithError = (reqId: string, error: string) => {
      iwa.emit({ type: "RPC_RESPONSE", reqId, ok: false, error });
    };
    const origPost = iwa.port.postMessage;
    iwa.port.postMessage = vi.fn((msg: unknown) => {
      origPost(msg);
      const m = msg as { type?: string; req?: { reqId?: string; method?: string } };
      if (m.type === "RPC_REQUEST" && m.req?.reqId && m.req.method === "engine.login") {
        queueMicrotask(() => respondNextRpcWithError(m.req!.reqId!, "login RPC failed"));
      } else if (m.type === "RPC_REQUEST" && m.req?.reqId && m.req.method === "engine.up") {
        queueMicrotask(() => respondNextRpcWithError(m.req!.reqId!, "up RPC failed"));
      }
    });

    await expect(
      controller.handleCommand({ type: "engine.adminRpc", req: { method: "engine.login" } })
    ).rejects.toThrow("login RPC failed");

    iwa.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({
        instanceId: "local-inst-1",
        backendState: "NeedsLogin",
        browseToUrl: "https://login.tailscale.com/a/deadbeef",
        socksPort: null,
      }),
    });
    await flush();
    expect(env.chromeMock.tabs.create).not.toHaveBeenCalled();

    // 3. Pause engine so fail-closed shows "Start Engine", click notification btn 0, reject engine.up.
    iwa.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Stopped", socksPort: null }),
    });
    await flush();
    env.emitNotificationClick(FAIL_CLOSED_NOTIF_ID, 0);
    await flush();
    expect(controller.getSnapshot().lastError).toContain("up RPC failed");
  });

  it("preserves lastError across popup.getState and clears pendingTailnetAutoSwitch on combined mode", async () => {
    const env = createControllerEnv({
      proxyMode: "default",
      failSafeMode: "fail_closed",
      theme: "system",
      activeEngineId: "local-inst-1",
      localEngineId: "local-inst-1",
      localEngineLabel: "Local Engine",
      localEngineDesiredRunning: true,
      profileLabel: "Primary",
      remoteEngines: {
        "remote-1": {
          id: "remote-1",
          uri: "tsproxy://v2/test",
          instanceId: "remote-1",
          label: "Remote Engine",
          port: 61420,
          secretB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
          clientId: "client-1",
          addedAt: 1,
        },
      },
    });
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    env.chromeMock.windows.create.mockRejectedValue(new Error("launch denied"));

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });

    // Force a lastError via a failed proxy.setMode while local is disconnected
    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    expect(controller.getSnapshot().lastError).toContain("launch denied");

    // popup.getState must NOT erase lastError
    await controller.handleCommand({ type: "popup.getState" });
    expect(controller.getSnapshot().lastError).toContain("launch denied");

    // ui.clearError explicitly clears it
    await controller.handleCommand({ type: "ui.clearError" });
    expect(controller.getSnapshot().lastError).toBeNull();

    // Trigger pendingTailnetAutoSwitch, then switch to combined via a running remote engine
    env.chromeMock.windows.create.mockResolvedValue({ id: 99 });
    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    const remoteStatus = makeStatus({
      instanceId: "remote-1",
      backendState: "Running",
      socksPort: 41299,
    });
    const remoteTransport = controller["remoteTransports"].get("remote-1")!;
    remoteTransport.isConnected = () => true;
    remoteTransport.getStatus = () => remoteStatus;
    await controller["handleRemoteStatusUpdate"]("remote-1", remoteStatus);
    await controller.handleCommand({ type: "proxy.setMode", mode: "combined" });
    expect(controller.getSnapshot().proxyMode).toBe("combined");

    // Subsequent local ANNOUNCE(Running) must NOT overwrite combined back to tailnet
    const iwa = env.connectLocalIwa(99);
    iwa.emit({
      type: "ANNOUNCE",
      status: makeStatus({ instanceId: "local-inst-1", backendState: "Running", socksPort: 41234 }),
    });
    await flush();
    expect(controller.getSnapshot().proxyMode).toBe("combined");
  });

  it("syncs tailnet-derived default SSH relay port to chrome.storage.sync and pushes synced default to pre-login IWA", async () => {
    const env = createControllerEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });

    // Machine A: local IWA connects with a tailnet identity -> derived default port is synced to chrome.storage.sync
    const expectedPort = deriveTailnetSshRelayPort({
      controlUrl: "https://controlplane.tailscale.com",
      magicDnsSuffix: "my-tailnet.ts.net",
      tailnetName: "alice@example.com",
    })!;
    expect(expectedPort).not.toBeNull();

    const iwaA = env.connectLocalIwa(50);
    iwaA.emit({
      type: "ANNOUNCE",
      status: makeStatus({
        instanceId: "local-a",
        magicDnsSuffix: "my-tailnet.ts.net",
        tailnetName: "alice@example.com",
        sshRelayConfig: { enabled: false, port: expectedPort, defaultPort: expectedPort, customPort: null },
      }),
    });
    await flush();
    expect(env.storageSync.get(SSH_RELAY_SYNC_STORAGE_KEY)).toMatchObject({
      defaultPort: expectedPort,
    });

    // Machine B (legacy v0.4.4 IWA without capabilities): must NOT send unsupported syncedDefaultPort RPC
    const envLegacy = createControllerEnv();
    envLegacy.storageSync.set(SSH_RELAY_SYNC_STORAGE_KEY, { defaultPort: expectedPort, updatedAt: Date.now() });
    (globalThis as { chrome?: unknown }).chrome = envLegacy.chromeMock;
    const controllerLegacy = new ProxyController();
    await controllerLegacy.handleCommand({ type: "popup.getState" });

    const iwaLegacy = envLegacy.connectLocalIwa(59);
    // Extension sends HELLO immediately on connect
    expect(iwaLegacy.posted.some((m) => (m as { type?: string }).type === "HELLO")).toBe(true);
    iwaLegacy.emit({
      type: "ANNOUNCE",
      status: makeStatus({
        instanceId: "local-legacy",
        backendState: "NeedsLogin",
        magicDnsSuffix: "",
        tailnetName: "",
        sshRelayConfig: { enabled: false, port: 64999 },
      }),
    });
    await flush();
    expect(
      iwaLegacy.posted.some(
        (msg) =>
          typeof msg === "object" &&
          msg !== null &&
          (msg as { type?: string }).type === "RPC_REQUEST" &&
          (msg as { req?: { method?: string } }).req?.method === "sshRelay.setConfig"
      )
    ).toBe(false);

    // Machine B (modern IWA advertising capabilities): receives syncedDefaultPort on pre-login ANNOUNCE
    const envB = createControllerEnv();
    envB.storageSync.set(SSH_RELAY_SYNC_STORAGE_KEY, { defaultPort: expectedPort, updatedAt: Date.now() });
    (globalThis as { chrome?: unknown }).chrome = envB.chromeMock;
    const controllerB = new ProxyController();
    await controllerB.handleCommand({ type: "popup.getState" });

    const iwaB = envB.connectLocalIwa(60);
    iwaB.emit({
      type: "ANNOUNCE",
      protocolVersion: 2,
      minExtensionProtocolVersion: 1,
      capabilities: ["sshRelay.portOverride", "sshRelay.syncedDefaultPort"],
      status: makeStatus({
        instanceId: "local-b",
        backendState: "NeedsLogin",
        magicDnsSuffix: "",
        tailnetName: "",
        sshRelayConfig: { enabled: false, port: 64999, defaultPort: 64999, customPort: null },
      }),
    });
    await flush();

    const pushedSyncRpc = iwaB.posted.find(
      (msg) =>
        typeof msg === "object" &&
        msg !== null &&
        (msg as { type?: string }).type === "RPC_REQUEST" &&
        (msg as { req?: { method?: string } }).req?.method === "sshRelay.setConfig"
    ) as { req: { method: string; params: Record<string, unknown> } } | undefined;
    expect(pushedSyncRpc?.req.params).toEqual({ syncedDefaultPort: expectedPort });

    // Live sync change from another device pushes the updated default port while still pre-login
    await controllerB.handleStorageChanged(
      { [SSH_RELAY_SYNC_STORAGE_KEY]: { newValue: { defaultPort: 63210, updatedAt: Date.now() } } },
      "sync"
    );
    await flush();
    const pushedUpdatedRpc = iwaB.posted
      .filter(
        (msg) =>
          typeof msg === "object" &&
          msg !== null &&
          (msg as { type?: string }).type === "RPC_REQUEST" &&
          (msg as { req?: { method?: string } }).req?.method === "sshRelay.setConfig"
      )
      .at(-1) as { req: { method: string; params: Record<string, unknown> } } | undefined;
    expect(pushedUpdatedRpc?.req.params).toEqual({ syncedDefaultPort: 63210 });
  });

  it("surfaces IWA INCOMPATIBLE complaints and protocol-floor mismatches with UPD badge and zero auto-restart loops, plus soft version skew", async () => {
    const env = createControllerEnv({
      proxyMode: "default",
      localEngineId: "local-inst-1",
      localEngineDesiredRunning: true,
    });
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });

    // 1. IWA sends explicit INCOMPATIBLE complaint -> surfaced in snapshot + UPD badge, no auto-restart even on disconnect
    const iwa1 = env.connectLocalIwa(70);
    iwa1.emit({
      type: "INCOMPATIBLE",
      reason: "TsProxy IWA v2.0.0 requires extension protocol v5+",
      action: "update_extension",
      iwaVersion: "2.0.0",
      iwaProtocolVersion: 5,
      minExtensionProtocolVersion: 5,
    });
    await flush();

    const snap1 = controller.getSnapshot();
    expect(snap1.localProtocolIncompatibility).toMatchObject({
      source: "iwa",
      action: "update_extension",
      reason: "TsProxy IWA v2.0.0 requires extension protocol v5+",
      iwaVersion: "2.0.0",
    });
    expect(snap1.localAutoRestart).toBeNull();
    expect(env.chromeMock.action.setBadgeText).toHaveBeenLastCalledWith({ text: "UPD" });
    expect(env.chromeMock.action.setBadgeBackgroundColor).toHaveBeenLastCalledWith({ color: "#dc2626" });

    // Disconnecting an incompatible port must NOT trigger auto-restart or clear the complaint
    env.windowsCreate.mockClear();
    iwa1.emitDisconnect();
    await flush();
    expect(controller.getSnapshot().localProtocolIncompatibility?.reason).toContain("protocol v5+");
    expect(controller.getSnapshot().localAutoRestart).toBeNull();
    expect(env.windowsCreate).not.toHaveBeenCalled();

    // RPCs immediately reject with the incompatibility complaint
    await expect(
      controller.handleCommand({ type: "engine.adminRpc", req: { method: "engine.getStatus" } })
    ).rejects.toThrow("protocol v5+");

    // 2. ANNOUNCE requiring higher extension protocol floor is rejected client-side without auto-restart
    const iwa2 = env.connectLocalIwa(71);
    iwa2.emit({
      type: "ANNOUNCE",
      protocolVersion: 9,
      minExtensionProtocolVersion: 9,
      status: makeStatus({ appVersion: "9.0.0" }),
    });
    await flush();
    expect(controller.getSnapshot().localProtocolIncompatibility).toMatchObject({
      source: "extension",
      action: "update_extension",
      minRequiredProtocolVersion: 9,
    });
    expect(env.chromeMock.action.setBadgeText).toHaveBeenLastCalledWith({ text: "UPD" });

    // 3. Compatible ANNOUNCE with different appVersion clears incompatibility and sets soft versionSkew + amber UPD badge
    const iwa3 = env.connectLocalIwa(72);
    iwa3.emit({
      type: "ANNOUNCE",
      protocolVersion: 2,
      minExtensionProtocolVersion: 1,
      capabilities: ["sshRelay.portOverride", "sshRelay.syncedDefaultPort"],
      status: makeStatus({ appVersion: "0.4.0" }),
    });
    await flush();
    expect(controller.getSnapshot().localProtocolIncompatibility).toBeNull();
    expect(controller.getSnapshot().versionSkew).toEqual({
      extensionVersion: "0.4.1",
      iwaVersion: "0.4.0",
    });
    expect(env.chromeMock.action.setBadgeText).toHaveBeenLastCalledWith({ text: "UPD" });
    expect(env.chromeMock.action.setBadgeBackgroundColor).toHaveBeenLastCalledWith({ color: "#d97706" });

    // 4. Matching appVersion clears versionSkew and badge
    iwa3.emit({
      type: "ANNOUNCE",
      protocolVersion: 2,
      minExtensionProtocolVersion: 1,
      capabilities: ["sshRelay.portOverride", "sshRelay.syncedDefaultPort"],
      status: makeStatus({ appVersion: "0.4.1" }),
    });
    await flush();
    expect(controller.getSnapshot().versionSkew).toBeNull();
    expect(env.chromeMock.action.setBadgeText).toHaveBeenLastCalledWith({ text: "" });
  });
});
