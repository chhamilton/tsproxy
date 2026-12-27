import { useEffect, useRef, useState } from "preact/hooks";
import { ProxyMode } from "@tsproxy/shared";
import { ExtensionStateSnapshot, LocalIwaLaunchState, ThemePreference } from "../shared-types.js";
import { InstallGuide } from "./components/InstallGuide.js";
import { SettingsTab } from "./components/SettingsTab.js";
import { SharingTab } from "./components/SharingTab.js";
import { StatusTab } from "./components/StatusTab.js";
import { sendCommand } from "./rpc.js";
import { applyThemePreference, openOrCopyChromeUrl } from "./utils.js";

type TabId = "status" | "sharing" | "settings";

const THEME_ORDER: ThemePreference[] = ["system", "light", "dark"];
const THEME_META: Record<ThemePreference, { glyph: string; label: string }> = {
  system: { glyph: "◐", label: "System" },
  light: { glyph: "☀", label: "Light" },
  dark: { glyph: "☾", label: "Dark" },
};

const MODES: { id: ProxyMode; label: string }[] = [
  { id: "default", label: "Default" },
  { id: "direct", label: "Direct" },
  { id: "tailnet", label: "Tailnet" },
  { id: "combined", label: "Combined" },
  { id: "exit_node", label: "Exit Node" },
];

export function App() {
  const [snapshot, setSnapshot] = useState<ExtensionStateSnapshot | null>(null);
  const [tab, setTab] = useState<TabId>("status");
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showConflicts, setShowConflicts] = useState(false);
  const [showInstallGuide, setShowInstallGuide] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const prevLaunchState = useRef<LocalIwaLaunchState>("idle");
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const loadSnapshot = () => {
    setErrorMsg(null);
    void sendCommand<ExtensionStateSnapshot>({ type: "popup.getState" })
      .then((s) => {
        if (mountedRef.current) {
          setSnapshot(s);
        }
      })
      .catch((err) => {
        if (mountedRef.current) {
          setErrorMsg((err as Error).message || "Failed to load extension state");
        }
      });
  };

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    const port = chrome.runtime.connect({ name: "popup" });
    port.onMessage.addListener((raw: unknown) => {
      if (cancelled) return;
      const msg = raw as { type?: string; state?: ExtensionStateSnapshot };
      if (msg?.type === "STATE_SNAPSHOT" && msg.state) {
        setSnapshot(msg.state);
      }
    });
    loadSnapshot();

    return () => {
      cancelled = true;
      mountedRef.current = false;
      if (noticeTimerRef.current !== null) {
        clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
      try {
        port.disconnect();
      } catch {
        // Ignore
      }
    };
  }, []);

  const autoRestartStatus = snapshot?.localAutoRestart?.status;
  useEffect(() => {
    if (autoRestartStatus !== "scheduled") {
      return;
    }
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [autoRestartStatus]);

  const localConnected = Boolean(snapshot?.engines.find((e) => e.role === "admin")?.connected);
  useEffect(() => {
    const curState = snapshot?.localIwaLaunchState ?? "idle";
    if (curState === "not_installed" && prevLaunchState.current !== "not_installed") {
      setShowInstallGuide(true);
    }
    prevLaunchState.current = curState;
    if (localConnected) {
      setShowInstallGuide(false);
    }
  }, [snapshot?.localIwaLaunchState, localConnected]);

  useEffect(() => {
    if (!snapshot?.theme) return;
    applyThemePreference(snapshot.theme);
  }, [snapshot?.theme]);

  const flashNotice = (msg: string) => {
    setNotice(msg);
    setErrorMsg(null);
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null;
      if (mountedRef.current) {
        setNotice((cur) => (cur === msg ? null : cur));
      }
    }, 3000);
  };

  if (!snapshot) {
    return (
      <div class="app" style={{ padding: "16px" }}>
        {errorMsg ? (
          <div class="banner banner-danger banner-card" role="alert">
            <div class="banner-title">
              <span>Failed to Load TsProxy</span>
            </div>
            <div>{errorMsg}</div>
            <div class="banner-actions">
              <button type="button" class="btn btn-sm btn-primary" onClick={loadSnapshot}>
                Retry
              </button>
            </div>
          </div>
        ) : (
          <div class="muted">Loading TsProxy…</div>
        )}
      </div>
    );
  }

  const activeEngine =
    snapshot.engines.find((e) => e.id === snapshot.activeEngineId) ?? snapshot.engines[0];
  const localAdminEngine = snapshot.engines.find((e) => e.role === "admin");
  const isActiveLocalPaused = Boolean(
    localAdminEngine?.connected &&
      localAdminEngine.status?.backendState === "Stopped" &&
      (snapshot.proxyMode === "combined" || activeEngine?.id === localAdminEngine.id)
  );
  const exitNodeReady = Boolean(activeEngine?.status?.activeExitNode);
  const anyRunning = snapshot.engines.some(
    (e) => e.connected && e.status?.backendState === "Running" && e.status?.socksPort
  );

  const handleModeClick = async (mode: ProxyMode) => {
    setErrorMsg(null);
    try {
      const next = await sendCommand<ExtensionStateSnapshot>({ type: "proxy.setMode", mode });
      setSnapshot(next);
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  const handleEngineChange = async (engineId: string) => {
    setErrorMsg(null);
    try {
      const next = await sendCommand<ExtensionStateSnapshot>({
        type: "engine.selectActive",
        engineId,
      });
      setSnapshot(next);
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  const handleRecover = async (action: "relaunch" | "start" | "default" | "direct") => {
    setErrorMsg(null);
    try {
      await sendCommand({ type: "failClosed.recover", action });
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  const handleDismissError = () => {
    setErrorMsg(null);
    if (snapshot.lastError) {
      void sendCommand<ExtensionStateSnapshot>({ type: "ui.clearError" })
        .then((next) => {
          if (mountedRef.current) {
            setSnapshot(next);
          }
        })
        .catch(() => {});
    }
  };

  const handleCloseInstallGuide = () => {
    setShowInstallGuide(false);
    if (snapshot.localIwaLaunchState === "not_installed") {
      void sendCommand({ type: "engine.clearLaunchState" }).catch(() => {});
    }
  };

  const handleHeaderLocalAction = async (cmd: { type: "engine.minimizeLocal" } | { type: "engine.launchLocal" }) => {
    try {
      const res = await sendCommand<{ ok?: boolean; error?: string } | undefined>(cmd);
      if (res && res.ok === false && res.error) {
        setErrorMsg(res.error);
      }
    } catch (err) {
      setErrorMsg((err as Error).message || String(err));
    }
  };

  const selectTab = (nextTab: TabId) => {
    handleCloseInstallGuide();
    setTab(nextTab);
  };

  const openChromeUrl = (url: string, label: string) =>
    openOrCopyChromeUrl(url, `${label} (${url})`, flashNotice, setErrorMsg);

  const handleRecheckPreflight = async () => {
    setErrorMsg(null);
    try {
      const next = await sendCommand<ExtensionStateSnapshot>({ type: "preflight.recheck" });
      setSnapshot(next);
      flashNotice("Rechecked proxy permissions and environment.");
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  const handleCycleTheme = async () => {
    const curIdx = THEME_ORDER.indexOf(snapshot.theme);
    const nextTheme = THEME_ORDER[(curIdx + 1) % THEME_ORDER.length]!;
    applyThemePreference(nextTheme);
    try {
      const next = await sendCommand<ExtensionStateSnapshot>({ type: "ui.setTheme", theme: nextTheme });
      setSnapshot(next);
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  const displayedError = errorMsg ?? snapshot.lastError;
  const preflight = snapshot.preflight;
  const themeMeta = THEME_META[snapshot.theme] ?? THEME_META.system;

  return (
    <div class="app">
      {snapshot.failClosedAlert?.active && (
        <div class="banner banner-danger" role="alert">
          <div class="banner-title">
            <span>FAIL-CLOSED: Targeted Traffic Blocked</span>
          </div>
          <div>{snapshot.failClosedAlert.reason}</div>
          {snapshot.localAutoRestart && (
            <div class="muted">
              {snapshot.localAutoRestart.status === "scheduled"
                ? (() => {
                    const rem = Math.max(
                      0,
                      Math.ceil(((snapshot.localAutoRestart.retryAt ?? nowMs) - nowMs) / 1000)
                    );
                    return rem > 0
                      ? `Retrying automatically in ${rem}s (attempt ${snapshot.localAutoRestart.attempt} of ${snapshot.localAutoRestart.maxAttempts})…`
                      : `Relaunching engine automatically (attempt ${snapshot.localAutoRestart.attempt} of ${snapshot.localAutoRestart.maxAttempts})…`;
                  })()
                : snapshot.localAutoRestart.status === "relaunching"
                  ? `Relaunching engine automatically (attempt ${snapshot.localAutoRestart.attempt} of ${snapshot.localAutoRestart.maxAttempts})…`
                  : `Automatic recovery paused after ${snapshot.localAutoRestart.maxAttempts} crashes. Click Relaunch Engine to restart manually.`}
            </div>
          )}
          <div class="banner-actions">
            {isActiveLocalPaused ? (
              <button
                type="button"
                class="btn btn-sm btn-primary"
                onClick={() => void handleRecover("start")}
              >
                Start Engine
              </button>
            ) : (
              snapshot.localIwaKnownInstalled && (
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  onClick={() => void handleRecover("relaunch")}
                >
                  Relaunch Engine
                </button>
              )
            )}
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => void handleRecover("default")}
            >
              Switch to Default
            </button>
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => void handleRecover("direct")}
            >
              Switch to Direct
            </button>
          </div>
        </div>
      )}

      {snapshot.localProtocolIncompatibility && (
        <div class="banner banner-danger" role="alert" data-banner="protocol-incompatible">
          <div class="banner-title">
            {snapshot.localProtocolIncompatibility.action === "update_iwa"
              ? "TsProxy IWA Update Required"
              : "TsProxy Extension Update Required"}
          </div>
          <div>{snapshot.localProtocolIncompatibility.reason}</div>
          <div class="muted mono" style={{ fontSize: "10.5px" }}>
            Ext v{snapshot.localProtocolIncompatibility.extensionVersion ?? "?"} (proto v
            {snapshot.localProtocolIncompatibility.extensionProtocolVersion}) · IWA v
            {snapshot.localProtocolIncompatibility.iwaVersion ?? "?"} (proto v
            {snapshot.localProtocolIncompatibility.iwaProtocolVersion})
          </div>
          <div class="banner-actions">
            {snapshot.localProtocolIncompatibility.action === "update_extension" ? (
              <button
                type="button"
                class="btn btn-sm btn-primary"
                onClick={() => void openChromeUrl("chrome://extensions", "chrome://extensions")}
              >
                Open Extensions
              </button>
            ) : (
              <button
                type="button"
                class="btn btn-sm btn-primary"
                onClick={() =>
                  void openChromeUrl("chrome://web-app-internals", "chrome://web-app-internals")
                }
              >
                Open IWA Internals
              </button>
            )}
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => void sendCommand({ type: "engine.focusLocal" }).catch(() => {})}
            >
              Open IWA Window
            </button>
          </div>
        </div>
      )}

      {!snapshot.localProtocolIncompatibility && snapshot.versionSkew && (
        <div class="banner banner-warn" data-banner="version-skew">
          <div class="banner-title">Version Mismatch (Compatible)</div>
          <div>
            Extension v{snapshot.versionSkew.extensionVersion} and IWA v
            {snapshot.versionSkew.iwaVersion} are running different versions. Restart the IWA window
            or update both components when convenient.
          </div>
        </div>
      )}

      {!preflight.canControlProxy && preflight.proxyStatus === "error" && (
        <div class="banner banner-danger" role="alert">
          <div class="banner-title">
            {preflight.proxyLevelOfControl === "not_controllable"
              ? "Proxy Locked by Enterprise Policy"
              : "Proxy Permission Unavailable"}
          </div>
          <div>{preflight.proxyMessage}</div>
          <div class="banner-actions">
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => void openChromeUrl("chrome://policy", "chrome://policy")}
            >
              Open Policy
            </button>
            <button type="button" class="btn btn-sm" onClick={() => void handleRecheckPreflight()}>
              Re-check
            </button>
          </div>
        </div>
      )}

      {preflight.proxyLevelOfControl === "controlled_by_other_extensions" && (
        <div class="banner banner-warn">
          <div class="banner-title">Proxy Overridden by Another Extension</div>
          <div>{preflight.proxyMessage}</div>
          <div class="banner-actions">
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => void openChromeUrl("chrome://extensions", "chrome://extensions")}
            >
              Open Extensions
            </button>
            <button type="button" class="btn btn-sm" onClick={() => void handleRecheckPreflight()}>
              Re-check
            </button>
          </div>
        </div>
      )}

      {preflight.canControlProxy && preflight.proxyStatus === "warn" && (
        <div class="banner banner-warn">
          <div class="banner-title">Environment Warning</div>
          <div>{preflight.proxyMessage}</div>
          <div class="banner-actions">
            <button type="button" class="btn btn-sm" onClick={() => void handleRecheckPreflight()}>
              Re-check
            </button>
          </div>
        </div>
      )}

      {displayedError && (
        <div class="banner banner-danger" role="alert">
          <div class="banner-title">
            <span>Error</span>
            <button
              type="button"
              class="btn btn-sm"
              aria-label="Dismiss error"
              onClick={handleDismissError}
            >
              ×
            </button>
          </div>
          <div>{displayedError}</div>
        </div>
      )}

      {notice && (
        <div class="banner banner-notice" role="status">
          <div>{notice}</div>
        </div>
      )}

      <header class="header">
        <div class="header-top">
          <select
            class="engine-select"
            aria-label="Active engine"
            value={activeEngine?.id ?? ""}
            onChange={(e) => void handleEngineChange((e.currentTarget as HTMLSelectElement).value)}
          >
            {snapshot.engines.map((eng) => {
              const dot = eng.authError ? "✕" : eng.connected ? "●" : "○";
              const roleTag = eng.role === "admin" ? "Admin" : "Shared";
              return (
                <option key={eng.id} value={eng.id}>
                  {dot} {eng.label} ({roleTag})
                </option>
              );
            })}
          </select>

          <button
            type="button"
            class="btn icon-btn"
            aria-label={`Theme: ${themeMeta.label}`}
            title={`Theme: ${themeMeta.label} (click to cycle)`}
            onClick={() => void handleCycleTheme()}
          >
            {themeMeta.glyph}
          </button>

          {localAdminEngine?.connected ? (
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => void handleHeaderLocalAction({ type: "engine.minimizeLocal" })}
              title="Minimize IWA window"
            >
              Minimize IWA
            </button>
          ) : snapshot.localIwaLaunchState === "launching" ? (
            <button type="button" class="btn btn-sm btn-primary" disabled>
              Launching…
            </button>
          ) : snapshot.localIwaKnownInstalled ? (
            <button
              type="button"
              class="btn btn-sm btn-primary"
              onClick={() => void handleHeaderLocalAction({ type: "engine.launchLocal" })}
            >
              Launch IWA
            </button>
          ) : (
            <button
              type="button"
              class="btn btn-sm btn-primary"
              onClick={() => setShowInstallGuide(true)}
            >
              Install IWA
            </button>
          )}
        </div>

        <div class="mode-bar" role="group" aria-label="Proxy mode">
          {MODES.map((m) => {
            const isProxyBlocked = m.id !== "default" && !preflight.canControlProxy;
            const isExitBlocked = m.id === "exit_node" && !exitNodeReady;
            const isCombinedBlocked = m.id === "combined" && !anyRunning;
            const disabled = isProxyBlocked || isExitBlocked || isCombinedBlocked;
            const title = isProxyBlocked
              ? preflight.proxyMessage
              : isExitBlocked
                ? "Select an Exit Node on the active engine first"
                : isCombinedBlocked
                  ? "Requires at least one running engine"
                  : m.label;

            return (
              <button
                key={m.id}
                type="button"
                class={
                  snapshot.proxyMode === m.id
                    ? `mode-btn mode-${m.id} active`
                    : `mode-btn mode-${m.id}`
                }
                aria-pressed={snapshot.proxyMode === m.id}
                disabled={disabled}
                title={title}
                onClick={() => void handleModeClick(m.id)}
              >
                {m.label}
              </button>
            );
          })}
        </div>

        {snapshot.proxyMode === "combined" && snapshot.combinedConflicts.length > 0 && (
          <div class="conflict-box">
            <div class="row">
              <span>
                <strong>{snapshot.combinedConflicts.length} route conflict(s)</strong> excluded from
                Combined routing
              </span>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => setShowConflicts((v) => !v)}
              >
                {showConflicts ? "Hide" : "Details"}
              </button>
            </div>
            {showConflicts && (
              <div style={{ marginTop: "6px", display: "flex", flexDirection: "column", gap: "4px" }}>
                {snapshot.combinedConflicts.map((c, idx) => (
                  <div key={`${c.kind}-${c.value}-${idx}`} class="mono">
                    [{c.kind}] {c.value} ({c.engines.map((e) => e.label).join(" vs ")})
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </header>

      <nav class="tabs" role="tablist" aria-label="TsProxy sections">
        <button
          type="button"
          role="tab"
          aria-selected={!showInstallGuide && tab === "status"}
          class={!showInstallGuide && tab === "status" ? "tab-btn active" : "tab-btn"}
          onClick={() => selectTab("status")}
        >
          Status
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!showInstallGuide && tab === "sharing"}
          class={!showInstallGuide && tab === "sharing" ? "tab-btn active" : "tab-btn"}
          onClick={() => selectTab("sharing")}
        >
          Clients &amp; Keys
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!showInstallGuide && tab === "settings"}
          class={!showInstallGuide && tab === "settings" ? "tab-btn active" : "tab-btn"}
          onClick={() => selectTab("settings")}
        >
          Settings
        </button>
      </nav>

      <main class="content">
        {showInstallGuide ? (
          <InstallGuide
            snapshot={snapshot}
            onClose={handleCloseInstallGuide}
            onNotice={flashNotice}
            onError={setErrorMsg}
          />
        ) : (
          <>
            {tab === "status" && (
              <StatusTab
                key={activeEngine?.id ?? "none"}
                engine={activeEngine}
                localIwaKnownInstalled={snapshot.localIwaKnownInstalled}
                localIwaLaunchState={snapshot.localIwaLaunchState}
                onOpenInstallGuide={() => setShowInstallGuide(true)}
                onNotice={flashNotice}
                onError={setErrorMsg}
              />
            )}
            {tab === "sharing" && (
              <SharingTab
                snapshot={snapshot}
                localAdminEngine={localAdminEngine}
                onNotice={flashNotice}
                onError={setErrorMsg}
              />
            )}
            {tab === "settings" && (
              <SettingsTab
                snapshot={snapshot}
                localAdminEngine={localAdminEngine}
                onOpenInstallGuide={() => setShowInstallGuide(true)}
                onNotice={flashNotice}
                onError={setErrorMsg}
              />
            )}
          </>
        )}
      </main>
    </div>
  );
}
