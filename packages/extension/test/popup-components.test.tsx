// @vitest-environment happy-dom
import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EngineStatus, defaultTailscalePrefs } from "@tsproxy/shared";
import { createInitialPreflight } from "../src/background/preflight.js";
import { App } from "../src/popup/App.js";
import { SharingTab } from "../src/popup/components/SharingTab.js";
import { StatusTab } from "../src/popup/components/StatusTab.js";
import { openOrCopyChromeUrl, writeClipboardText } from "../src/popup/utils.js";
import {
  EnvironmentPreflight,
  ExtensionStateSnapshot,
  ManagedEngineView,
  PopupCommand,
} from "../src/shared-types.js";

function makeStatus(overrides: Partial<EngineStatus> = {}): EngineStatus {
  return {
    instanceId: "local-1",
    label: "Local IWA",
    appVersion: "0.4.1",
    engineMode: "tailscale",
    backendState: "Running",
    controlUrl: "https://controlplane.tailscale.com",
    magicDnsSuffix: "tail.ts.net",
    searchDomains: [],
    derpHosts: [],
    socksPort: 41001,
    controlPort: 61001,
    selfNode: {
      id: "self-1",
      hostName: "chromebook",
      dnsName: "chromebook.tail.ts.net",
      tailscaleIps: ["100.64.0.1"],
      os: "linux",
      online: true,
      exitNodeOption: false,
      exitNodeActive: false,
      primaryRoutes: [],
    },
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
    proxyLevelOfControl: "controllable_by_this_extension",
    canControlProxy: true,
    proxyStatus: "ok",
    proxyMessage: "Ready",
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<ExtensionStateSnapshot> = {}): ExtensionStateSnapshot {
  const localEngine: ManagedEngineView = {
    id: "local-1",
    label: "Local IWA",
    role: "admin",
    connected: true,
    authError: null,
    status: makeStatus(),
  };
  return {
    proxyMode: "default",
    failSafeMode: "fail_closed",
    activeEngineId: "local-1",
    profileLabel: "Primary Profile",
    localIwaOrigin: "isolated-app://testbundleid",
    localIwaWindowOpen: true,
    localIwaKnownInstalled: true,
    localIwaLaunchState: "idle",
    levelOfControl: "controllable_by_this_extension",
    preflight: makePreflight(),
    theme: "system",
    combinedConflicts: [],
    failClosedAlert: null,
    engines: [localEngine],
    lastError: null,
    ...overrides,
  };
}

function installChromeMock(
  initialSnapshot: ExtensionStateSnapshot,
  onCommand?: (cmd: PopupCommand) => unknown
) {
  let snapshot = initialSnapshot;
  const portListeners: Array<(msg: unknown) => void> = [];
  const commands: PopupCommand[] = [];
  const tabsCreate = vi.fn(async () => ({}));

  const chromeMock = {
    runtime: {
      connect: vi.fn(() => ({
        onMessage: { addListener: (fn: (msg: unknown) => void) => portListeners.push(fn) },
        onDisconnect: { addListener: vi.fn() },
        disconnect: vi.fn(),
      })),
      sendMessage: vi.fn(async (raw: PopupCommand) => {
        commands.push(raw);
        const custom = onCommand?.(raw);
        if (custom !== undefined) {
          return { ok: true, data: custom };
        }
        return { ok: true, data: snapshot };
      }),
    },
    tabs: { create: tabsCreate },
  };
  (globalThis as { chrome?: unknown }).chrome = chromeMock;

  return {
    commands,
    tabsCreate,
    pushSnapshot(next: ExtensionStateSnapshot) {
      snapshot = next;
      for (const fn of portListeners) {
        fn({ type: "STATE_SNAPSHOT", state: next });
      }
    },
  };
}

async function flush(turns = 10) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

async function flushEffects() {
  await new Promise<void>((r) => setTimeout(r, 0));
  await flush();
  await new Promise<void>((r) => setTimeout(r, 0));
  await flush();
}

describe("Popup utilities and Preact components", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    (globalThis as { __TSPROXY_CONFIG__?: unknown }).__TSPROXY_CONFIG__ = {
      iwaOrigin: "isolated-app://testbundleid",
      iwaBundleId: "testbundleid",
      updateManifestUrl: "https://example.invalid/update_manifest.json",
      appVersion: "0.4.1",
    };
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("writeClipboardText falls back to execCommand and openOrCopyChromeUrl falls back to clipboard", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    await writeClipboardText("hello");
    expect(writeText).toHaveBeenCalledWith("hello");

    // Fallback when clipboard.writeText rejects
    writeText.mockRejectedValueOnce(new Error("denied"));
    const execCopy = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCopy,
    });
    await writeClipboardText("fallback");
    expect(execCopy).toHaveBeenCalledWith("copy");

    // openOrCopyChromeUrl uses tabs.create, then clipboard on failure
    const mock = installChromeMock(makeSnapshot());
    const onNotice = vi.fn();
    const onError = vi.fn();
    await openOrCopyChromeUrl("chrome://policy", "chrome://policy", onNotice, onError);
    expect(mock.tabsCreate).toHaveBeenCalledWith({ url: "chrome://policy" });

    mock.tabsCreate.mockRejectedValueOnce(new Error("blocked"));
    await openOrCopyChromeUrl("chrome://iwa-dev", "chrome://iwa-dev", onNotice, onError);
    expect(writeText).toHaveBeenLastCalledWith("chrome://iwa-dev");
    expect(onNotice).toHaveBeenCalledWith("Copied chrome://iwa-dev");
    expect(onError).not.toHaveBeenCalled();
  });

  it("App enforces mode enablement, dispatches proxy.setMode and failClosed.recover, toggles conflicts, and switches to InstallGuide", async () => {
    const snap = makeSnapshot({
      proxyMode: "combined",
      failClosedAlert: {
        active: true,
        reason: "Engine lost",
        targetMode: "tailnet",
        at: Date.now(),
      },
      combinedConflicts: [
        {
          kind: "subnet_overlap",
          value: "10.0.0.0/24",
          engines: [
            { id: "a", label: "Personal" },
            { id: "b", label: "Work" },
          ],
        },
      ],
    });
    const mock = installChromeMock(snap);

    render(<App />, container);
    expect(container.textContent).toContain("Loading TsProxy");
    await flushEffects();

    const modeBtn = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>(".mode-btn")].find(
        (b) => b.textContent?.trim() === label
      )!;
    const btnByText = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.textContent?.trim() === label
      )!;

    // Exit Node disabled without activeExitNode
    expect(modeBtn("Exit Node").disabled).toBe(true);
    expect(modeBtn("Combined").disabled).toBe(false);

    // Click Tailnet -> sends proxy.setMode
    modeBtn("Tailnet").click();
    await flushEffects();
    expect(mock.commands).toContainEqual({ type: "proxy.setMode", mode: "tailnet" });

    // Fail-closed banner buttons
    expect(container.textContent).toContain("FAIL-CLOSED");
    btnByText("Relaunch Engine").click();
    await flushEffects();
    expect(mock.commands).toContainEqual({ type: "failClosed.recover", action: "relaunch" });
    btnByText("Switch to Default").click();
    await flushEffects();
    expect(mock.commands).toContainEqual({ type: "failClosed.recover", action: "default" });
    btnByText("Direct").click();
    await flushEffects();

    // Combined conflicts toggle
    expect(container.textContent).not.toContain("10.0.0.0/24");
    btnByText("Details").click();
    await flushEffects();
    expect(container.textContent).toContain("10.0.0.0/24");

    // Push snapshot with activeExitNode + blocked proxy -> Exit Node enabled when controllable, non-default disabled when blocked
    mock.pushSnapshot(
      makeSnapshot({
        engines: [
          {
            id: "local-1",
            label: "Local IWA",
            role: "admin",
            connected: true,
            authError: null,
            status: makeStatus({ activeExitNode: { id: "exit-1", label: "exit-box" } }),
          },
        ],
      })
    );
    await flushEffects();
    expect(modeBtn("Exit Node").disabled).toBe(false);

    mock.pushSnapshot(
      makeSnapshot({
        preflight: makePreflight({
          canControlProxy: false,
          proxyStatus: "error",
          proxyMessage: "Policy blocked",
        }),
        engines: [
          {
            id: "local-1",
            label: "Local IWA",
            role: "admin",
            connected: false,
            authError: null,
            status: null,
          },
        ],
      })
    );
    await flushEffects();
    expect(modeBtn("Default").disabled).toBe(false);
    expect(modeBtn("Direct").disabled).toBe(true);
    expect(modeBtn("Tailnet").disabled).toBe(true);
    expect(modeBtn("Combined").disabled).toBe(true);

    // Push not_installed -> shows InstallGuide; push connected -> closes InstallGuide
    mock.pushSnapshot(
      makeSnapshot({
        localIwaKnownInstalled: false,
        localIwaLaunchState: "not_installed",
        engines: [
          {
            id: "local-1",
            label: "Local IWA",
            role: "admin",
            connected: false,
            authError: null,
            status: null,
          },
        ],
      })
    );
    await flushEffects();
    expect(container.textContent).toContain("Install TsProxy Isolated Web App");

    mock.pushSnapshot(makeSnapshot());
    await flushEffects();
    expect(container.textContent).not.toContain("Install TsProxy Isolated Web App");
  });

  it("SharingTab renders invite countdown expiry and revokes clients", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const mock = installChromeMock(makeSnapshot());
    const localAdmin: ManagedEngineView = {
      id: "local-1",
      label: "Local IWA",
      role: "admin",
      connected: true,
      authError: null,
      status: makeStatus({
        pendingInvite: {
          uri: "tsproxy2://pair-token-abcdefghijklmnopqrstuvwxyz",
          seq: 3,
          createdAt: now,
          expiresAt: now + 60_000,
        },
        sharedClients: [
          {
            clientId: "cid-1",
            label: "Work Profile",
            connected: true,
            createdAt: now - 10_000,
            lastSeenAt: now - 1000,
          },
        ],
      }),
    };

    const snap = makeSnapshot({ engines: [localAdmin] });
    render(
      <SharingTab
        snapshot={snap}
        localAdminEngine={localAdmin}
        onNotice={vi.fn()}
        onError={vi.fn()}
      />,
      container
    );
    await flush();
    expect(container.textContent).toContain("expires in 1:00");
    expect(container.textContent).toContain("Work Profile");

    // Revoke single client and revoke all
    const btns = [...container.querySelectorAll<HTMLButtonElement>("button")];
    btns.find((b) => b.textContent?.trim() === "Revoke")!.click();
    await flush();
    expect(mock.commands).toContainEqual({
      type: "engine.adminRpc",
      req: { method: "engine.revokeClient", params: { clientId: "cid-1" } },
    });
    btns.find((b) => b.textContent?.trim() === "Revoke All")!.click();
    await flush();
    expect(mock.commands).toContainEqual({
      type: "engine.adminRpc",
      req: { method: "engine.revokeAllClients" },
    });

    // Advance past invite expiry -> flips to No active key
    await vi.advanceTimersByTimeAsync(61_000);
    await flush();
    expect(container.textContent).toContain("No active key");
    expect(container.textContent).toContain("Generate & Copy Key");
  });

  it("StatusTab handles offline admin/readonly states and filters peers by name, IP, tag, and pq", async () => {
    // 1. Offline admin installed vs not installed
    const offlineAdmin: ManagedEngineView = {
      id: "local-1",
      label: "Local IWA",
      role: "admin",
      connected: false,
      authError: null,
      status: null,
    };
    render(
      <StatusTab
        engine={offlineAdmin}
        localIwaKnownInstalled={true}
        localIwaLaunchState="idle"
        onOpenInstallGuide={vi.fn()}
        onNotice={vi.fn()}
        onError={vi.fn()}
      />,
      container
    );
    expect(container.textContent).toContain("Launch Engine");

    render(
      <StatusTab
        engine={offlineAdmin}
        localIwaKnownInstalled={false}
        localIwaLaunchState="idle"
        onOpenInstallGuide={vi.fn()}
        onNotice={vi.fn()}
        onError={vi.fn()}
      />,
      container
    );
    expect(container.textContent).toContain("Install IWA");

    // 2. Offline readonly authError
    render(
      <StatusTab
        engine={{
          id: "rem-1",
          label: "Remote",
          role: "readonly",
          connected: false,
          authError: "Client revoked",
          port: 61234,
          status: null,
        }}
        localIwaKnownInstalled={true}
        localIwaLaunchState="idle"
        onOpenInstallGuide={vi.fn()}
        onNotice={vi.fn()}
        onError={vi.fn()}
      />,
      container
    );
    expect(container.textContent).toContain("Auth Failed");
    expect(container.textContent).toContain("Client revoked");

    // 3. Online peer filtering
    const onlineAdmin: ManagedEngineView = {
      id: "local-1",
      label: "Local IWA",
      role: "admin",
      connected: true,
      authError: null,
      status: makeStatus({
        peers: [
          {
            id: "p1",
            hostName: "host-a",
            dnsName: "nas-alpha.tail.ts.net",
            tailscaleIps: ["100.64.0.10"],
            os: "linux",
            online: true,
            exitNodeOption: false,
            exitNodeActive: false,
            primaryRoutes: [],
            tags: ["tag:storage"],
            pqCapable: true,
          },
          {
            id: "p2",
            hostName: "host-b",
            dnsName: "web-beta.tail.ts.net",
            tailscaleIps: ["100.64.0.20"],
            os: "freebsd",
            online: true,
            exitNodeOption: false,
            exitNodeActive: false,
            primaryRoutes: [],
            tags: ["tag:web"],
            pqCapable: false,
          },
        ],
      }),
    };
    render(
      <StatusTab
        engine={onlineAdmin}
        localIwaKnownInstalled={true}
        localIwaLaunchState="idle"
        onOpenInstallGuide={vi.fn()}
        onNotice={vi.fn()}
        onError={vi.fn()}
      />,
      container
    );
    const search = container.querySelector<HTMLInputElement>("input[type='search'], input.input")!;
    const setQuery = async (val: string) => {
      search.value = val;
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    };

    expect(container.textContent).toContain("nas-alpha");
    expect(container.textContent).toContain("web-beta");

    await setQuery("100.64.0.20");
    expect(container.textContent).not.toContain("nas-alpha");
    expect(container.textContent).toContain("web-beta");

    await setQuery("tag:storage");
    expect(container.textContent).toContain("nas-alpha");
    expect(container.textContent).not.toContain("web-beta");

    await setQuery("pq");
    expect(container.textContent).toContain("nas-alpha");
    expect(container.textContent).not.toContain("web-beta");
  });
});
