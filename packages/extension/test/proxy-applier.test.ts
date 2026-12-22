import { beforeEach, describe, expect, it, vi } from "vitest";
import { EngineStatus, defaultTailscalePrefs } from "@tsproxy/shared";
import {
  FAIL_CLOSED_NOTIF_ID,
  FAIL_OPEN_NOTIF_ID,
  FailClosedManager,
} from "../src/background/fail-closed-manager.js";
import { createInitialPreflight } from "../src/background/preflight.js";
import { ProxyApplier } from "../src/background/proxy-applier.js";
import { EnvironmentPreflight } from "../src/shared-types.js";

function makeEngine(overrides: Partial<EngineStatus> = {}): EngineStatus {
  return {
    instanceId: "eng-1",
    label: "Engine 1",
    appVersion: "0.4.1",
    engineMode: "tailscale",
    backendState: "Running",
    controlUrl: "https://controlplane.tailscale.com",
    magicDnsSuffix: "alpha.ts.net",
    searchDomains: [],
    derpHosts: [],
    socksPort: 41001,
    controlPort: 61001,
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

function makePreflight(overrides: Partial<EnvironmentPreflight> = {}): EnvironmentPreflight {
  return {
    ...createInitialPreflight(),
    proxyApiAvailable: true,
    hasProxyPermission: true,
    hasLoopbackHostPermission: true,
    proxyLevelOfControl: "controlled_by_this_extension",
    canControlProxy: true,
    proxyStatus: "ok",
    proxyMessage: "OK",
    ...overrides,
  };
}

function installChromeMock() {
  const proxySet = vi.fn((_d: unknown, cb?: () => void) => cb?.());
  const proxyClear = vi.fn((_d: unknown, cb?: () => void) => cb?.());
  const setIcon = vi.fn(async () => {});
  const setBadgeText = vi.fn(async () => {});
  const setTitle = vi.fn(async () => {});
  const setBadgeBackgroundColor = vi.fn(async () => {});
  const setBadgeTextColor = vi.fn(async () => {});
  const sessionSet = vi.fn(async () => {});
  const sessionRemove = vi.fn(async () => {});
  const notifCreate = vi.fn();
  const notifClear = vi.fn();

  const chromeObj = {
    runtime: { lastError: undefined as { message: string } | undefined },
    proxy: { settings: { set: proxySet, clear: proxyClear } },
    action: {
      setIcon,
      setBadgeText,
      setTitle,
      setBadgeBackgroundColor,
      setBadgeTextColor,
    },
    storage: {
      session: { set: sessionSet, remove: sessionRemove },
    },
    notifications: { create: notifCreate, clear: notifClear },
  };
  (globalThis as { chrome?: unknown }).chrome = chromeObj;
  return {
    chromeObj,
    proxySet,
    proxyClear,
    setIcon,
    setBadgeText,
    setTitle,
    setBadgeBackgroundColor,
    sessionSet,
    sessionRemove,
    notifCreate,
    notifClear,
  };
}

describe("ProxyApplier", () => {
  let mock: ReturnType<typeof installChromeMock>;

  beforeEach(() => {
    mock = installChromeMock();
  });

  it("applies all proxy modes, deduplicates unchanged calls, and respects force/invalidateProxyCache", async () => {
    const applier = new ProxyApplier();
    const eng = makeEngine({ activeExitNode: { id: "exit-1", label: "exit-box" } });
    const preflight = makePreflight();

    // default
    await applier.apply({
      mode: "default",
      failClosedAlert: null,
      preflight,
      activeEngine: eng,
      allEngines: [eng],
      runningEngines: [eng],
    });
    expect(mock.proxyClear).toHaveBeenCalledTimes(1);
    expect(mock.setIcon).toHaveBeenLastCalledWith({
      path: { 16: "icons/modes/default-16.png", 32: "icons/modes/default-32.png" },
    });

    // Duplicate default is skipped
    await applier.apply({
      mode: "default",
      failClosedAlert: null,
      preflight,
      activeEngine: eng,
      allEngines: [eng],
      runningEngines: [eng],
    });
    expect(mock.proxyClear).toHaveBeenCalledTimes(1);

    // invalidateProxyCache forces re-apply
    applier.invalidateProxyCache();
    await applier.apply({
      mode: "default",
      failClosedAlert: null,
      preflight,
      activeEngine: eng,
      allEngines: [eng],
      runningEngines: [eng],
    });
    expect(mock.proxyClear).toHaveBeenCalledTimes(2);

    // direct
    await applier.apply({
      mode: "direct",
      failClosedAlert: null,
      preflight,
      activeEngine: eng,
      allEngines: [eng],
      runningEngines: [eng],
    });
    expect(mock.proxySet).toHaveBeenLastCalledWith(
      { value: { mode: "direct" }, scope: "regular" },
      expect.any(Function)
    );

    // tailnet + force
    await applier.apply({
      mode: "tailnet",
      failClosedAlert: null,
      preflight,
      activeEngine: eng,
      allEngines: [eng],
      runningEngines: [eng],
    });
    const tailnetCalls = mock.proxySet.mock.calls.length;
    await applier.apply({
      mode: "tailnet",
      failClosedAlert: null,
      preflight,
      activeEngine: eng,
      allEngines: [eng],
      runningEngines: [eng],
      force: true,
    });
    expect(mock.proxySet.mock.calls.length).toBe(tailnetCalls + 1);

    // combined with overlapping subnets records conflicts and sets combined-conflict icon
    const engA = makeEngine({ instanceId: "a", label: "A", socksPort: 41001, acceptedSubnets: ["10.0.0.0/24"] });
    const engB = makeEngine({ instanceId: "b", label: "B", socksPort: 41002, acceptedSubnets: ["10.0.0.0/24"] });
    await applier.apply({
      mode: "combined",
      failClosedAlert: null,
      preflight,
      activeEngine: engA,
      allEngines: [engA, engB],
      runningEngines: [engA, engB],
    });
    expect(applier.getCombinedConflicts().length).toBeGreaterThan(0);
    expect(mock.setIcon).toHaveBeenLastCalledWith({
      path: { 16: "icons/modes/combined-conflict-16.png", 32: "icons/modes/combined-conflict-32.png" },
    });

    // exit_node
    await applier.apply({
      mode: "exit_node",
      failClosedAlert: null,
      preflight,
      activeEngine: eng,
      allEngines: [eng],
      runningEngines: [eng],
    });
    expect(applier.getCombinedConflicts()).toEqual([]);
    expect(mock.setIcon).toHaveBeenLastCalledWith({
      path: { 16: "icons/modes/exit_node-16.png", 32: "icons/modes/exit_node-32.png" },
    });

    // fail_closed
    await applier.apply({
      mode: "tailnet",
      failClosedAlert: { active: true, reason: "Engine lost", targetMode: "tailnet", at: 1 },
      preflight,
      activeEngine: null,
      allEngines: [eng],
      runningEngines: [],
    });
    expect(mock.setBadgeText).toHaveBeenLastCalledWith({ text: "!" });
    expect(mock.setIcon).toHaveBeenLastCalledWith({
      path: { 16: "icons/modes/alert-16.png", 32: "icons/modes/alert-32.png" },
    });
  });

  it("resets caches and returns error when chrome.proxy.settings.set reports lastError", async () => {
    const applier = new ProxyApplier();
    mock.proxySet.mockImplementationOnce((_d: unknown, cb?: () => void) => {
      mock.chromeObj.runtime.lastError = { message: "Managed by policy" };
      cb?.();
      mock.chromeObj.runtime.lastError = undefined;
    });

    const res = await applier.apply({
      mode: "direct",
      failClosedAlert: null,
      preflight: makePreflight(),
      activeEngine: null,
      allEngines: [],
      runningEngines: [],
    });
    expect(res).toEqual({ attemptedProxySet: true, error: "Managed by policy" });

    // Retry succeeds because cache was invalidated
    const res2 = await applier.apply({
      mode: "direct",
      failClosedAlert: null,
      preflight: makePreflight(),
      activeEngine: null,
      allEngines: [],
      runningEngines: [],
    });
    expect(res2).toEqual({ attemptedProxySet: true, error: null });
  });

  it("syncBlockedIndicator shows LOCK on policy error, OVR on extension override, and skips when controllable", async () => {
    const applier = new ProxyApplier();

    await applier.syncBlockedIndicator(makePreflight({ canControlProxy: true }));
    expect(mock.setBadgeText).not.toHaveBeenCalled();

    await applier.syncBlockedIndicator(
      makePreflight({
        canControlProxy: false,
        proxyStatus: "error",
        proxyMessage: "Blocked by admin",
      })
    );
    expect(mock.setBadgeText).toHaveBeenLastCalledWith({ text: "LOCK" });
    expect(mock.setBadgeBackgroundColor).toHaveBeenLastCalledWith({ color: "#dc2626" });

    await applier.syncBlockedIndicator(
      makePreflight({
        canControlProxy: false,
        proxyStatus: "warn",
        proxyLevelOfControl: "controlled_by_other_extensions",
        proxyMessage: "Overridden",
      })
    );
    expect(mock.setBadgeText).toHaveBeenLastCalledWith({ text: "OVR" });
    expect(mock.setBadgeBackgroundColor).toHaveBeenLastCalledWith({ color: "#d97706" });
  });
});

describe("FailClosedManager", () => {
  let mock: ReturnType<typeof installChromeMock>;

  beforeEach(() => {
    mock = installChromeMock();
  });

  it("persists alert before running afterPersist callback, notifies, and clears cleanly", async () => {
    const mgr = new FailClosedManager();
    const order: string[] = [];
    mock.sessionSet.mockImplementationOnce(async () => {
      order.push("sessionSet");
    });
    mock.notifCreate.mockImplementationOnce(() => {
      order.push("notifCreate");
    });

    const alert = await mgr.activate("Stopped", "tailnet", true, async () => {
      expect(mgr.isActive()).toBe(true);
      order.push("afterPersist");
    });
    expect(order).toEqual(["sessionSet", "afterPersist", "notifCreate"]);
    expect(alert.active).toBe(true);
    expect(mock.notifCreate).toHaveBeenCalledWith(
      FAIL_CLOSED_NOTIF_ID,
      expect.objectContaining({
        buttons: [{ title: "Relaunch Engine" }, { title: "Switch to Default" }],
      })
    );

    mgr.notifyFailOpen("Stopped");
    expect(mock.notifCreate).toHaveBeenCalledWith(FAIL_OPEN_NOTIF_ID, expect.any(Object));

    await mgr.clear();
    expect(mgr.isActive()).toBe(false);
    expect(mock.sessionRemove).toHaveBeenCalledWith(["failClosedAlert"]);
    expect(mock.notifClear).toHaveBeenCalledWith(FAIL_CLOSED_NOTIF_ID);

    // Clearing again is a no-op
    mock.sessionRemove.mockClear();
    await mgr.clear();
    expect(mock.sessionRemove).not.toHaveBeenCalled();
  });

  it("maps notification buttons accurately for local-engine vs remote-only profiles", () => {
    const mgr = new FailClosedManager();
    expect(mgr.resolveNotificationAction(0, true)).toBe("relaunch");
    expect(mgr.resolveNotificationAction(1, true)).toBe("default");
    expect(mgr.resolveNotificationAction(0, false)).toBe("default");
    expect(mgr.resolveNotificationAction(1, false)).toBe("direct");
  });

  it("delays notification on notifyDelayMs, suppresses on early clear, and fires once on timeout or flush", async () => {
    vi.useFakeTimers();
    try {
      const mgr = new FailClosedManager();
      let persisted = false;

      // 1. Cleared before grace window expires -> no notification
      await mgr.activate(
        "Crashed",
        "tailnet",
        true,
        async () => {
          persisted = true;
        },
        { notifyDelayMs: 12_000 }
      );
      expect(persisted).toBe(true);
      expect(mgr.isActive()).toBe(true);
      expect(mock.notifCreate).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(11_999);
      expect(mock.notifCreate).not.toHaveBeenCalled();
      await mgr.clear();
      await vi.advanceTimersByTimeAsync(5000);
      expect(mock.notifCreate).not.toHaveBeenCalled();

      // 2. Unrecovered past grace window -> fires once
      await mgr.activate("Crashed", "tailnet", true, undefined, { notifyDelayMs: 12_000 });
      await vi.advanceTimersByTimeAsync(12_000);
      expect(mock.notifCreate).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(mock.notifCreate).toHaveBeenCalledTimes(1);

      // 3. flushPendingNotification fires immediately and deduplicates timer
      mock.notifCreate.mockClear();
      await mgr.activate("Crashed", "tailnet", true, undefined, { notifyDelayMs: 12_000 });
      expect(mock.notifCreate).not.toHaveBeenCalled();
      mgr.flushPendingNotification(true);
      expect(mock.notifCreate).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(mock.notifCreate).toHaveBeenCalledTimes(1);

      // 4. load() + flushIfGraceElapsed() notifies once grace has elapsed
      mock.notifCreate.mockClear();
      mgr.load({ active: true, reason: "Lost before SW sleep", targetMode: "tailnet", at: Date.now() });
      mgr.flushIfGraceElapsed(true, 12_000);
      expect(mock.notifCreate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(12_000);
      mgr.flushIfGraceElapsed(true, 12_000);
      expect(mock.notifCreate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports primaryAction 'start' and custom notificationMessage", async () => {
    const mgr = new FailClosedManager();
    await mgr.activate("Active engine paused", "tailnet", true, undefined, {
      primaryAction: "start",
      notificationMessage: "Active engine is paused. Start it to resume.",
    });

    expect(mock.notifCreate).toHaveBeenCalledWith(
      FAIL_CLOSED_NOTIF_ID,
      expect.objectContaining({
        message: "Active engine is paused. Start it to resume.",
        buttons: [{ title: "Start Engine" }, { title: "Switch to Default" }],
      })
    );
    expect(mgr.resolveNotificationAction(0, true)).toBe("start");
    expect(mgr.resolveNotificationAction(1, true)).toBe("default");
    expect(mgr.resolveNotificationAction(0, false)).toBe("default");

    await mgr.clear();
    expect(mgr.resolveNotificationAction(0, true)).toBe("relaunch");
  });
});

describe("ProxyApplier offline indicator", () => {
  it("shows amber OFF badge and Network Offline tooltip in tailnet, combined, and exit_node modes", async () => {
    const mock = installChromeMock();
    const applier = new ProxyApplier();
    const preflight = makePreflight();

    // tailnet offline -> OFF badge
    await applier.apply({
      mode: "tailnet",
      failClosedAlert: null,
      preflight,
      activeEngine: makeEngine({ networkOffline: true }),
      allEngines: [makeEngine({ networkOffline: true })],
      runningEngines: [makeEngine({ networkOffline: true })],
    });
    expect(mock.setBadgeText).toHaveBeenLastCalledWith({ text: "OFF" });
    expect(mock.setBadgeBackgroundColor).toHaveBeenLastCalledWith({ color: "#d97706" });
    expect(mock.setTitle).toHaveBeenLastCalledWith({
      title: "TsProxy: Tailnet Only — Network Offline",
    });

    // tailnet back online -> clears badge
    await applier.apply({
      mode: "tailnet",
      failClosedAlert: null,
      preflight,
      activeEngine: makeEngine({ networkOffline: false }),
      allEngines: [makeEngine({ networkOffline: false })],
      runningEngines: [makeEngine({ networkOffline: false })],
    });
    expect(mock.setBadgeText).toHaveBeenLastCalledWith({ text: "" });
    expect(mock.setTitle).toHaveBeenLastCalledWith({ title: "TsProxy: Tailnet Only" });

    // combined partial offline -> NO OFF badge
    const e1 = makeEngine({ instanceId: "e1", socksPort: 41001, magicDnsSuffix: "alpha.ts.net", networkOffline: true });
    const e2 = makeEngine({ instanceId: "e2", socksPort: 41002, magicDnsSuffix: "beta.ts.net", networkOffline: false });
    await applier.apply({
      mode: "combined",
      failClosedAlert: null,
      preflight,
      activeEngine: e1,
      allEngines: [e1, e2],
      runningEngines: [e1, e2],
    });
    expect(mock.setBadgeText).toHaveBeenLastCalledWith({ text: "" });

    // combined all offline -> OFF badge
    const e2Off = makeEngine({ instanceId: "e2", socksPort: 41002, magicDnsSuffix: "beta.ts.net", networkOffline: true });
    await applier.apply({
      mode: "combined",
      failClosedAlert: null,
      preflight,
      activeEngine: e1,
      allEngines: [e1, e2Off],
      runningEngines: [e1, e2Off],
    });
    expect(mock.setBadgeText).toHaveBeenLastCalledWith({ text: "OFF" });
    expect(mock.setBadgeBackgroundColor).toHaveBeenLastCalledWith({ color: "#d97706" });
    expect(mock.setTitle).toHaveBeenLastCalledWith({
      title: "TsProxy: Combined (2 engines) — Network Offline",
    });

    // exit_node offline -> OFF badge
    const exitEng = makeEngine({
      activeExitNode: { id: "ex-1", label: "home-exit" },
      networkOffline: true,
    });
    await applier.apply({
      mode: "exit_node",
      failClosedAlert: null,
      preflight,
      activeEngine: exitEng,
      allEngines: [exitEng],
      runningEngines: [exitEng],
    });
    expect(mock.setBadgeText).toHaveBeenLastCalledWith({ text: "OFF" });
    expect(mock.setBadgeBackgroundColor).toHaveBeenLastCalledWith({ color: "#d97706" });
    expect(mock.setTitle).toHaveBeenLastCalledWith({
      title: "TsProxy: Exit Node (home-exit) — Network Offline",
    });
  });
});
