import { useEffect, useRef, useState } from "preact/hooks";
import {
  DEFAULT_CONTROL_URL,
  FailSafeMode,
  normalizeControlUrlPref,
} from "@tsproxy/shared";
import {
  ExtensionStateSnapshot,
  ManagedEngineView,
  ThemePreference,
} from "../../shared-types.js";
import { sendCommand } from "../rpc.js";
import { openOrCopyChromeUrl, writeClipboardText } from "../utils.js";
import { PreflightCard } from "./PreflightCard.js";
import { SshRelayCard } from "./SshRelayCard.js";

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

      <PreflightCard
        preflight={snapshot.preflight}
        onNotice={onNotice}
        onError={onError}
      />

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
        <SshRelayCard
          status={st}
          proxyMode={snapshot.proxyMode}
          failClosedActive={Boolean(snapshot.failClosedAlert?.active)}
          onNotice={onNotice}
          onError={onError}
        />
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
