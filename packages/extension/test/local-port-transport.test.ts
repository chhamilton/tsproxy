import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminPortInbound, AdminPortOutbound } from "@tsproxy/shared";
import { AutoRestartPolicy } from "../src/background/auto-restart.js";
import { LocalPortTransport } from "../src/background/local-port-transport.js";

const TEST_IWA_ORIGIN = "isolated-app://testbundleid";

interface MockPort {
  port: chrome.runtime.Port;
  posted: AdminPortOutbound[];
  disconnectCalls: number;
  emitMessage: (msg: AdminPortInbound) => void;
  emitDisconnect: () => void;
}

function createMockChrome() {
  const onConnectListeners: Array<(port: chrome.runtime.Port) => void> = [];
  const onRemovedListeners: Array<(windowId: number) => void> = [];
  const windowsRemoved: number[] = [];
  const windowsCreated: chrome.windows.CreateData[] = [];
  const windowStates = new Map<number, string>();
  let nextWinId = 100;

  const chromeMock = {
    runtime: {
      onConnectExternal: {
        addListener(fn: (port: chrome.runtime.Port) => void) {
          onConnectListeners.push(fn);
        },
      },
    },
    windows: {
      onRemoved: {
        addListener(fn: (windowId: number) => void) {
          onRemovedListeners.push(fn);
        },
      },
      create: vi.fn(async (data: chrome.windows.CreateData) => {
        windowsCreated.push(data);
        return { id: nextWinId++ } as chrome.windows.Window;
      }),
      remove: vi.fn(async (windowId: number) => {
        windowsRemoved.push(windowId);
        for (const fn of onRemovedListeners) fn(windowId);
      }),
      get: vi.fn(async (windowId: number) => {
        return { id: windowId, state: windowStates.get(windowId) ?? "normal" } as chrome.windows.Window;
      }),
      update: vi.fn(async (windowId: number, info: chrome.windows.UpdateInfo) => {
        if (info.state) {
          windowStates.set(windowId, info.state);
        }
        return { id: windowId, state: windowStates.get(windowId) ?? "normal" } as chrome.windows.Window;
      }),
    },
  };

  function connectMockPort(
    windowIdOrOpts:
      | number
      | { windowId?: number; origin?: string | null; omitSender?: boolean; name?: string } = 42
  ): MockPort {
    const opts =
      typeof windowIdOrOpts === "number" ? { windowId: windowIdOrOpts } : windowIdOrOpts;
    const windowId = opts.windowId ?? 42;
    const origin = opts.origin === undefined ? TEST_IWA_ORIGIN : opts.origin;
    const name = opts.name ?? "tsproxy-admin";
    const sender = opts.omitSender
      ? undefined
      : {
          ...(origin !== null ? { origin } : {}),
          tab: { windowId },
        };
    const msgListeners: Array<(msg: unknown) => void> = [];
    const discListeners: Array<() => void> = [];
    const mock: MockPort = {
      posted: [],
      disconnectCalls: 0,
      port: {
        name,
        sender,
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
        postMessage(msg: AdminPortOutbound) {
          mock.posted.push(msg);
        },
        disconnect() {
          mock.disconnectCalls += 1;
          for (const fn of [...discListeners]) fn();
        },
      } as unknown as chrome.runtime.Port,
      emitMessage(msg: AdminPortInbound) {
        for (const fn of [...msgListeners]) fn(msg);
      },
      emitDisconnect() {
        for (const fn of [...discListeners]) fn();
      },
    };

    for (const fn of onConnectListeners) fn(mock.port);
    return mock;
  }

  return {
    chromeMock,
    connectMockPort,
    windowsRemoved,
    windowsCreated,
  };
}

describe("AutoRestartPolicy", () => {
  it("enforces maxAttempts within windowMs, escalates backoff, prunes old attempts, and resets", () => {
    const policy = new AutoRestartPolicy({
      maxAttempts: 3,
      windowMs: 300_000,
      backoffMs: [1500, 4000, 10_000],
    });

    const t0 = 1_000_000;
    expect(policy.canAttempt(t0)).toEqual({ allowed: true, delayMs: 1500, attemptNumber: 1 });
    policy.recordAttempt(t0);

    expect(policy.canAttempt(t0 + 10_000)).toEqual({ allowed: true, delayMs: 4000, attemptNumber: 2 });
    policy.recordAttempt(t0 + 10_000);

    expect(policy.canAttempt(t0 + 20_000)).toEqual({ allowed: true, delayMs: 10_000, attemptNumber: 3 });
    policy.recordAttempt(t0 + 20_000);

    expect(policy.canAttempt(t0 + 30_000)).toEqual({ allowed: false, delayMs: 0, attemptNumber: 3 });
    expect(policy.getRecentAttemptCount(t0 + 30_000)).toBe(3);

    // After first attempt expires past 5 minutes, one slot opens up
    expect(policy.canAttempt(t0 + 300_001)).toEqual({
      allowed: true,
      delayMs: 10_000,
      attemptNumber: 3,
    });

    policy.reset();
    expect(policy.getRecentAttemptCount(t0 + 300_001)).toBe(0);
    expect(policy.canAttempt(t0 + 300_001)).toEqual({
      allowed: true,
      delayMs: 1500,
      attemptNumber: 1,
    });
  });
});

describe("LocalPortTransport liveness and crash recovery", () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      (globalThis as { chrome?: unknown }).chrome = originalChrome;
    }
  });

  it("keeps healthy port connected while periodic HEARTBEAT messages arrive", async () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const onDisconnected = vi.fn();

    const transport = new LocalPortTransport(
      TEST_IWA_ORIGIN,
      {
        onAnnounce: vi.fn(),
        onStatusUpdate: vi.fn(),
        onDisconnected,
        onLaunchStateChange: vi.fn(),
        onLaunchNotInstalled: vi.fn(),
      },
      {
        watchdogIntervalMs: 15_000,
        staleThresholdMs: 25_000,
        pingTimeoutMs: 3000,
      }
    );

    const mockPort = env.connectMockPort(42);
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      mockPort.emitMessage({ type: "HEARTBEAT", ts: Date.now() });
    }

    expect(transport.isConnected()).toBe(true);
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(mockPort.disconnectCalls).toBe(0);
  });

  it("detects a silent zombie port via watchdog ping timeout and emits unintentional disconnect", async () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const onDisconnected = vi.fn();

    const transport = new LocalPortTransport(
      TEST_IWA_ORIGIN,
      {
        onAnnounce: vi.fn(),
        onStatusUpdate: vi.fn(),
        onDisconnected,
        onLaunchStateChange: vi.fn(),
        onLaunchNotInstalled: vi.fn(),
      },
      {
        watchdogIntervalMs: 15_000,
        staleThresholdMs: 25_000,
        pingTimeoutMs: 3000,
      }
    );

    const mockPort = env.connectMockPort(77);
    // At 30s, lastInboundAt is 30s old (>25s), so watchdog sends control.ping
    await vi.advanceTimersByTimeAsync(30_000);
    const pingMsg = mockPort.posted.find(
      (m) => m.type === "RPC_REQUEST" && m.req.method === "control.ping"
    );
    expect(pingMsg).toBeDefined();
    expect(transport.isConnected()).toBe(true);

    // No response within pingTimeoutMs -> force disconnect with intentional=false
    await vi.advanceTimersByTimeAsync(3000);
    expect(transport.isConnected()).toBe(false);
    expect(mockPort.disconnectCalls).toBe(1);
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected).toHaveBeenCalledWith(
      expect.stringContaining("Local IWA unresponsive"),
      false
    );
  });

  it("fires onWakeDetected when control.ping succeeds after a stale sleep gap", async () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const onWakeDetected = vi.fn();
    const onDisconnected = vi.fn();

    const transport = new LocalPortTransport(
      TEST_IWA_ORIGIN,
      {
        onAnnounce: vi.fn(),
        onStatusUpdate: vi.fn(),
        onDisconnected,
        onWakeDetected,
        onLaunchStateChange: vi.fn(),
        onLaunchNotInstalled: vi.fn(),
      },
      {
        watchdogIntervalMs: 15_000,
        staleThresholdMs: 25_000,
        pingTimeoutMs: 3000,
        wakeGapMs: 15_000,
      }
    );

    const mockPort = env.connectMockPort(55);
    await vi.advanceTimersByTimeAsync(30_000);

    const pingMsg = mockPort.posted.find(
      (m): m is Extract<AdminPortOutbound, { type: "RPC_REQUEST" }> =>
        m.type === "RPC_REQUEST" && m.req.method === "control.ping"
    );
    expect(pingMsg).toBeDefined();

    mockPort.emitMessage({
      type: "RPC_RESPONSE",
      reqId: pingMsg!.req.reqId,
      ok: true,
      result: { ts: Date.now() },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(transport.isConnected()).toBe(true);
    expect(onDisconnected).not.toHaveBeenCalled();
    expect(onWakeDetected).toHaveBeenCalledTimes(1);
  });

  it("triggers immediate liveness probe on RPC timeout and tears down unresponsive port", async () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const onDisconnected = vi.fn();

    const transport = new LocalPortTransport(
      TEST_IWA_ORIGIN,
      {
        onAnnounce: vi.fn(),
        onStatusUpdate: vi.fn(),
        onDisconnected,
        onLaunchStateChange: vi.fn(),
        onLaunchNotInstalled: vi.fn(),
      },
      {
        watchdogIntervalMs: 60_000,
        staleThresholdMs: 120_000,
        pingTimeoutMs: 3000,
      }
    );

    const mockPort = env.connectMockPort(66);
    const rpcPromise = transport.sendRpc({ method: "engine.ping", params: { peerId: "peer-1" } });
    const rejectionExpectation = expect(rpcPromise).rejects.toThrow("RPC timeout: engine.ping");

    await vi.advanceTimersByTimeAsync(10_000);
    await rejectionExpectation;

    // Immediate control.ping probe should have been dispatched
    expect(
      mockPort.posted.some((m) => m.type === "RPC_REQUEST" && m.req.method === "control.ping")
    ).toBe(true);

    await vi.advanceTimersByTimeAsync(3000);
    expect(transport.isConnected()).toBe(false);
    expect(onDisconnected).toHaveBeenCalledWith(
      expect.stringContaining("RPC timeout: engine.ping"),
      false
    );
  });

  it("distinguishes intentional SHUTTING_DOWN disconnect from unexpected disconnect", async () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const onDisconnected = vi.fn();

    const transport = new LocalPortTransport(
      TEST_IWA_ORIGIN,
      {
        onAnnounce: vi.fn(),
        onStatusUpdate: vi.fn(),
        onDisconnected,
        onLaunchStateChange: vi.fn(),
        onLaunchNotInstalled: vi.fn(),
      },
      { disconnectGraceMs: 2500 }
    );

    const port1 = env.connectMockPort(11);
    port1.emitMessage({ type: "SHUTTING_DOWN" });
    port1.emitDisconnect();
    expect(onDisconnected).toHaveBeenCalledWith("IWA window closed", true);

    onDisconnected.mockClear();
    const port2 = env.connectMockPort(22);
    port2.emitDisconnect();
    await vi.advanceTimersByTimeAsync(2500);
    expect(onDisconnected).toHaveBeenCalledWith("Local IWA connection lost", false);
  });

  it("relaunchCrashedIwa closes the lingering dead window before creating a new window", async () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const transport = new LocalPortTransport(TEST_IWA_ORIGIN, {
      onAnnounce: vi.fn(),
      onStatusUpdate: vi.fn(),
      onDisconnected: vi.fn(),
      onLaunchStateChange: vi.fn(),
      onLaunchNotInstalled: vi.fn(),
    });

    const mockPort = env.connectMockPort(99);
    // Default watchdog: 8s tick, 17s stale threshold, 3s ping timeout.
    // Tick at 8s (not stale), 16s (not stale), 24s (stale -> ping), +3s timeout = 27s (< 30s MV3 SW idle limit).
    await vi.advanceTimersByTimeAsync(23_000);
    expect(mockPort.disconnectCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(4_000); // 24s ping + 3s timeout
    expect(transport.isConnected()).toBe(false);

    const relaunchPromise = transport.relaunchCrashedIwa();
    await Promise.resolve();
    await Promise.resolve();
    const res = await relaunchPromise;

    expect(res.ok).toBe(true);
    expect(env.windowsRemoved).toEqual([99]);
    expect(env.windowsCreated).toHaveLength(1);
    expect(env.windowsCreated[0]?.url).toBe(`${TEST_IWA_ORIGIN}/`);
  });

  it("detects silent zombie ports within 29s under default MV3 watchdog timings", async () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const onDisconnected = vi.fn();

    const transport = new LocalPortTransport(TEST_IWA_ORIGIN, {
      onAnnounce: vi.fn(),
      onStatusUpdate: vi.fn(),
      onDisconnected,
      onLaunchStateChange: vi.fn(),
      onLaunchNotInstalled: vi.fn(),
    });

    env.connectMockPort(88);
    await vi.advanceTimersByTimeAsync(28_000);
    expect(transport.isConnected()).toBe(false);
    expect(onDisconnected).toHaveBeenCalledWith(expect.stringContaining("Local IWA unresponsive"), false);
  });

  it("proceeds with launching a fresh IWA if chrome.windows.remove hangs past 2s", async () => {
    const env = createMockChrome();
    env.chromeMock.windows.remove = vi.fn(() => new Promise<void>(() => {}));
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const transport = new LocalPortTransport(TEST_IWA_ORIGIN, {
      onAnnounce: vi.fn(),
      onStatusUpdate: vi.fn(),
      onDisconnected: vi.fn(),
      onLaunchStateChange: vi.fn(),
      onLaunchNotInstalled: vi.fn(),
    });

    env.connectMockPort(123);
    await vi.advanceTimersByTimeAsync(27_000);
    expect(transport.isConnected()).toBe(false);

    const relaunchPromise = transport.relaunchCrashedIwa();
    await vi.advanceTimersByTimeAsync(2000);
    const res = await relaunchPromise;

    expect(env.chromeMock.windows.remove).toHaveBeenCalledWith(123);
    expect(res.ok).toBe(true);
    expect(env.windowsCreated).toHaveLength(1);
  });

  it("rejects and disconnects external ports with spoofed origin, missing sender, or wrong name", () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const onDisconnected = vi.fn();

    const transport = new LocalPortTransport(TEST_IWA_ORIGIN, {
      onAnnounce: vi.fn(),
      onStatusUpdate: vi.fn(),
      onDisconnected,
      onLaunchStateChange: vi.fn(),
      onLaunchNotInstalled: vi.fn(),
    });

    const badOrigin = env.connectMockPort({ origin: "https://evil.example" });
    const missingOrigin = env.connectMockPort({ origin: null });
    const missingSender = env.connectMockPort({ omitSender: true });
    const badName = env.connectMockPort({ name: "other-port" });

    expect(badOrigin.disconnectCalls).toBe(1);
    expect(missingOrigin.disconnectCalls).toBe(1);
    expect(missingSender.disconnectCalls).toBe(1);
    expect(badName.disconnectCalls).toBe(1);
    expect(transport.isConnected()).toBe(false);
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it("replaces a previous valid port cleanly on reconnect without firing onDisconnected", () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const onDisconnected = vi.fn();

    const transport = new LocalPortTransport(TEST_IWA_ORIGIN, {
      onAnnounce: vi.fn(),
      onStatusUpdate: vi.fn(),
      onDisconnected,
      onLaunchStateChange: vi.fn(),
      onLaunchNotInstalled: vi.fn(),
    });

    const port1 = env.connectMockPort(10);
    const port2 = env.connectMockPort(20);

    expect(port1.disconnectCalls).toBe(1);
    expect(port2.disconnectCalls).toBe(0);
    expect(transport.isConnected()).toBe(true);
    expect(transport.getWindowId()).toBe(20);
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it("deduplicates concurrent launches, times out blank windows, and handles windows.create errors", async () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const onLaunchStateChange = vi.fn();
    const onLaunchNotInstalled = vi.fn();

    const transport = new LocalPortTransport(
      TEST_IWA_ORIGIN,
      {
        onAnnounce: vi.fn(),
        onStatusUpdate: vi.fn(),
        onDisconnected: vi.fn(),
        onLaunchStateChange,
        onLaunchNotInstalled,
      },
      { launchVerifyTimeoutMs: 500 }
    );

    const first = await transport.launchOrFocusIwa();
    const second = await transport.launchOrFocusIwa();
    expect(first).toEqual({ ok: true, windowId: 100 });
    expect(second).toEqual({ ok: true, windowId: 100 });
    expect(env.windowsCreated).toHaveLength(1);
    expect(onLaunchStateChange).toHaveBeenCalledWith("launching");

    await vi.advanceTimersByTimeAsync(500);
    expect(env.windowsRemoved).toEqual([100]);
    expect(transport.getLaunchState()).toBe("not_installed");
    expect(onLaunchStateChange).toHaveBeenCalledWith("not_installed");
    expect(onLaunchNotInstalled).toHaveBeenCalledTimes(1);

    // windows.create throwing also marks not_installed cleanly (reset from prior not_installed state first)
    transport.clearLaunchState();
    onLaunchNotInstalled.mockClear();
    onLaunchStateChange.mockClear();
    env.chromeMock.windows.create.mockRejectedValueOnce(new Error("IWA missing"));
    const failed = await transport.launchOrFocusIwa();
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("IWA missing");
    expect(onLaunchStateChange).toHaveBeenCalledWith("not_installed");
    expect(onLaunchNotInstalled).toHaveBeenCalledTimes(1);
  });

  it("minimizeIwa updates window state, tracks wasLastWindowMinimized, and handles missing/failing windows", async () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    const transport = new LocalPortTransport(TEST_IWA_ORIGIN, {
      onAnnounce: vi.fn(),
      onStatusUpdate: vi.fn(),
      onDisconnected: vi.fn(),
      onLaunchStateChange: vi.fn(),
      onLaunchNotInstalled: vi.fn(),
    });

    // No tracked window
    expect(await transport.minimizeIwa()).toBe(false);
    expect(transport.wasLastWindowMinimized()).toBe(false);

    env.connectMockPort(33);
    expect(await transport.minimizeIwa()).toBe(true);
    expect(env.chromeMock.windows.update).toHaveBeenCalledWith(33, { state: "minimized" });
    expect(transport.wasLastWindowMinimized()).toBe(true);

    // Rejection returns false
    env.chromeMock.windows.update.mockRejectedValueOnce(new Error("window gone"));
    expect(await transport.minimizeIwa()).toBe(false);
  });

  it("persists lastKnownWindowId in chrome.storage.session and removes stale window after SW restart", async () => {
    const sessionMap = new Map<string, unknown>();
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = {
      ...env.chromeMock,
      storage: {
        session: {
          get: vi.fn(async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) {
              if (sessionMap.has(k)) out[k] = sessionMap.get(k);
            }
            return out;
          }),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(obj)) sessionMap.set(k, v);
          }),
          remove: vi.fn(async (keys: string[]) => {
            for (const k of keys) sessionMap.delete(k);
          }),
        },
      },
    };

    const transport1 = new LocalPortTransport(TEST_IWA_ORIGIN, {
      onAnnounce: vi.fn(),
      onStatusUpdate: vi.fn(),
      onDisconnected: vi.fn(),
      onLaunchStateChange: vi.fn(),
      onLaunchNotInstalled: vi.fn(),
    });
    env.connectMockPort(88);
    expect(sessionMap.get("tsproxyLocalIwaWindowId")).toBe(88);
    expect(transport1.getWindowId()).toBe(88);

    // Simulate MV3 SW restart with a fresh LocalPortTransport instance
    const env2 = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = {
      ...env2.chromeMock,
      storage: {
        session: {
          get: vi.fn(async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) {
              if (sessionMap.has(k)) out[k] = sessionMap.get(k);
            }
            return out;
          }),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(obj)) sessionMap.set(k, v);
          }),
          remove: vi.fn(async (keys: string[]) => {
            for (const k of keys) sessionMap.delete(k);
          }),
        },
      },
    };
    const transport2 = new LocalPortTransport(TEST_IWA_ORIGIN, {
      onAnnounce: vi.fn(),
      onStatusUpdate: vi.fn(),
      onDisconnected: vi.fn(),
      onLaunchStateChange: vi.fn(),
      onLaunchNotInstalled: vi.fn(),
    });
    await transport2.relaunchCrashedIwa();
    expect(env2.windowsRemoved).toEqual([88]);
  });

  it("closes displaced window when a different windowId connects, but not on same-windowId reload", () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;

    new LocalPortTransport(TEST_IWA_ORIGIN, {
      onAnnounce: vi.fn(),
      onStatusUpdate: vi.fn(),
      onDisconnected: vi.fn(),
      onLaunchStateChange: vi.fn(),
      onLaunchNotInstalled: vi.fn(),
    });

    const p1 = env.connectMockPort(10);
    // Same-windowId reconnect does NOT close window 10
    const p1Reload = env.connectMockPort(10);
    expect(p1.disconnectCalls).toBe(1);
    expect(env.windowsRemoved).toEqual([]);

    // Different-windowId connection disconnects old port AND removes displaced window 10
    env.connectMockPort(20);
    expect(p1Reload.disconnectCalls).toBe(1);
    expect(env.windowsRemoved).toEqual([10]);
  });

  it("handles onMessageExternal DUPLICATE_IWA_CLOSE safely", () => {
    const extMsgListeners: Array<
      (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void) => void
    > = [];
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = {
      ...env.chromeMock,
      runtime: {
        ...env.chromeMock.runtime,
        onMessageExternal: {
          addListener(
            fn: (
              msg: unknown,
              sender: chrome.runtime.MessageSender,
              sendResponse: (r: unknown) => void
            ) => void
          ) {
            extMsgListeners.push(fn);
          },
        },
      },
    };

    new LocalPortTransport(TEST_IWA_ORIGIN, {
      onAnnounce: vi.fn(),
      onStatusUpdate: vi.fn(),
      onDisconnected: vi.fn(),
      onLaunchStateChange: vi.fn(),
      onLaunchNotInstalled: vi.fn(),
    });
    env.connectMockPort(42);
    const listener = extMsgListeners[0]!;
    const sendResponse = vi.fn();

    // Spoofed origin ignored
    listener(
      { type: "DUPLICATE_IWA_CLOSE" },
      { origin: "isolated-app://evil", tab: { windowId: 99 } as chrome.tabs.Tab },
      sendResponse
    );
    expect(env.windowsRemoved).toEqual([]);
    expect(sendResponse).not.toHaveBeenCalled();

    // Refuses to close active primary windowId 42
    listener(
      { type: "DUPLICATE_IWA_CLOSE" },
      { origin: TEST_IWA_ORIGIN, tab: { windowId: 42 } as chrome.tabs.Tab },
      sendResponse
    );
    expect(env.windowsRemoved).toEqual([]);
    expect(sendResponse).toHaveBeenLastCalledWith({ closed: false });

    // Closes duplicate windowId 99
    listener(
      { type: "DUPLICATE_IWA_CLOSE" },
      { origin: TEST_IWA_ORIGIN, tab: { windowId: 99 } as chrome.tabs.Tab },
      sendResponse
    );
    expect(env.windowsRemoved).toEqual([99]);
    expect(sendResponse).toHaveBeenLastCalledWith({ closed: true });
  });

  it("prefers chrome.tabs.remove over chrome.windows.remove and guards lastKnownWindowId when windowId is null", async () => {
    const extMsgListeners: Array<
      (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void) => void
    > = [];
    const tabsRemove = vi.fn(async () => {});
    const env = createMockChrome();
    const sessionMap = new Map<string, unknown>([["tsproxyLocalIwaWindowId", 77]]);
    (globalThis as { chrome?: unknown }).chrome = {
      ...env.chromeMock,
      tabs: { remove: tabsRemove },
      storage: {
        session: {
          get: vi.fn(async () => ({ tsproxyLocalIwaWindowId: sessionMap.get("tsproxyLocalIwaWindowId") })),
          set: vi.fn(async () => {}),
          remove: vi.fn(async () => {}),
        },
      },
      runtime: {
        ...env.chromeMock.runtime,
        onMessageExternal: {
          addListener(
            fn: (
              msg: unknown,
              sender: chrome.runtime.MessageSender,
              sendResponse: (r: unknown) => void
            ) => void
          ) {
            extMsgListeners.push(fn);
          },
        },
      },
    };

    const transport = new LocalPortTransport(TEST_IWA_ORIGIN, {
      onAnnounce: vi.fn(),
      onStatusUpdate: vi.fn(),
      onDisconnected: vi.fn(),
      onLaunchStateChange: vi.fn(),
      onLaunchNotInstalled: vi.fn(),
    });
    await transport.loadPersistedWindowId();

    const listener = extMsgListeners[0]!;
    const sendResponse = vi.fn();
    // windowId is null right after SW wake; refuse closing lastKnownWindowId 77
    listener(
      { type: "DUPLICATE_IWA_CLOSE" },
      { origin: TEST_IWA_ORIGIN, tab: { id: 501, windowId: 77 } as chrome.tabs.Tab },
      sendResponse
    );
    expect(tabsRemove).not.toHaveBeenCalled();
    expect(env.windowsRemoved).toEqual([]);
    expect(sendResponse).toHaveBeenLastCalledWith({ closed: false });

    // Closing duplicate tab prefers tabs.remove(tabId)
    listener(
      { type: "DUPLICATE_IWA_CLOSE" },
      { origin: TEST_IWA_ORIGIN, tab: { id: 602, windowId: 88 } as chrome.tabs.Tab },
      sendResponse
    );
    expect(tabsRemove).toHaveBeenCalledWith(602);
    expect(env.windowsRemoved).toEqual([]);
    expect(sendResponse).toHaveBeenLastCalledWith({ closed: true });
  });

  it("ignores stale port messages, rejects pending RPCs immediately on port replace, and handles launch races", async () => {
    const env = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = env.chromeMock;
    const onStatusUpdate = vi.fn();
    const onLaunchStateChange = vi.fn();
    const onLaunchNotInstalled = vi.fn();

    const transport = new LocalPortTransport(
      TEST_IWA_ORIGIN,
      {
        onAnnounce: vi.fn(),
        onStatusUpdate,
        onDisconnected: vi.fn(),
        onLaunchStateChange,
        onLaunchNotInstalled,
      },
      { launchVerifyTimeoutMs: 500 }
    );

    const port1 = env.connectMockPort(10);
    const pendingRpc = transport.sendRpc({ method: "engine.getStatus" });
    const rejected = expect(pendingRpc).rejects.toThrow("Local engine port replaced");

    // Replacing port1 with port2 rejects pending RPC immediately without waiting for disconnectGraceMs
    const port2 = env.connectMockPort(20);
    await rejected;

    // Stale port1 messages are ignored
    port1.emitMessage({
      type: "STATUS_UPDATE",
      status: { instanceId: "stale" } as unknown as import("@tsproxy/shared").EngineStatus,
    });
    expect(onStatusUpdate).not.toHaveBeenCalled();

    // Concurrent launchOrFocusIwa calls while windows.create is in flight share one promise
    port2.emitMessage({ type: "SHUTTING_DOWN" });
    port2.emitDisconnect();
    let resolveCreate!: (w: chrome.windows.Window) => void;
    env.chromeMock.windows.create.mockImplementationOnce(
      () => new Promise<chrome.windows.Window>((r) => { resolveCreate = r; })
    );
    const l1 = transport.launchOrFocusIwa();
    const l2 = transport.launchOrFocusIwa();
    expect(env.chromeMock.windows.create).toHaveBeenCalledTimes(1);

    // If a port connects before windows.create resolves, do not overwrite launchState and remove duplicate window
    onLaunchStateChange.mockClear();
    env.connectMockPort(30);
    resolveCreate({ id: 31 } as chrome.windows.Window);
    const [r1, r2] = await Promise.all([l1, l2]);
    expect(r1).toEqual({ ok: true, windowId: 30 });
    expect(r2).toEqual({ ok: true, windowId: 30 });
    expect(env.windowsRemoved).toContain(31);
    expect(onLaunchStateChange).not.toHaveBeenCalledWith("launching");

    // Undefined win.id from windows.create triggers not_installed cleanly
    const env2 = createMockChrome();
    env2.chromeMock.windows.create.mockResolvedValueOnce({} as chrome.windows.Window);
    (globalThis as { chrome?: unknown }).chrome = env2.chromeMock;
    const onNotInstalled2 = vi.fn();
    const t2 = new LocalPortTransport(TEST_IWA_ORIGIN, {
      onAnnounce: vi.fn(),
      onStatusUpdate: vi.fn(),
      onDisconnected: vi.fn(),
      onLaunchStateChange: vi.fn(),
      onLaunchNotInstalled: onNotInstalled2,
    });
    const noIdRes = await t2.launchOrFocusIwa();
    expect(noIdRes.ok).toBe(false);
    expect(t2.getLaunchState()).toBe("not_installed");
    expect(onNotInstalled2).toHaveBeenCalledTimes(1);
  });
});
