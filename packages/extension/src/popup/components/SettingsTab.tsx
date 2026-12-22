import { useEffect, useRef, useState } from "preact/hooks";
import {
  DEFAULT_CONTROL_URL,
  FailSafeMode,
  SSH_RELAY_DEFAULT_ALLOWED_ORIGINS,
  SSH_RELAY_PORT_MAX,
  SSH_RELAY_PORT_MIN,
  SshRelayConfig,
  SshRelayDiagnostics,
  buildNasshRelayOptions,
  normalizeControlUrlPref,
} from "@tsproxy/shared";
import {
  ExtensionStateSnapshot,
  ManagedEngineView,
  ThemePreference,
} from "../../shared-types.js";
import { sendCommand } from "../rpc.js";
import { openOrCopyChromeUrl, writeClipboardText } from "../utils.js";

interface SettingsTabProps {
  snapshot: ExtensionStateSnapshot;
  localAdminEngine: ManagedEngineView | undefined;
  onOpenInstallGuide: () => void;
  onNotice: (msg: string) => void;
  onError: (err: string) => void;
}

export function SettingsTab({
  snapshot,
  localAdminEngine,
  onOpenInstallGuide,
  onNotice,
  onError,
}: SettingsTabProps) {
  const st = localAdminEngine?.status;

  const [label, setLabel] = useState(st?.label ?? "Personal Tailnet");
  const [controlUrl, setControlUrl] = useState(normalizeControlUrlPref(st?.prefs.controlUrl));
  const [hostname, setHostname] = useState(st?.prefs.hostname ?? "chromeos-iwa");
  const [acceptDns, setAcceptDns] = useState(st?.prefs.acceptDns ?? true);
  const [acceptRoutes, setAcceptRoutes] = useState(st?.prefs.acceptRoutes ?? true);
  const [allowLan, setAllowLan] = useState(st?.prefs.allowLan ?? true);
  const [directUdp, setDirectUdp] = useState(st?.prefs.directUdp ?? true);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [sshRelayEnabled, setSshRelayEnabled] = useState(st?.sshRelayConfig?.enabled ?? false);
  const [sshRelayPort, setSshRelayPort] = useState(
    st?.sshRelayConfig?.port ? String(st.sshRelayConfig.port) : ""
  );
  const [showPortEditor, setShowPortEditor] = useState(false);
  const [sshRelayBusy, setSshRelayBusy] = useState(false);
  const logoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (logoutTimerRef.current !== null) {
        clearTimeout(logoutTimerRef.current);
        logoutTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!st) return;
    setLabel(st.label);
    setControlUrl(normalizeControlUrlPref(st.prefs.controlUrl));
    setHostname(st.prefs.hostname);
    setAcceptDns(st.prefs.acceptDns);
    setAcceptRoutes(st.prefs.acceptRoutes);
    setAllowLan(st.prefs.allowLan);
    setDirectUdp(st.prefs.directUdp ?? true);
  }, [
    st?.instanceId,
    st?.prefs.controlUrl,
    st?.prefs.hostname,
    st?.prefs.acceptDns,
    st?.prefs.acceptRoutes,
    st?.prefs.allowLan,
    st?.prefs.directUdp,
    st?.label,
  ]);

  useEffect(() => {
    if (!st?.sshRelayConfig) return;
    setSshRelayEnabled(st.sshRelayConfig.enabled);
    if (!showPortEditor) {
      setSshRelayPort(String(st.sshRelayConfig.port));
    }
  }, [st?.instanceId, st?.sshRelayConfig?.enabled, st?.sshRelayConfig?.port, showPortEditor]);

  const handleFailSafeChange = async (mode: FailSafeMode) => {
    try {
      await sendCommand({ type: "proxy.setFailSafeMode", mode });
      onNotice(`Fail-safe set to ${mode === "fail_closed" ? "Fail-Closed" : "Fail-Open"}.`);
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const handleSaveNodePrefs = async (ev: Event) => {
    ev.preventDefault();
    try {
      await sendCommand({
        type: "engine.adminRpc",
        req: { method: "engine.setLabel", params: { label } },
      });
      await sendCommand({
        type: "engine.adminRpc",
        req: {
          method: "engine.setPrefs",
          params: {
            controlUrl: normalizeControlUrlPref(controlUrl),
            hostname: hostname.trim() || "chromeos-iwa",
            acceptDns,
            acceptRoutes,
            allowLan,
            directUdp,
          },
        },
      });
      onNotice("Saved node preferences.");
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const copyStr = (val: string, desc: string) => {
    void writeClipboardText(val)
      .then(() => onNotice(`Copied ${desc}`))
      .catch((err) => onError((err as Error).message));
  };

  const openChromeUrl = (url: string, desc: string) =>
    openOrCopyChromeUrl(url, desc, onNotice, onError);

  const handleThemeChange = async (theme: ThemePreference) => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("tsproxy-theme", theme);
    } catch {
      // Ignore
    }
    try {
      await sendCommand({ type: "ui.setTheme", theme });
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const handleRecheck = async () => {
    try {
      await sendCommand({ type: "preflight.recheck" });
      onNotice("Rechecked proxy permissions and environment.");
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const { preflight } = snapshot;
  const proxyDot =
    preflight.proxyStatus === "ok"
      ? "dot dot-ok"
      : preflight.proxyStatus === "warn"
        ? "dot dot-warn"
        : "dot dot-err";
  const iwaDot =
    preflight.iwaPlatformStatus === "supported"
      ? "dot dot-ok"
      : preflight.iwaPlatformStatus === "flags_required"
        ? "dot dot-warn"
        : "dot dot-err";
  const iwaStatusLabel =
    preflight.iwaPlatformStatus === "supported"
      ? "ChromeOS"
      : preflight.iwaPlatformStatus === "flags_required"
        ? "Flags required"
        : "Unsupported";

  const handleLogout = async () => {
    if (!confirmLogout) {
      setConfirmLogout(true);
      if (logoutTimerRef.current !== null) {
        clearTimeout(logoutTimerRef.current);
      }
      logoutTimerRef.current = setTimeout(() => {
        logoutTimerRef.current = null;
        setConfirmLogout(false);
      }, 4000);
      return;
    }
    if (logoutTimerRef.current !== null) {
      clearTimeout(logoutTimerRef.current);
      logoutTimerRef.current = null;
    }
    setConfirmLogout(false);
    try {
      await sendCommand({ type: "engine.adminRpc", req: { method: "engine.logout" } });
      onNotice("Logged out of tailnet node.");
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const handleToggleSshRelay = async (enabled: boolean) => {
    setSshRelayBusy(true);
    try {
      const res = await sendCommand<{ config: SshRelayConfig; diag?: SshRelayDiagnostics }>({
        type: "engine.adminRpc",
        req: {
          method: "sshRelay.setConfig",
          params: { enabled },
        },
      });
      if (enabled) {
        const boundPort = res?.diag?.port ?? res?.config?.port;
        onNotice(
          boundPort !== undefined
            ? `SSH relay enabled on 127.0.0.1:${boundPort}.`
            : "SSH relay enabled."
        );
      } else {
        onNotice("SSH relay disabled.");
      }
    } catch (err) {
      setSshRelayEnabled(!enabled);
      onError((err as Error).message);
    } finally {
      setSshRelayBusy(false);
    }
  };

  const handleSaveSshRelayPort = async (portStr: string) => {
    const parsedPort = Number(portStr.trim());
    if (
      !Number.isInteger(parsedPort) ||
      parsedPort < SSH_RELAY_PORT_MIN ||
      parsedPort > SSH_RELAY_PORT_MAX
    ) {
      onError(
        `SSH relay port must be an integer between ${SSH_RELAY_PORT_MIN} and ${SSH_RELAY_PORT_MAX}.`
      );
      return;
    }
    setSshRelayBusy(true);
    try {
      const res = await sendCommand<{ config: SshRelayConfig; diag?: SshRelayDiagnostics }>({
        type: "engine.adminRpc",
        req: {
          method: "sshRelay.setConfig",
          params: { port: parsedPort },
        },
      });
      setShowPortEditor(false);
      onNotice(
        res?.diag?.listening
          ? `SSH relay now listening on 127.0.0.1:${parsedPort}.`
          : `SSH relay port saved (127.0.0.1:${parsedPort}).`
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSshRelayBusy(false);
    }
  };

  const sshDiag = st?.sshRelayDiag;
  const relayEnabled = sshDiag?.enabled ?? st?.sshRelayConfig?.enabled ?? false;
  const activeRelayPort = sshDiag?.port ?? st?.sshRelayConfig?.port ?? null;
  const relayOptionsStr = activeRelayPort !== null ? buildNasshRelayOptions(activeRelayPort) : "";
  const relayStatusLabel = sshDiag?.listening
    ? `Listening :${sshDiag.port}`
    : !relayEnabled
      ? "Disabled"
      : sshDiag?.lastError
        ? "Bind Error"
        : "Starting…";
  const relayDotClass = sshDiag?.listening
    ? "dot dot-ok"
    : !relayEnabled
      ? "dot dot-off"
      : sshDiag?.lastError
        ? "dot dot-err"
        : "dot dot-warn";
  const togglePortEditor = () => {
    if (!showPortEditor) {
      setSshRelayPort(activeRelayPort !== null ? String(activeRelayPort) : "");
      setShowPortEditor(true);
    } else {
      setShowPortEditor(false);
    }
  };
  const relayRoutingSummary = snapshot.failClosedAlert?.active
    ? "Fail-closed active — tunneled SSH targets blocked until recovered."
    : snapshot.proxyMode === "default" || snapshot.proxyMode === "direct"
      ? "Direct passthrough (all SSH/SFTP hosts connect directly)."
      : snapshot.proxyMode === "exit_node"
        ? `Exit Node mode (${st?.prefs.allowLan ? "LAN Direct, tailnet & public via Exit Node" : "LAN blocked locally, all traffic via WireGuard/Exit Node"}).`
        : snapshot.proxyMode === "combined"
          ? "Local engine's tailnet/Split DNS/subnets via WireGuard; other hosts Direct passthrough (shared remote engines apply to browser proxy only)."
          : "Tailnet/Split DNS/subnets via WireGuard; other hosts Direct passthrough.";

  return (
    <>
      <div class="card">
        <div class="card-title">Appearance</div>
        <div class="segmented" role="group" aria-label="Theme">
          {(["system", "light", "dark"] as ThemePreference[]).map((mode) => (
            <button
              key={mode}
              type="button"
              class={snapshot.theme === mode ? "segmented-btn active" : "segmented-btn"}
              aria-pressed={snapshot.theme === mode}
              onClick={() => void handleThemeChange(mode)}
            >
              {mode === "system" ? "System" : mode === "light" ? "Light" : "Dark"}
            </button>
          ))}
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Permissions &amp; Environment</span>
          <button type="button" class="btn btn-sm" onClick={() => void handleRecheck()}>
            Re-check
          </button>
        </div>
        <div class="preflight-list">
          <div class="preflight-row">
            <div>
              <div class="preflight-label">
                <span class={proxyDot} />
                <span>Proxy Control</span>
              </div>
              <div class="preflight-detail">{preflight.proxyMessage}</div>
            </div>
          </div>
          <div class="preflight-row">
            <div class="preflight-label">
              <span class={preflight.hasLoopbackHostPermission ? "dot dot-ok" : "dot dot-warn"} />
              <span>Loopback (127.0.0.1)</span>
            </div>
            <span class="muted mono">
              {preflight.hasLoopbackHostPermission ? "Granted" : "Missing"}
            </span>
          </div>
          {preflight.incognitoAccessAllowed && (
            <div class="preflight-row">
              <div class="preflight-label">
                <span class={preflight.incognitoProxyBlocked ? "dot dot-warn" : "dot dot-ok"} />
                <span>Incognito Proxy</span>
              </div>
              <span class="muted mono">
                {preflight.incognitoProxyBlocked ? "Blocked or overridden" : "Controllable"}
              </span>
            </div>
          )}
          <div class="preflight-row">
            <div>
              <div class="preflight-label">
                <span class={iwaDot} />
                <span>IWA Eligibility</span>
              </div>
              <div class="preflight-detail">
                {preflight.platformOs} · Chrome {preflight.chromeMajorVersion ?? "?"} · {iwaStatusLabel}.{" "}
                Extensions cannot query enterprise IWA policy — verify in{" "}
                <span
                  class="mono"
                >
                  <button
                    type="button"
                    class="mono copyable inline-link-btn"
                    onClick={() => void openChromeUrl("chrome://policy", "chrome://policy")}
                  >
                    chrome://policy
                  </button>
                </span>
                .
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-title">Disconnect Fail-Safe Policy</div>
        <label class="check-row">
          <input
            type="radio"
            name="failsafe"
            checked={snapshot.failSafeMode === "fail_closed"}
            onChange={() => void handleFailSafeChange("fail_closed")}
          />
          <span>
            <strong>Fail-Closed (Recommended)</strong> — Block targeted traffic and alert if tunnel
            drops unexpectedly
          </span>
        </label>
        <label class="check-row">
          <input
            type="radio"
            name="failsafe"
            checked={snapshot.failSafeMode === "fail_open"}
            onChange={() => void handleFailSafeChange("fail_open")}
          />
          <span>
            <strong>Fail-Open</strong> — Revert automatically to Default proxy if tunnel drops
          </span>
        </label>
      </div>

      {localAdminEngine?.connected && st ? (
        <form class="card" onSubmit={(e) => void handleSaveNodePrefs(e)}>
          <div class="card-title">Local Engine &amp; Tailnet Preferences</div>
          <div class="field">
            <label class="field-label" htmlFor="settings-engine-label">
              Engine Display Label
            </label>
            <input
              id="settings-engine-label"
              class="input"
              type="text"
              value={label}
              onInput={(e) => setLabel((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
          <div class="field">
            <label class="field-label" htmlFor="settings-control-url">
              Control Server URL (Headscale override)
            </label>
            <input
              id="settings-control-url"
              class="input mono"
              type="url"
              placeholder={DEFAULT_CONTROL_URL}
              value={controlUrl}
              onInput={(e) => setControlUrl((e.currentTarget as HTMLInputElement).value)}
            />
            <span class="muted" style={{ fontSize: "11px" }}>
              {controlUrl.trim()
                ? "Custom Headscale server active. Clear and save to revert to Tailscale."
                : "Using Tailscale default (leave blank for Tailscale, or enter a Headscale URL)."}
            </span>
          </div>
          <div class="field">
            <label class="field-label" htmlFor="settings-hostname">
              Device Hostname
            </label>
            <input
              id="settings-hostname"
              class="input mono"
              type="text"
              value={hostname}
              onInput={(e) => setHostname((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
          <label class="check-row">
            <input
              type="checkbox"
              checked={acceptDns}
              onChange={(e) => setAcceptDns((e.currentTarget as HTMLInputElement).checked)}
            />
            <span>Use MagicDNS</span>
          </label>
          <label class="check-row">
            <input
              type="checkbox"
              checked={acceptRoutes}
              onChange={(e) => setAcceptRoutes((e.currentTarget as HTMLInputElement).checked)}
            />
            <span>Accept Subnet Routes</span>
          </label>
          <label class="check-row">
            <input
              type="checkbox"
              checked={allowLan}
              onChange={(e) => setAllowLan((e.currentTarget as HTMLInputElement).checked)}
            />
            <span>Allow LAN Access in Exit Node mode</span>
          </label>
          <label class="check-row">
            <input
              type="checkbox"
              checked={directUdp}
              onChange={(e) => setDirectUdp((e.currentTarget as HTMLInputElement).checked)}
            />
            <span>Enable Direct UDP (P2P) — uncheck to force DERP-only mode</span>
          </label>
          <div class="row" style={{ justifyContent: st.backendState !== "NeedsLogin" ? "space-between" : "flex-end" }}>
            {st.backendState !== "NeedsLogin" && (
              <button
                type="button"
                class="btn btn-danger"
                onClick={() => void handleLogout()}
              >
                {confirmLogout ? "Confirm Log Out" : "Log Out"}
              </button>
            )}
            <button type="submit" class="btn btn-primary">
              Save Preferences
            </button>
          </div>
        </form>
      ) : (
        <div class="card">
          <div class="card-title">Local Engine Preferences</div>
          <div class="muted">
            Launch the same-profile IWA to configure Control Server URL (Tailscale/Headscale),
            hostname, and node options.
          </div>
        </div>
      )}

      {localAdminEngine?.connected && st && (
        <div class="card">
          <div class="card-title">
            <span>SSH / SFTP Relay (Corp Relay v4)</span>
            <span class="pill">
              <span class={relayDotClass} />
              {relayStatusLabel}
            </span>
          </div>
          <label class="check-row">
            <input
              type="checkbox"
              checked={sshRelayEnabled}
              disabled={sshRelayBusy}
              onChange={(e) => {
                const next = (e.currentTarget as HTMLInputElement).checked;
                setSshRelayEnabled(next);
                void handleToggleSshRelay(next);
              }}
            />
            <span>Enable localhost Corp Relay v4 (ChromeOS Terminal &amp; Secure Shell)</span>
          </label>
          <div class="muted" style={{ fontSize: "11px" }}>
            Routing ({snapshot.proxyMode}): {relayRoutingSummary}
          </div>
          {sshDiag?.listening ? (
            <>
              <div class="field">
                <span class="field-label">SSH Relay Server Options</span>
                <div
                  class="mono"
                  style={{
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                    borderRadius: "6px",
                    padding: "6px 8px",
                    fontSize: "11px",
                    wordBreak: "break-all",
                  }}
                >
                  {relayOptionsStr}
                </div>
                <div class="row" style={{ justifyContent: "space-between" }}>
                  <button
                    type="button"
                    class="btn btn-sm"
                    disabled={sshRelayBusy}
                    onClick={togglePortEditor}
                  >
                    {showPortEditor ? "Hide port" : "Change port"}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm btn-primary"
                    onClick={() => copyStr(relayOptionsStr, "SSH relay options")}
                  >
                    Copy Relay Options
                  </button>
                </div>
              </div>
              <div class="muted mono" style={{ fontSize: "10.5px", wordBreak: "break-all" }}>
                Allowed origins: {SSH_RELAY_DEFAULT_ALLOWED_ORIGINS.join(", ")}
              </div>
            </>
          ) : (
            <div class="row">
              <span class="muted mono" style={{ fontSize: "11px" }}>
                Port: {activeRelayPort !== null ? `127.0.0.1:${activeRelayPort}` : "auto"}
              </span>
              <button
                type="button"
                class="btn btn-sm"
                disabled={sshRelayBusy}
                onClick={togglePortEditor}
              >
                {showPortEditor ? "Hide port" : "Change port"}
              </button>
            </div>
          )}
          {showPortEditor && (
            <form
              class="field"
              style={{
                borderTop: "1px solid var(--border)",
                paddingTop: "8px",
              }}
              onSubmit={(e) => {
                e.preventDefault();
                void handleSaveSshRelayPort(sshRelayPort);
              }}
            >
              <span class="muted" style={{ fontSize: "11px" }}>
                Auto-assigned and persisted per profile. Override only to match existing
                Terminal/SSH configs.
              </span>
              <div class="row">
                <input
                  class="input mono"
                  type="number"
                  aria-label="SSH Relay Port"
                  min={SSH_RELAY_PORT_MIN}
                  max={SSH_RELAY_PORT_MAX}
                  value={sshRelayPort}
                  onInput={(e) => setSshRelayPort((e.currentTarget as HTMLInputElement).value)}
                />
                <button type="submit" class="btn btn-sm btn-primary" disabled={sshRelayBusy}>
                  Save
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={sshRelayBusy}
                  onClick={() => {
                    setSshRelayPort(activeRelayPort !== null ? String(activeRelayPort) : "");
                    setShowPortEditor(false);
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
          {sshDiag && (
            <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
              <div class="muted mono" style={{ fontSize: "11px" }}>
                Sessions: {sshDiag.activeSessions} active · {sshDiag.totalSessions} total
              </div>
              {sshDiag.lastRoute && (
                <div class="muted mono" style={{ fontSize: "10.5px", wordBreak: "break-word" }}>
                  Last route: {sshDiag.lastRoute}
                </div>
              )}
              {sshDiag.lastReject && (
                <div class="muted mono text-warn" style={{ fontSize: "10.5px", wordBreak: "break-word" }}>
                  Last reject: {sshDiag.lastReject}
                </div>
              )}
              {sshDiag.lastError && (
                <div class="muted mono text-danger" style={{ fontSize: "10.5px", wordBreak: "break-word" }}>
                  Last relay error: {sshDiag.lastError}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div class="card">
        <div class="card-title">Local IWA Setup &amp; Identity</div>
        <div class="row muted mono">
          <span>Ext v{__TSPROXY_CONFIG__.appVersion}</span>
          {st && (
            <span
              class={
                st.appVersion && st.appVersion !== __TSPROXY_CONFIG__.appVersion
                  ? "text-warn"
                  : undefined
              }
            >
              IWA v{st.appVersion ?? "unknown"}
              {st.appVersion && st.appVersion !== __TSPROXY_CONFIG__.appVersion
                ? " (mismatch)"
                : ""}
            </span>
          )}
        </div>
        {st?.tailscaleVersion && (
          <div class="muted mono">Tailscale {st.tailscaleVersion}</div>
        )}
        <div class="muted">
          Chrome extensions cannot silently install IWAs. For first-time setup in this profile, open{" "}
          <button
            type="button"
            class="mono copyable inline-link-btn"
            onClick={() => void openChromeUrl("chrome://iwa-dev", "chrome://iwa-dev")}
          >
            chrome://iwa-dev
          </button>
          , enable <strong>Developer mode</strong>, and click <strong>Install → Update Manifest</strong>{" "}
          (or <strong>Signed Bundle</strong> for <span class="mono">.swbn</span> files).
        </div>
        <div class="row">
          <span class="muted mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
            {snapshot.localIwaOrigin}
          </span>
          <div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>
            <button type="button" class="btn btn-sm" onClick={onOpenInstallGuide}>
              Install Guide
            </button>
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => copyStr(snapshot.localIwaOrigin, "IWA Origin")}
            >
              Copy Origin
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
