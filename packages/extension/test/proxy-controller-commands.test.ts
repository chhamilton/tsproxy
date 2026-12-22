import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AdminPortInbound,
  EngineStatus,
  defaultTailscalePrefs,
  encodeRendezvousUri,
  randomBytes,
  toBase64Url,
} from "@tsproxy/shared";
import { ProxyController } from "../src/background/proxy-controller.js";

const TEST_IWA_ORIGIN = "isolated-app://testbundleid";

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.OPEN;
  binaryType = "arraybuffer";
  closed = false;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(public readonly url: string) {
    MockWebSocket.instances.push(this);
  }
  send() {}
  close() {
    this.closed = true;
    this.readyState = MockWebSocket.CLOSED;
  }
}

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

function createEnv() {
  const storageLocal = new Map<string, unknown>();
  const storageSession = new Map<string, unknown>();
  const onConnectListeners: Array<(port: chrome.runtime.Port) => void> = [];
  const proxySet = vi.fn((_d: unknown, cb?: () => void) => cb?.());
  const proxyClear = vi.fn((_d: unknown, cb?: () => void) => cb?.());
  const windowsCreate = vi.fn(async () => ({ id: 200 } as chrome.windows.Window));
  const windowsUpdate = vi.fn(async (id: number) => ({ id, state: "normal" } as chrome.windows.Window));
  const notificationsCreate = vi.fn();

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
      onRemoved: { addListener: vi.fn() },
      create: windowsCreate,
      remove: vi.fn(async () => {}),
      get: vi.fn(async (id: number) => ({ id, state: "normal" } as chrome.windows.Window)),
      update: windowsUpdate,
    },
    alarms: { create: vi.fn(async () => {}), clear: vi.fn(async () => true) },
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
      create: notificationsCreate,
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
    tabs: { create: vi.fn(async () => ({})) },
  };

  function connectLocalIwa(windowId = 50) {
    const msgListeners: Array<(msg: unknown) => void> = [];
    const discListeners: Array<() => void> = [];
    const port = {
      name: "tsproxy-admin",
      sender: { origin: TEST_IWA_ORIGIN, tab: { windowId } },
      onMessage: { addListener: (fn: (m: unknown) => void) => msgListeners.push(fn) },
      onDisconnect: { addListener: (fn: () => void) => discListeners.push(fn) },
      postMessage: vi.fn(),
      disconnect: () => {
        for (const fn of [...discListeners]) fn();
      },
    } as unknown as chrome.runtime.Port;
    for (const fn of onConnectListeners) fn(port);
    return {
      emit: (msg: AdminPortInbound) => msgListeners.forEach((fn) => fn(msg)),
      emitDisconnect: () => discListeners.forEach((fn) => fn()),
    };
  }

  return {
    chromeMock,
    proxySet,
    proxyClear,
    windowsCreate,
    windowsUpdate,
    notificationsCreate,
    connectLocalIwa,
  };
}

async function flush(turns = 24) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

describe("ProxyController commands, modes, and fail-safe policies", () => {
  const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;

  beforeEach(() => {
    MockWebSocket.instances = [];
    (globalThis as { WebSocket?: unknown }).WebSocket = MockWebSocket;
    (globalThis as { __TSPROXY_CONFIG__?: unknown }).__TSPROXY_CONFIG__ = {
      iwaOrigin: TEST_IWA_ORIGIN,
      iwaBundleId: "testbundleid",
      updateManifestUrl: "",
      appVersion: "0.4.1",
    };
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    if (originalWebSocket === undefined) {
      delete (globalThis as { WebSocket?: unknown }).WebSocket;
    } else {
      (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
    }
  });

  it("handles engine.importRemote validation, replacement, and engine.removeRemote fallback", async () => {
    const env = createEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });
    const iwa = env.connectLocalIwa();
    iwa.emit({ type: "ANNOUNCE", status: makeStatus() });
    await flush();

    // Same-profile invite rejected
    const localUri = encodeRendezvousUri({
      v: 2,
      id: "local-inst-1",
      seq: 1,
      port: 61234,
      secret: toBase64Url(randomBytes(32)),
      exp: Date.now() + 60_000,
      label: "Local",
    });
    await expect(
      controller.handleCommand({ type: "engine.importRemote", uri: localUri })
    ).rejects.toThrow(/same-profile/);

    // Import remote engine
    const remoteUri1 = encodeRendezvousUri({
      v: 2,
      id: "remote-1",
      seq: 1,
      port: 62001,
      secret: toBase64Url(randomBytes(32)),
      exp: Date.now() + 60_000,
      label: "Remote One",
    });
    await controller.handleCommand({ type: "engine.importRemote", uri: remoteUri1 });
    expect(MockWebSocket.instances).toHaveLength(1);
    const firstWs = MockWebSocket.instances[0]!;
    expect(controller.getSnapshot().engines.some((e) => e.id === "remote-1")).toBe(true);

    // Replace existing remote entry stops old WebSocket
    const remoteUri2 = encodeRendezvousUri({
      v: 2,
      id: "remote-1",
      seq: 2,
      port: 62002,
      secret: toBase64Url(randomBytes(32)),
      exp: Date.now() + 60_000,
      label: "Remote Updated",
    });
    await controller.handleCommand({
      type: "engine.importRemote",
      uri: remoteUri2,
      customLabel: "Corp",
    });
    expect(firstWs.closed).toBe(true);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(controller.getSnapshot().engines.find((e) => e.id === "remote-1")?.label).toBe("Corp");

    // Select remote and remove -> falls back to localEngineId
    await controller.handleCommand({ type: "engine.selectActive", engineId: "remote-1" });
    await controller.handleCommand({ type: "engine.removeRemote", engineId: "remote-1" });
    expect(MockWebSocket.instances[1]!.closed).toBe(true);
    expect(controller.getSnapshot().activeEngineId).toBe("local-inst-1");
  });

  it("applies all 5 proxy modes and guards exit_node and combined requirements", async () => {
    const env = createEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });

    // combined without running engine fails cleanly
    await controller.handleCommand({ type: "proxy.setMode", mode: "combined" });
    expect(controller.getSnapshot().proxyMode).toBe("default");
    expect(controller.getSnapshot().lastError).toMatch(/running engine/i);

    const iwa = env.connectLocalIwa();
    iwa.emit({ type: "ANNOUNCE", status: makeStatus({ activeExitNode: null }) });
    await flush();

    // exit_node without activeExitNode fails cleanly
    await controller.handleCommand({ type: "proxy.setMode", mode: "exit_node" });
    expect(controller.getSnapshot().proxyMode).toBe("default");
    expect(controller.getSnapshot().lastError).toMatch(/Exit Node/i);

    // default -> clears proxy
    env.proxyClear.mockClear();
    await controller.handleCommand({ type: "proxy.setMode", mode: "default" });
    expect(env.proxyClear).toHaveBeenCalled();

    // direct -> sets mode: direct
    await controller.handleCommand({ type: "proxy.setMode", mode: "direct" });
    expect(env.proxySet).toHaveBeenLastCalledWith(
      expect.objectContaining({ value: { mode: "direct" }, scope: "regular" }),
      expect.any(Function)
    );

    // tailnet -> sets PAC with SOCKS5 127.0.0.1:41234
    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    const tailnetCall = env.proxySet.mock.calls.at(-1)?.[0] as { value: { mode: string; pacScript: { data: string } } };
    expect(tailnetCall.value.mode).toBe("pac_script");
    expect(tailnetCall.value.pacScript.data).toContain("41234");

    // combined -> sets multi-engine PAC
    await controller.handleCommand({ type: "proxy.setMode", mode: "combined" });
    expect(controller.getSnapshot().proxyMode).toBe("combined");

    // exit_node with activeExitNode -> sets exit_node PAC
    iwa.emit({
      type: "STATUS_UPDATE",
      status: makeStatus({ activeExitNode: { id: "exit-1", label: "exit-box" } }),
    });
    await flush();
    await controller.handleCommand({ type: "proxy.setMode", mode: "exit_node" });
    expect(controller.getSnapshot().proxyMode).toBe("exit_node");
  });

  it("distinguishes fail_open vs fail_closed and handles failClosed.recover actions", async () => {
    const env = createEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });

    const iwa = env.connectLocalIwa();
    iwa.emit({ type: "ANNOUNCE", status: makeStatus() });
    await flush();

    // fail_closed on backend stop
    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    iwa.emit({ type: "STATUS_UPDATE", status: makeStatus({ backendState: "Stopped" }) });
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);
    expect(env.notificationsCreate).toHaveBeenCalledWith(
      "tsproxy-fail-closed",
      expect.any(Object)
    );

    // failClosed.recover -> relaunch focuses existing window when open, or creates when closed
    await controller.handleCommand({ type: "failClosed.recover", action: "relaunch" });
    expect(env.windowsUpdate).toHaveBeenCalledWith(50, { focused: true, state: "normal" });
    env.windowsUpdate.mockRejectedValueOnce(new Error("No window"));
    await controller.handleCommand({ type: "failClosed.recover", action: "relaunch" });
    expect(env.windowsCreate).toHaveBeenCalled();

    // failClosed.recover -> direct clears alert and switches to direct
    await controller.handleCommand({ type: "failClosed.recover", action: "direct" });
    expect(controller.getSnapshot().failClosedAlert).toBeNull();
    expect(controller.getSnapshot().proxyMode).toBe("direct");

    // failClosed.recover -> default clears alert and restores default
    iwa.emit({ type: "STATUS_UPDATE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    iwa.emit({ type: "STATUS_UPDATE", status: makeStatus({ backendState: "Stopped" }) });
    await flush();
    expect(controller.getSnapshot().failClosedAlert?.active).toBe(true);
    await controller.handleCommand({ type: "failClosed.recover", action: "default" });
    expect(controller.getSnapshot().failClosedAlert).toBeNull();
    expect(controller.getSnapshot().proxyMode).toBe("default");

    // fail_open reverts to default instead of asserting failClosedAlert
    iwa.emit({ type: "STATUS_UPDATE", status: makeStatus({ backendState: "Running" }) });
    await flush();
    await controller.handleCommand({ type: "proxy.setFailSafeMode", mode: "fail_open" });
    await controller.handleCommand({ type: "proxy.setMode", mode: "tailnet" });
    env.notificationsCreate.mockClear();
    iwa.emit({ type: "STATUS_UPDATE", status: makeStatus({ backendState: "Stopped" }) });
    await flush();
    expect(controller.getSnapshot().proxyMode).toBe("default");
    expect(controller.getSnapshot().failClosedAlert).toBeNull();
    expect(env.notificationsCreate).toHaveBeenCalledWith(
      "tsproxy-fail-open",
      expect.any(Object)
    );
  });

  it("validates popup commands, caps customLabel, clears secret on auth error, and enforces same-origin http login URLs", async () => {
    const env = createEnv();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const controller = new ProxyController();
    await controller.handleCommand({ type: "popup.getState" });

    // Unknown command rejected
    await expect(
      controller.handleCommand({ type: "bogus.cmd" } as unknown as Parameters<typeof controller.handleCommand>[0])
    ).rejects.toThrow(/Unknown popup command/);

    // Invalid enum / string arguments rejected
    await expect(
      controller.handleCommand({ type: "proxy.setMode", mode: "invalid" as "default" })
    ).rejects.toThrow(/Invalid proxy mode/);
    await expect(
      controller.handleCommand({ type: "engine.selectActive", engineId: "" })
    ).rejects.toThrow(/Invalid engineId/);

    // customLabel capped to 64 chars
    const longUri = encodeRendezvousUri({
      v: 2,
      id: "remote-cap-1",
      seq: 1,
      port: 62009,
      secret: toBase64Url(randomBytes(32)),
      exp: Date.now() + 60_000,
      label: "Default Label",
    });
    await controller.handleCommand({
      type: "engine.importRemote",
      uri: longUri,
      customLabel: "X".repeat(120),
    });
    expect(controller.getSnapshot().engines.find((e) => e.id === "remote-cap-1")?.label).toHaveLength(64);

    // Terminal 4003 auth error clears persisted secret in storage
    const ws = MockWebSocket.instances.at(-1)!;
    ws.onclose?.({ code: 4003, reason: "Revoked by host" } as CloseEvent);
    await flush();
    const stored = env.chromeMock.storage.local.set.mock.calls.at(-1)?.[0] as {
      tsproxyConfig: { remoteEngines: Record<string, { secret: string; authError?: string }> };
    };
    expect(stored.tsproxyConfig.remoteEngines["remote-cap-1"]?.secret).toBe("");
    expect(stored.tsproxyConfig.remoteEngines["remote-cap-1"]?.authError).toBe("Revoked by host");

    // Cross-origin http:// browseToUrl rejected
    const iwa = env.connectLocalIwa();
    iwa.emit({
      type: "ANNOUNCE",
      status: makeStatus({
        backendState: "NeedsLogin",
        controlUrl: "http://127.0.0.1:8080",
        browseToUrl: "http://192.168.1.1/admin",
      }),
    });
    await flush();
    await expect(
      controller.handleCommand({ type: "engine.adminRpc", req: { method: "engine.login" } })
    ).rejects.toThrow(/disallowed scheme/i);
  });
});
