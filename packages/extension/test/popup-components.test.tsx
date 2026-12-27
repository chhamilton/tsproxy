// @vitest-environment happy-dom
import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EngineStatus, defaultTailscalePrefs } from "@tsproxy/shared";
import { createInitialPreflight } from "../src/background/preflight.js";
import { App } from "../src/popup/App.js";
import { InstallGuide } from "../src/popup/components/InstallGuide.js";
import { NodeCopyControls } from "../src/popup/components/NodeCopyControls.js";
import { SettingsTab } from "../src/popup/components/SettingsTab.js";
import { SharingTab } from "../src/popup/components/SharingTab.js";
import { StatusTab } from "../src/popup/components/StatusTab.js";
import { sendCommand } from "../src/popup/rpc.js";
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
    localIwaKnownInstalled: true,
    localIwaLaunchState: "idle",
    preflight: makePreflight(),
    theme: "system",
    combinedConflicts: [],
    failClosedAlert: null,
    localAutoRestart: null,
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
    await vi.advanceTimersByTimeAsync(20);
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
    await vi.advanceTimersByTimeAsync(20);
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

  it("SettingsTab handles theme, fail-safe, recheck, prefs normalization, and two-step logout", async () => {
    vi.useFakeTimers();
    const onNotice = vi.fn();
    const onError = vi.fn();
    const onOpenInstallGuide = vi.fn();
    const localAdmin: ManagedEngineView = {
      id: "local-1",
      label: "Local IWA",
      role: "admin",
      connected: true,
      authError: null,
      status: makeStatus({
        appVersion: "0.4.0",
        prefs: {
          ...defaultTailscalePrefs(),
          controlUrl: "https://controlplane.tailscale.com/",
          hostname: "my-chromebook",
          directUdp: true,
        },
      }),
    };
    const snap = makeSnapshot({ engines: [localAdmin] });
    const mock = installChromeMock(snap);

    render(
      <SettingsTab
        snapshot={snap}
        localAdminEngine={localAdmin}
        onOpenInstallGuide={onOpenInstallGuide}
        onNotice={onNotice}
        onError={onError}
      />,
      container
    );
    await vi.advanceTimersByTimeAsync(20);
    await flush();

    // Version mismatch warning
    expect(container.textContent).toContain("IWA v0.4.0 (mismatch)");

    // Appearance theme toggle
    const themeBtns = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Theme"] button')];
    themeBtns.find((b) => b.textContent?.trim() === "Dark")!.click();
    await flush();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("tsproxy-theme")).toBe("dark");
    expect(mock.commands).toContainEqual({ type: "ui.setTheme", theme: "dark" });

    // Fail-safe radio toggle
    const radios = [...container.querySelectorAll<HTMLInputElement>('input[name="failsafe"]')];
    radios[1]!.click();
    radios[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(mock.commands).toContainEqual({ type: "proxy.setFailSafeMode", mode: "fail_open" });

    // Preflight re-check
    const recheckBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Re-check"
    )!;
    recheckBtn.click();
    await flush();
    expect(mock.commands).toContainEqual({ type: "preflight.recheck" });

    // Save node prefs (default controlUrl normalized to "", hostname trimmed, directUdp toggled)
    const prefsForm = container.querySelector<HTMLFormElement>("form.card")!;
    const textInputs = [...prefsForm.querySelectorAll<HTMLInputElement>('input[type="text"]')];
    textInputs[0]!.value = "My Personal Engine";
    textInputs[0]!.dispatchEvent(new Event("input", { bubbles: true }));
    textInputs[1]!.value = "  my-box  ";
    textInputs[1]!.dispatchEvent(new Event("input", { bubbles: true }));
    const directUdpCheckbox = [...prefsForm.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].at(-1)!;
    directUdpCheckbox.checked = false;
    directUdpCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(20);
    await flush();

    prefsForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.advanceTimersByTimeAsync(20);
    await flush();
    expect(mock.commands).toContainEqual({
      type: "engine.adminRpc",
      req: { method: "engine.setLabel", params: { label: "My Personal Engine" } },
    });
    expect(mock.commands).toContainEqual({
      type: "engine.adminRpc",
      req: {
        method: "engine.setPrefs",
        params: {
          controlUrl: "",
          hostname: "my-box",
          acceptDns: true,
          acceptRoutes: true,
          allowLan: true,
          directUdp: false,
        },
      },
    });
    expect(onNotice).toHaveBeenCalledWith("Saved node preferences.");

    // Two-step logout: resets after 4s if unconfirmed
    const logoutBtn = () =>
      [...prefsForm.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        /Log Out/.test(b.textContent ?? "")
      )!;
    expect(logoutBtn().textContent?.trim()).toBe("Log Out");
    logoutBtn().click();
    await vi.advanceTimersByTimeAsync(20);
    await flush();
    expect(logoutBtn().textContent?.trim()).toBe("Confirm Log Out");
    expect(mock.commands.some((c) => c.type === "engine.adminRpc" && c.req.method === "engine.logout")).toBe(false);

    await vi.advanceTimersByTimeAsync(4000);
    await vi.advanceTimersByTimeAsync(20);
    await flush();
    expect(logoutBtn().textContent?.trim()).toBe("Log Out");

    // Click twice to confirm logout
    logoutBtn().click();
    await vi.advanceTimersByTimeAsync(20);
    await flush();
    logoutBtn().click();
    await vi.advanceTimersByTimeAsync(20);
    await flush();
    expect(mock.commands).toContainEqual({
      type: "engine.adminRpc",
      req: { method: "engine.logout" },
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it("SettingsTab validates SSH relay port, rolls back toggle on RPC error, and shows disconnected fallback", async () => {
    const onNotice = vi.fn();
    const onError = vi.fn();
    let rejectToggle = true;

    const localAdmin: ManagedEngineView = {
      id: "local-1",
      label: "Local IWA",
      role: "admin",
      connected: true,
      authError: null,
      status: makeStatus({
        sshRelayConfig: { enabled: false, port: 65020 },
        sshRelayDiag: {
          enabled: false,
          listening: false,
          port: 65020,
          activeSessions: 0,
          totalSessions: 0,
          lastRoute: null,
          lastReject: null,
          lastError: null,
        },
      }),
    };
    const snap = makeSnapshot({ engines: [localAdmin] });
    const mock = installChromeMock(snap);
    const origSendMessage = (globalThis.chrome as { runtime: { sendMessage: typeof chrome.runtime.sendMessage } }).runtime.sendMessage;
    (globalThis.chrome as { runtime: { sendMessage: ReturnType<typeof vi.fn> } }).runtime.sendMessage = vi.fn(
      async (raw: PopupCommand) => {
        mock.commands.push(raw);
        if (
          raw.type === "engine.adminRpc" &&
          raw.req.method === "sshRelay.setConfig" &&
          "enabled" in raw.req.params &&
          rejectToggle
        ) {
          return { ok: false, error: "bind denied" };
        }
        if (raw.type === "engine.adminRpc" && raw.req.method === "sshRelay.setConfig") {
          return {
            ok: true,
            data: {
              config: { enabled: false, port: raw.req.params.port ?? 65020 },
              diag: {
                enabled: false,
                listening: false,
                port: raw.req.params.port ?? 65020,
                activeSessions: 0,
                totalSessions: 0,
                lastRoute: null,
                lastReject: null,
                lastError: null,
              },
            },
          };
        }
        return origSendMessage(raw);
      }
    );

    render(
      <SettingsTab
        snapshot={snap}
        localAdminEngine={localAdmin}
        onOpenInstallGuide={vi.fn()}
        onNotice={onNotice}
        onError={onError}
      />,
      container
    );
    await flush();

    // Toggle SSH relay -> RPC fails -> checkbox rolls back and error reported
    const relayCheckbox = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((el) =>
      el.parentElement?.textContent?.includes("Corp Relay v4")
    )!;
    expect(relayCheckbox.checked).toBe(false);
    relayCheckbox.checked = true;
    relayCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(onError).toHaveBeenCalledWith("bind denied");
    expect(relayCheckbox.checked).toBe(false);
    rejectToggle = false;

    // Also flush state commit after toggling port editor open
    const changePortBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Change port"
    )!;
    changePortBtn.click();
    await flushEffects();

    const portInput = container.querySelector<HTMLInputElement>('input[aria-label="SSH Relay Port"]')!;
    const portForm = portInput.closest("form")!;
    // Legacy v0.4.4 IWA (no capabilities / defaultPort): pre-fills active port and refuses empty submit
    expect(portInput.value).toBe("65020");
    expect(portInput.placeholder).toBe("");
    const countBeforeInvalid = mock.commands.length;

    portInput.value = "";
    portInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flushEffects();
    portForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushEffects();
    portInput.value = "80";
    portInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flushEffects();
    portForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushEffects();
    portInput.value = "70000";
    portInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flushEffects();
    portForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushEffects();
    expect(mock.commands).toHaveLength(countBeforeInvalid);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("SSH relay port must be an integer"));

    // Valid port 65022 dispatches sshRelay.setConfig and closes editor
    portInput.value = "65022";
    portInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flushEffects();
    portForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushEffects();
    expect(mock.commands).toContainEqual({
      type: "engine.adminRpc",
      req: { method: "sshRelay.setConfig", params: { port: 65022 } },
    });
    expect(container.querySelector('input[aria-label="SSH Relay Port"]')).toBeNull();
    expect(onNotice).toHaveBeenCalledWith("SSH relay port saved (127.0.0.1:65022).");

    // Modern IWA with default port (no local override): box is empty and shows default greyed out via placeholder
    const modernDefaultLocal: ManagedEngineView = {
      ...localAdmin,
      status: makeStatus({
        capabilities: ["sshRelay.portOverride", "sshRelay.syncedDefaultPort"],
        sshRelayConfig: { enabled: false, port: 65020, defaultPort: 65020, customPort: null },
        sshRelayDiag: {
          enabled: false,
          listening: false,
          port: null,
          targetPort: 65020,
          activeSessions: 0,
          totalSessions: 0,
          lastRoute: null,
          lastReject: null,
          lastError: null,
          lastErrorAt: null,
        },
      }),
    };
    render(
      <SettingsTab
        snapshot={makeSnapshot({ engines: [modernDefaultLocal] })}
        localAdminEngine={modernDefaultLocal}
        onOpenInstallGuide={vi.fn()}
        onNotice={onNotice}
        onError={onError}
      />,
      container
    );
    await flush();
    const changePortBtnDefault = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Change port"
    )!;
    changePortBtnDefault.click();
    await flushEffects();
    const portInputDefault = container.querySelector<HTMLInputElement>('input[aria-label="SSH Relay Port"]')!;
    expect(portInputDefault.value).toBe("");
    expect(portInputDefault.placeholder).toBe("65020");
    const hidePortBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Hide port"
    )!;
    hidePortBtn.click();
    await flushEffects();

    // Re-render with a local custom override + bind error, then clear box to empty -> reverts to default port
    const customLocal: ManagedEngineView = {
      ...localAdmin,
      status: makeStatus({
        capabilities: ["sshRelay.portOverride", "sshRelay.syncedDefaultPort"],
        sshRelayConfig: { enabled: false, port: 65022, defaultPort: 65020, customPort: 65022 },
        sshRelayDiag: {
          enabled: false,
          listening: false,
          port: null,
          targetPort: 65022,
          activeSessions: 0,
          totalSessions: 0,
          lastRoute: null,
          lastReject: null,
          lastError: "Port 127.0.0.1:65022 is already in use",
          lastErrorAt: Date.now(),
        },
      }),
    };
    render(
      <SettingsTab
        snapshot={makeSnapshot({ engines: [customLocal] })}
        localAdminEngine={customLocal}
        onOpenInstallGuide={vi.fn()}
        onNotice={onNotice}
        onError={onError}
      />,
      container
    );
    await flush();
    expect(container.textContent).toContain("Bind Error");
    expect(container.textContent).toContain("Port 127.0.0.1:65022 is already in use");

    const changePortBtn2 = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Change port"
    )!;
    changePortBtn2.click();
    await flushEffects();
    const portInput2 = container.querySelector<HTMLInputElement>('input[aria-label="SSH Relay Port"]')!;
    expect(portInput2.value).toBe("65022");
    expect(portInput2.placeholder).toBe("65020");

    // Clear the input box to empty and submit -> sends { port: null } to revert to default
    portInput2.value = "";
    portInput2.dispatchEvent(new Event("input", { bubbles: true }));
    await flushEffects();
    portInput2.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushEffects();
    expect(mock.commands).toContainEqual({
      type: "engine.adminRpc",
      req: { method: "sshRelay.setConfig", params: { port: null } },
    });
    expect(onNotice).toHaveBeenCalledWith("SSH relay using default port (127.0.0.1:65020).");

    // Disconnected fallback card
    const offlineSnap = makeSnapshot({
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
    });
    render(
      <SettingsTab
        snapshot={offlineSnap}
        localAdminEngine={offlineSnap.engines[0]}
        onOpenInstallGuide={vi.fn()}
        onNotice={onNotice}
        onError={onError}
      />,
      container
    );
    await flush();
    expect(container.textContent).toContain("Launch the same-profile IWA to configure Control Server URL");
  });

  it("NodeCopyControls copies primary addresses and expands/copies from multi-address menu", async () => {
    const onCopy = vi.fn();
    const onToggleExpand = vi.fn();
    const node = {
      hostName: "raw-host",
      dnsName: "nas.tail.ts.net",
      tailscaleIps: ["100.64.0.10", "fd7a:115c:a1e0::10"],
    };

    render(
      <NodeCopyControls
        nodeKey="p1"
        nodeName="nas"
        node={node}
        expanded={false}
        onToggleExpand={onToggleExpand}
        copiedId={null}
        onCopy={onCopy}
      />,
      container
    );

    const ipBtn = container.querySelector<HTMLButtonElement>(".copy-btn-ip")!;
    const hostBtn = container.querySelector<HTMLButtonElement>(".copy-btn-host")!;
    const moreBtn = container.querySelector<HTMLButtonElement>(".copy-more-btn")!;

    ipBtn.click();
    expect(onCopy).toHaveBeenLastCalledWith("p1:inline:ipv4:100.64.0.10", "100.64.0.10", "100.64.0.10");

    hostBtn.click();
    expect(onCopy).toHaveBeenLastCalledWith(
      "p1:inline:fqdn:nas.tail.ts.net",
      "nas.tail.ts.net",
      "nas.tail.ts.net"
    );

    moreBtn.click();
    expect(onToggleExpand).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".copy-menu")).toBeNull();

    // Expanded state shows all addresses including IPv6 and marks copied row
    render(
      <NodeCopyControls
        nodeKey="p1"
        nodeName="nas"
        node={node}
        expanded={true}
        onToggleExpand={onToggleExpand}
        copiedId="p1:menu:ipv6:fd7a:115c:a1e0::10"
        onCopy={onCopy}
      />,
      container
    );
    const menuRows = [...container.querySelectorAll<HTMLButtonElement>(".copy-menu-row")];
    expect(menuRows.length).toBeGreaterThanOrEqual(3);
    const v6Row = menuRows.find((r) => r.textContent?.includes("fd7a:115c:a1e0::10"))!;
    expect(v6Row.className).toContain("copied");
    expect(v6Row.textContent).toContain("Copied");
    v6Row.click();
    expect(onCopy).toHaveBeenLastCalledWith(
      "p1:menu:ipv6:fd7a:115c:a1e0::10",
      "fd7a:115c:a1e0::10",
      "fd7a:115c:a1e0::10"
    );
  });

  it("StatusTab renders local-network permission banners and dispatches engine.focusLocal actions", async () => {
    const snap = makeSnapshot();
    const mock = installChromeMock(snap);
    const makeUdpDiag = (
      overrides: Partial<NonNullable<EngineStatus["udpDiag"]>>
    ): NonNullable<EngineStatus["udpDiag"]> => ({
      available: true,
      enabled: false,
      activeSockets: 0,
      txPackets: 0,
      rxPackets: 0,
      txDropped: 0,
      rxDropped: 0,
      txErrors: 0,
      rebinds: 0,
      lastError: null,
      ...overrides,
    });

    const renderStatus = (status: EngineStatus) => {
      render(
        <StatusTab
          engine={{
            id: "local-1",
            label: "Local IWA",
            role: "admin",
            connected: true,
            authError: null,
            status,
          }}
          localIwaKnownInstalled={true}
          localIwaLaunchState="idle"
          onOpenInstallGuide={vi.fn()}
          onNotice={vi.fn()}
          onError={vi.fn()}
        />,
        container
      );
    };

    // Prompt state: warning banner + Grant Permission button
    renderStatus(
      makeStatus({
        udpDiag: makeUdpDiag({
          localNetworkPermission: "prompt",
          lastError: "Local network permission required for direct P2P",
        }),
      })
    );
    await flush();
    expect(container.textContent).toContain("Local Network Permission Needed");
    expect(container.textContent).toContain("DERP-only (local network permission needed)");
    const grantBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Grant Permission"
    )!;
    grantBtn.click();
    await flush();
    expect(mock.commands).toContainEqual({
      type: "engine.focusLocal",
      requestLocalNetworkPermission: true,
    });

    // Denied state: warning banner + Open Engine Window button without auto-prompt flag
    mock.commands.length = 0;
    renderStatus(
      makeStatus({
        udpDiag: makeUdpDiag({
          localNetworkPermission: "denied",
          lastError: "Local network permission denied",
        }),
      })
    );
    await flush();
    expect(container.textContent).toContain("Local Network Permission Blocked");
    expect(container.textContent).toContain("DERP-only (local network permission denied)");
    const openBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Open Engine Window"
    )!;
    openBtn.click();
    await flush();
    expect(mock.commands).toContainEqual({ type: "engine.focusLocal" });

    // No banner when directUdp is disabled
    renderStatus(
      makeStatus({
        prefs: { ...defaultTailscalePrefs(), directUdp: false },
        udpDiag: makeUdpDiag({ localNetworkPermission: "prompt" }),
      })
    );
    await flush();
    expect(container.querySelector(".banner-warn")).toBeNull();
    expect(container.textContent).toContain("disabled (DERP-only)");

    // No banner when Direct UDP is enabled
    renderStatus(
      makeStatus({
        udpDiag: makeUdpDiag({
          enabled: true,
          activeSockets: 2,
          localNetworkPermission: "granted",
        }),
      })
    );
    await flush();
    expect(container.querySelector(".banner-warn")).toBeNull();
    expect(container.textContent).toContain("Direct UDP: active");

    // No banner during initial startup before probe resolves
    renderStatus(
      makeStatus({
        udpDiag: makeUdpDiag({
          enabled: false,
          localNetworkPermission: "granted",
          lastError: null,
        }),
      })
    );
    await flush();
    expect(container.querySelector(".banner-warn")).toBeNull();
    expect(container.textContent).toContain("Direct UDP: starting…");
  });

  it("StatusTab hides This Device card when selfNode is null and renders it when authenticated", async () => {
    installChromeMock(makeSnapshot());
    const renderStatus = (status: EngineStatus) => {
      render(
        <StatusTab
          engine={{
            id: "local-1",
            label: "Local IWA",
            role: "admin",
            connected: true,
            authError: null,
            status,
          }}
          localIwaKnownInstalled={true}
          localIwaLaunchState="idle"
          onOpenInstallGuide={vi.fn()}
          onNotice={vi.fn()}
          onError={vi.fn()}
        />,
        container
      );
    };

    renderStatus(makeStatus({ backendState: "NeedsLogin", selfNode: null }));
    await flush();
    expect(container.textContent).not.toContain("This Device");

    renderStatus(makeStatus());
    await flush();
    expect(container.textContent).toContain("This Device");
    expect(container.textContent).toContain("chromebook");
  });

  it("App FAIL-CLOSED banner renders auto-restart countdown, relaunching, exhausted, and Start Engine when paused", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);

      // 1. Scheduled countdown
      const scheduled = installChromeMock(
        makeSnapshot({
          proxyMode: "tailnet",
          failClosedAlert: {
            active: true,
            reason: "Local IWA port disconnected",
            targetMode: "tailnet",
            at: 1_000_000,
          },
          localAutoRestart: {
            status: "scheduled",
            attempt: 3,
            maxAttempts: 3,
            retryAt: 1_010_000,
          },
        })
      );
      render(<App />, container);
      await vi.advanceTimersByTimeAsync(0);
      await flush();
      expect(container.textContent).toContain("Retrying automatically in 10s (attempt 3 of 3)…");

      await vi.advanceTimersByTimeAsync(3000);
      await flush();
      expect(container.textContent).toContain("Retrying automatically in 7s (attempt 3 of 3)…");

      // 2. Relaunching state
      scheduled.pushSnapshot(
        makeSnapshot({
          proxyMode: "tailnet",
          failClosedAlert: {
            active: true,
            reason: "Local IWA port disconnected",
            targetMode: "tailnet",
            at: 1_000_000,
          },
          localAutoRestart: {
            status: "relaunching",
            attempt: 3,
            maxAttempts: 3,
            retryAt: null,
          },
        })
      );
      await vi.advanceTimersByTimeAsync(0);
      await flush();
      expect(container.textContent).toContain(
        "Relaunching engine automatically (attempt 3 of 3)…"
      );

      // 3. Exhausted state
      scheduled.pushSnapshot(
        makeSnapshot({
          proxyMode: "tailnet",
          failClosedAlert: {
            active: true,
            reason: "Local IWA port disconnected",
            targetMode: "tailnet",
            at: 1_000_000,
          },
          localAutoRestart: {
            status: "exhausted",
            attempt: 3,
            maxAttempts: 3,
            retryAt: null,
          },
        })
      );
      await vi.advanceTimersByTimeAsync(0);
      await flush();
      expect(container.textContent).toContain(
        "Automatic recovery paused after 3 crashes. Click Relaunch Engine to restart manually."
      );

      // 4. Paused local engine shows Start Engine and dispatches action: "start"
      scheduled.commands.length = 0;
      scheduled.pushSnapshot(
        makeSnapshot({
          proxyMode: "tailnet",
          failClosedAlert: {
            active: true,
            reason: "Active engine paused",
            targetMode: "tailnet",
            at: 1_000_000,
          },
          localAutoRestart: null,
          engines: [
            {
              id: "local-1",
              label: "Local IWA",
              role: "admin",
              connected: true,
              authError: null,
              status: makeStatus({ backendState: "Stopped", socksPort: 41001 }),
            },
          ],
        })
      );
      await vi.advanceTimersByTimeAsync(0);
      await flush();
      const startBtn = Array.from(container.querySelectorAll(".banner-actions button")).find(
        (b) => b.textContent?.trim() === "Start Engine"
      ) as HTMLButtonElement | undefined;
      expect(startBtn).toBeDefined();
      startBtn!.click();
      await flush();
      expect(scheduled.commands).toContainEqual({
        type: "failClosed.recover",
        action: "start",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("StatusTab shows Network Offline banner and Offline pill when networkOffline is true", async () => {
    installChromeMock(makeSnapshot());
    render(
      <StatusTab
        engine={{
          id: "local-1",
          label: "Local IWA",
          role: "admin",
          connected: true,
          authError: null,
          status: makeStatus({ backendState: "Running", networkOffline: true }),
        }}
        localIwaKnownInstalled={true}
        localIwaLaunchState="idle"
        onOpenInstallGuide={vi.fn()}
        onNotice={vi.fn()}
        onError={vi.fn()}
      />,
      container
    );
    await flush();
    expect(container.textContent).toContain("Network Offline");
    const pill = container.querySelector(".card-title .pill");
    expect(pill?.textContent?.trim()).toBe("Offline");
    expect(pill?.querySelector(".dot-warn")).not.toBeNull();
  });

  it("App dismisses snapshot.lastError via ui.clearError command", async () => {
    vi.useFakeTimers();
    try {
      const mock = installChromeMock(makeSnapshot({ lastError: "Backend rejected command" }));
      render(<App />, container);
      await vi.advanceTimersByTimeAsync(0);
      await flush();

      expect(container.textContent).toContain("Backend rejected command");
      const dismissBtn = container.querySelector(
        'button[aria-label="Dismiss error"]'
      ) as HTMLButtonElement | null;
      expect(dismissBtn).not.toBeNull();
      dismissBtn!.click();
      await flush();

      expect(mock.commands).toContainEqual({ type: "ui.clearError" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("App renders error banner with Retry when initial popup.getState fails and recovers on Retry", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const snap = makeSnapshot();
      const chromeMock = {
        runtime: {
          connect: vi.fn(() => ({
            onMessage: { addListener: vi.fn() },
            onDisconnect: { addListener: vi.fn() },
            disconnect: vi.fn(),
          })),
          sendMessage: vi.fn(async (raw: PopupCommand) => {
            if (raw.type === "popup.getState") {
              calls += 1;
              if (calls === 1) {
                return { ok: false, error: "Service worker unavailable" };
              }
            }
            return { ok: true, data: snap };
          }),
        },
        tabs: { create: vi.fn(async () => ({})) },
      };
      (globalThis as { chrome?: unknown }).chrome = chromeMock;

      render(<App />, container);
      await vi.advanceTimersByTimeAsync(0);
      await flush();

      expect(container.textContent).toContain("Failed to Load TsProxy");
      expect(container.textContent).toContain("Service worker unavailable");
      expect(container.textContent).not.toContain("Loading TsProxy…");

      const retryBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Retry"
      ) as HTMLButtonElement | undefined;
      expect(retryBtn).toBeDefined();
      retryBtn!.click();
      await vi.advanceTimersByTimeAsync(0);
      await flush();

      expect(calls).toBe(2);
      expect(container.querySelector('[role="tablist"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("SharingTab reports non-copied notice when clipboard fails and reports error on removeRemote failure", async () => {
    const onNotice = vi.fn();
    const onError = vi.fn();
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => { throw new Error("Denied"); }) },
    });
    const origExec = Object.getOwnPropertyDescriptor(document, "execCommand");
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });

    try {
      const snap = makeSnapshot({
        engines: [
          {
            id: "local-1",
            label: "Local IWA",
            role: "admin",
            connected: true,
            authError: null,
            status: makeStatus(),
          },
          {
            id: "remote-1",
            label: "Remote Host",
            role: "readonly",
            connected: false,
            authError: null,
            status: null,
            port: 49999,
          },
        ],
      });
      const chromeMock = {
        runtime: {
          connect: vi.fn(() => ({
            onMessage: { addListener: vi.fn() },
            onDisconnect: { addListener: vi.fn() },
            disconnect: vi.fn(),
          })),
          sendMessage: vi.fn(async (raw: PopupCommand) => {
            if (raw.type === "engine.adminRpc" && raw.req.method === "engine.createInvite") {
              return {
                ok: true,
                data: {
                  invite: {
                    seq: 1,
                    uri: "tsproxy://127.0.0.1:49999?token=abc",
                    expiresAt: Date.now() + 300_000,
                  },
                },
              };
            }
            if (raw.type === "engine.removeRemote") {
              return { ok: false, error: "Remove failed" };
            }
            return { ok: true, data: snap };
          }),
        },
        tabs: { create: vi.fn(async () => ({})) },
      };
      (globalThis as { chrome?: unknown }).chrome = chromeMock;

      render(
        <SharingTab
          snapshot={snap}
          localAdminEngine={snap.engines[0]}
          onNotice={onNotice}
          onError={onError}
        />,
        container
      );
      await flush();

      const genBtn = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Generate")
      ) as HTMLButtonElement | undefined;
      expect(genBtn).toBeDefined();
      genBtn!.click();
      await flush();

      expect(onNotice).toHaveBeenCalledWith(
        "Generated 5-minute single-use key. Click Copy Key to copy it."
      );

      const removeBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Remove"
      ) as HTMLButtonElement | undefined;
      expect(removeBtn).toBeDefined();
      removeBtn!.click();
      await flush();

      expect(onError).toHaveBeenCalledWith("Remove failed");
    } finally {
      if (origClipboard) {
        Object.defineProperty(navigator, "clipboard", origClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
      if (origExec) {
        Object.defineProperty(document, "execCommand", origExec);
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it("App resets StatusTab peerSearch when activeEngineId changes and exposes accessibility roles/labels", async () => {
    vi.useFakeTimers();
    try {
      const snap1 = makeSnapshot({
        activeEngineId: "local-1",
        engines: [
          {
            id: "local-1",
            label: "Local IWA",
            role: "admin",
            connected: true,
            authError: null,
            status: makeStatus({
              acceptedSubnets: ["10.0.0.0/24"],
              peers: [
                {
                  id: "peer-1",
                  hostName: "alpha",
                  dnsName: "alpha.tail.ts.net",
                  tailscaleIps: ["100.64.0.2"],
                  os: "linux",
                  online: true,
                  exitNodeOption: false,
                  exitNodeActive: false,
                  primaryRoutes: ["192.168.1.0/24"],
                },
              ],
            }),
          },
          {
            id: "remote-1",
            label: "Remote IWA",
            role: "readonly",
            connected: true,
            authError: null,
            status: makeStatus({ instanceId: "remote-1", label: "Remote IWA", peers: [] }),
          },
        ],
      });
      const mock = installChromeMock(snap1);
      render(<App />, container);
      await vi.advanceTimersByTimeAsync(0);
      await flush();

      const tablist = container.querySelector('[role="tablist"]');
      expect(tablist).not.toBeNull();
      const tabs = container.querySelectorAll('[role="tab"]');
      expect(tabs.length).toBe(3);
      expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
      expect(tabs[1]?.getAttribute("aria-selected")).toBe("false");
      expect(container.querySelector('select[aria-label="Active engine"]')).not.toBeNull();
      expect(container.querySelector('select[aria-label="Exit node"]')).not.toBeNull();

      const subnetChip = container.querySelector('button[aria-label="Copy subnet 10.0.0.0/24"]');
      expect(subnetChip?.tagName).toBe("BUTTON");
      const routeChip = container.querySelector('button[aria-label="Copy route 192.168.1.0/24"]');
      expect(routeChip?.tagName).toBe("BUTTON");

      const searchInput = container.querySelector(
        'input[aria-label="Search machines or IPs"]'
      ) as HTMLInputElement | null;
      expect(searchInput).not.toBeNull();
      searchInput!.value = "alpha";
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
      expect(searchInput!.value).toBe("alpha");

      mock.pushSnapshot({ ...snap1, activeEngineId: "remote-1" });
      await vi.advanceTimersByTimeAsync(0);
      await flush();

      const nextSearch = container.querySelector(
        'input[aria-label="Search machines or IPs"]'
      ) as HTMLInputElement | null;
      expect(nextSearch).not.toBeNull();
      expect(nextSearch!.value).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("InstallGuide renders 'within 8s' and button copy chip for chrome://policy", async () => {
    installChromeMock(makeSnapshot({ localIwaLaunchState: "not_installed" }));
    render(
      <InstallGuide
        snapshot={makeSnapshot({ localIwaLaunchState: "not_installed" })}
        onClose={vi.fn()}
        onNotice={vi.fn()}
        onError={vi.fn()}
      />,
      container
    );
    await flush();

    expect(container.textContent).toContain("within 8s");
    const policyBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "chrome://policy"
    );
    expect(policyBtn).toBeDefined();
    expect(policyBtn?.getAttribute("type")).toBe("button");
  });

  it("sendCommand handles undefined response, error envelope, and ok data", async () => {
    const sendMessage = vi.fn();
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: { sendMessage },
    };

    sendMessage.mockResolvedValueOnce(undefined);
    await expect(sendCommand({ type: "popup.getState" })).rejects.toThrow(
      "No response from background service worker"
    );

    sendMessage.mockResolvedValueOnce({ ok: false, error: "Boom" });
    await expect(sendCommand({ type: "popup.getState" })).rejects.toThrow("Boom");

    sendMessage.mockResolvedValueOnce({ ok: true, data: { value: 42 } });
    await expect(sendCommand<{ value: number }>({ type: "popup.getState" })).resolves.toEqual({
      value: 42,
    });
  });

  it("InstallGuide renders platform banners and wires action buttons and launch outcomes", async () => {
    const onClose = vi.fn();
    const onNotice = vi.fn();
    const onError = vi.fn();
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => {}) },
    });

    try {
      let launchResult: unknown = { ok: true, data: { ok: false, error: "Not installed" } };
      const mock = installChromeMock(makeSnapshot(), (cmd) => {
        if (cmd.type === "engine.launchLocal") {
          if (launchResult instanceof Error) {
            throw launchResult;
          }
          return (launchResult as { data: unknown }).data;
        }
        return undefined;
      });

      const renderGuide = (iwaPlatformStatus: "supported" | "flags_required" | "unsupported") => {
        render(
          <InstallGuide
            snapshot={makeSnapshot({
              localIwaLaunchState: "not_installed",
              preflight: makePreflight({
                iwaPlatformStatus,
                iwaPlatformNote: `note-${iwaPlatformStatus}`,
              }),
            })}
            onClose={onClose}
            onNotice={onNotice}
            onError={onError}
          />,
          container
        );
      };

      renderGuide("unsupported");
      await flush();
      expect(container.textContent).toContain("Platform Unsupported for IWAs");
      expect(container.textContent).toContain("note-unsupported");

      renderGuide("supported");
      await flush();
      expect(container.textContent).toContain("note-supported");

      renderGuide("flags_required");
      await flush();
      expect(container.textContent).toContain("Desktop Chrome Flags Required");

      const findBtn = (label: string) =>
        Array.from(container.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === label
        ) as HTMLButtonElement | undefined;

      findBtn("Open chrome://flags")?.click();
      findBtn("Open chrome://iwa-dev")?.click();
      findBtn("Open Policy")?.click();
      findBtn("Copy URL")?.click();
      findBtn("Copy Origin")?.click();
      findBtn("Back")?.click();
      await flush();

      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onNotice).toHaveBeenCalledWith("Copied chrome://iwa-dev");
      expect(onNotice).toHaveBeenCalledWith("Copied IWA Origin");

      findBtn("Already Installed? Launch IWA")?.click();
      await flush();
      expect(onError).toHaveBeenCalledWith("Not installed");

      launchResult = new Error("Launch threw");
      findBtn("Already Installed? Launch IWA")?.click();
      await flush();
      expect(onError).toHaveBeenCalledWith("Launch threw");

      launchResult = { ok: true, data: { ok: true } };
      onError.mockClear();
      findBtn("Already Installed? Launch IWA")?.click();
      await flush();
      expect(onError).not.toHaveBeenCalled();
      expect(mock.commands.some((c) => c.type === "engine.launchLocal")).toBe(true);
    } finally {
      if (origClipboard) {
        Object.defineProperty(navigator, "clipboard", origClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it("StatusTab / EngineStateCard / PeerListCard wire Pause/Start, Login, Pre-Auth Key, Exit Node, Ping, and copy chips", async () => {
    const onNotice = vi.fn();
    const onError = vi.fn();
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => {}) },
    });

    try {
      let loginError = false;
      let pingBehavior: "ok" | "err_field" | "throw" = "ok";
      const mock = installChromeMock(makeSnapshot(), (cmd) => {
        if (cmd.type === "engine.adminRpc") {
          if (cmd.req.method === "engine.login" && loginError) {
            throw new Error("Login failed");
          }
          if (cmd.req.method === "engine.ping") {
            if (pingBehavior === "throw") {
              throw new Error("Ping threw");
            }
            if (pingBehavior === "err_field") {
              return { error: "deadline exceeded" };
            }
            return { latencyMs: 14, via: "direct (198.51.100.10:41641)" };
          }
        }
        return {};
      });

      const peer = {
        id: "peer-1",
        hostName: "alpha",
        dnsName: "alpha.tail.ts.net",
        tailscaleIps: ["100.64.0.2"],
        os: "linux",
        online: true,
        exitNodeOption: true,
        exitNodeActive: false,
        primaryRoutes: ["192.168.10.0/24"],
      };

      const renderStatus = (status: EngineStatus) => {
        render(
          <StatusTab
            engine={{
              id: "local-1",
              label: "Local IWA",
              role: "admin",
              connected: true,
              authError: null,
              status,
            }}
            localIwaKnownInstalled={true}
            localIwaLaunchState="idle"
            onOpenInstallGuide={vi.fn()}
            onNotice={onNotice}
            onError={onError}
          />,
          container
        );
      };

      // Running -> Pause Engine, Exit Node select, copy subnet & route, Ping ok / err / throw
      renderStatus(
        makeStatus({
          backendState: "Running",
          acceptedSubnets: ["10.20.0.0/16"],
          peers: [peer],
        })
      );
      await flush();

      const findBtn = (label: string) =>
        Array.from(container.querySelectorAll("button")).find(
          (b) => b.textContent?.trim() === label
        ) as HTMLButtonElement | undefined;

      findBtn("Pause Engine")?.click();
      await flush();
      expect(mock.commands).toContainEqual({
        type: "engine.adminRpc",
        req: { method: "engine.down" },
      });

      const exitSelect = container.querySelector('select[aria-label="Exit node"]') as HTMLSelectElement;
      exitSelect.value = "peer-1";
      exitSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
      expect(mock.commands).toContainEqual({
        type: "engine.adminRpc",
        req: { method: "engine.setPrefs", params: { exitNodeId: "peer-1" } },
      });

      (container.querySelector('button[aria-label="Copy subnet 10.20.0.0/16"]') as HTMLButtonElement).click();
      (container.querySelector('button[aria-label="Copy route 192.168.10.0/24"]') as HTMLButtonElement).click();
      await flush();
      expect(onNotice).toHaveBeenCalledWith("Copied 10.20.0.0/16");
      expect(onNotice).toHaveBeenCalledWith("Copied 192.168.10.0/24");

      pingBehavior = "ok";
      findBtn("Ping")?.click();
      await flush();
      expect(container.textContent).toContain("Ping: 14ms (direct (198.51.100.10:41641))");

      pingBehavior = "err_field";
      findBtn("Ping")?.click();
      await flush();
      expect(container.textContent).toContain("Ping failed: deadline exceeded");

      pingBehavior = "throw";
      findBtn("Ping")?.click();
      await flush();
      expect(container.textContent).toContain("Ping failed: Ping threw");
      expect(onError).toHaveBeenCalledWith("Ping threw");

      // Stopped -> Start Engine
      renderStatus(makeStatus({ backendState: "Stopped", socksPort: null }));
      await flush();
      findBtn("Start Engine")?.click();
      await flush();
      expect(mock.commands).toContainEqual({
        type: "engine.adminRpc",
        req: { method: "engine.up" },
      });

      // NeedsLogin -> Browser login ok/err and Pre-Auth Key form submit ok/err
      renderStatus(makeStatus({ backendState: "NeedsLogin", selfNode: null, socksPort: null }));
      await flush();
      findBtn("Sign In with Browser")?.click();
      await flush();
      expect(mock.commands).toContainEqual({
        type: "engine.adminRpc",
        req: { method: "engine.login" },
      });

      loginError = true;
      onError.mockClear();
      findBtn("Sign In with Browser")?.click();
      await flush();
      expect(onError).toHaveBeenCalledWith("Login failed");

      findBtn("Use Pre-Auth Key")?.click();
      await flush();
      const keyInput = container.querySelector('input[aria-label="Pre-auth key"]') as HTMLInputElement;
      keyInput.value = "tskey-auth-secret";
      keyInput.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
      const form = keyInput.closest("form")!;

      loginError = false;
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flush();
      expect(mock.commands).toContainEqual({
        type: "engine.adminRpc",
        req: { method: "engine.login", params: { authKey: "tskey-auth-secret" } },
      });
      expect(onNotice).toHaveBeenCalledWith("Submitted pre-auth key.");

      findBtn("Use Pre-Auth Key")?.click();
      await flush();
      const keyInput2 = container.querySelector('input[aria-label="Pre-auth key"]') as HTMLInputElement;
      keyInput2.value = "tskey-auth-bad";
      keyInput2.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
      loginError = true;
      onError.mockClear();
      keyInput2.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flush();
      expect(onError).toHaveBeenCalledWith("Login failed");
    } finally {
      if (origClipboard) {
        Object.defineProperty(navigator, "clipboard", origClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it("App clears displayed proxy.setMode error when snapshot.lastError clears, and SharingTab stops invite interval after expiry", async () => {
    vi.useFakeTimers();
    try {
      const clearSpy = vi.spyOn(window, "clearInterval");
      const now = Date.now();
      const baseSnap = makeSnapshot({
        engines: [
          {
            id: "local-1",
            label: "Local",
            role: "admin",
            connected: true,
            status: makeStatus({
              pendingInvite: {
                seq: 1,
                uri: "tsproxy://v2/invite",
                createdAt: now - 1000,
                expiresAt: now + 1500,
              },
            }),
          },
        ],
      });
      let currentSnap = baseSnap;
      installChromeMock(baseSnap);
      (globalThis as { chrome: { runtime: { sendMessage: unknown } } }).chrome.runtime.sendMessage =
        vi.fn(async (msg: unknown) => {
          const raw = msg as { type?: string };
          if (raw.type === "proxy.setMode") {
            currentSnap = { ...baseSnap, lastError: "Mode switch blocked" };
            return { ok: true, data: currentSnap };
          }
          if (raw.type === "ui.clearError") {
            currentSnap = { ...baseSnap, lastError: null };
            return { ok: true, data: currentSnap };
          }
          return { ok: true, data: currentSnap };
        });

      render(<App />, container);
      await vi.advanceTimersByTimeAsync(0);
      await flush();

      const tailnetBtn = [...container.querySelectorAll<HTMLButtonElement>(".mode-btn")].find(
        (b) => b.textContent?.trim() === "Tailnet"
      )!;
      tailnetBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      await flush();
      expect(container.textContent).toContain("Mode switch blocked");

      const dismissBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss error"]')!;
      dismissBtn.click();
      await vi.advanceTimersByTimeAsync(0);
      await flush();
      expect(container.textContent).not.toContain("Mode switch blocked");

      // Switch to Clients & Keys tab and verify invite countdown clears after expiry
      const sharingTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (b) => b.textContent?.includes("Clients")
      )!;
      sharingTab.click();
      await vi.advanceTimersByTimeAsync(0);
      await flush();
      clearSpy.mockClear();

      await vi.advanceTimersByTimeAsync(2000);
      await flush();
      expect(clearSpy).toHaveBeenCalled();
      clearSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("App renders protocol incompatibility and soft version-skew banners", async () => {
    const incompatSnap = makeSnapshot({
      localProtocolIncompatibility: {
        source: "iwa",
        action: "update_extension",
        reason: "TsProxy IWA (v2.0.0) requires a newer TsProxy extension (protocol v3+).",
        iwaVersion: "2.0.0",
        extensionVersion: "0.4.5",
        iwaProtocolVersion: 3,
        extensionProtocolVersion: 2,
        minRequiredProtocolVersion: 3,
      },
    });
    installChromeMock(incompatSnap);
    render(<App />, container);
    await flushEffects();

    const incompatBanner = container.querySelector('[data-banner="protocol-incompatible"]');
    expect(incompatBanner).not.toBeNull();
    expect(incompatBanner?.textContent).toContain("TsProxy Extension Update Required");
    expect(incompatBanner?.textContent).toContain("protocol v3+");
    expect(container.querySelector('[data-banner="version-skew"]')).toBeNull();

    // Soft version skew (compatible protocols) renders non-blocking warning banner
    render(null, container);
    await flushEffects();
    const skewSnap = makeSnapshot({
      localProtocolIncompatibility: null,
      versionSkew: { extensionVersion: "0.4.5", iwaVersion: "0.4.4" },
    });
    installChromeMock(skewSnap);
    render(<App />, container);
    await flushEffects();

    expect(container.querySelector('[data-banner="protocol-incompatible"]')).toBeNull();
    const skewBanner = container.querySelector('[data-banner="version-skew"]');
    expect(skewBanner).not.toBeNull();
    expect(skewBanner?.textContent).toContain("Version Mismatch (Compatible)");
    expect(skewBanner?.textContent).toContain("Extension v0.4.5");
    expect(skewBanner?.textContent).toContain("IWA v0.4.4");
  });
});
