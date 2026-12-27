import { useEffect, useState } from "preact/hooks";
import {
  EngineStatus,
  ProxyMode,
  SSH_RELAY_DEFAULT_ALLOWED_ORIGINS,
  SSH_RELAY_PORT_MAX,
  SSH_RELAY_PORT_MIN,
  SshRelayConfig,
  SshRelayDiagnostics,
  buildNasshRelayOptions,
  hasAdminCapability,
} from "@tsproxy/shared";
import { sendCommand } from "../rpc.js";
import { copyWithFeedback } from "../utils.js";

interface SshRelayCardProps {
  status: EngineStatus;
  proxyMode: ProxyMode;
  failClosedActive: boolean;
  onNotice: (msg: string) => void;
  onError: (err: string) => void;
}

export function SshRelayCard({
  status: st,
  proxyMode,
  failClosedActive,
  onNotice,
  onError,
}: SshRelayCardProps) {
  const supportsPortOverride = hasAdminCapability(st, "sshRelay.portOverride");
  const defaultRelayPort = st.sshRelayConfig?.defaultPort ?? st.sshRelayConfig?.port ?? null;
  const customRelayPort = supportsPortOverride ? (st.sshRelayConfig?.customPort ?? null) : null;

  const [sshRelayEnabled, setSshRelayEnabled] = useState(st.sshRelayConfig?.enabled ?? false);
  const [sshRelayPort, setSshRelayPort] = useState(
    supportsPortOverride
      ? customRelayPort !== null
        ? String(customRelayPort)
        : ""
      : st.sshRelayConfig?.port
        ? String(st.sshRelayConfig.port)
        : ""
  );
  const [showPortEditor, setShowPortEditor] = useState(false);
  const [sshRelayBusy, setSshRelayBusy] = useState(false);

  useEffect(() => {
    if (!st.sshRelayConfig) return;
    setSshRelayEnabled(st.sshRelayConfig.enabled);
    if (!showPortEditor) {
      setSshRelayPort(
        supportsPortOverride
          ? st.sshRelayConfig.customPort != null
            ? String(st.sshRelayConfig.customPort)
            : ""
          : String(st.sshRelayConfig.port)
      );
    }
  }, [
    st.instanceId,
    st.sshRelayConfig?.enabled,
    st.sshRelayConfig?.port,
    st.sshRelayConfig?.customPort,
    supportsPortOverride,
    showPortEditor,
  ]);

  const copyStr = (val: string, desc: string) => copyWithFeedback(val, desc, onNotice, onError);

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
    const trimmed = portStr.trim();
    if (trimmed === "" && supportsPortOverride) {
      setSshRelayBusy(true);
      try {
        const res = await sendCommand<{ config: SshRelayConfig; diag?: SshRelayDiagnostics }>({
          type: "engine.adminRpc",
          req: {
            method: "sshRelay.setConfig",
            params: { port: null },
          },
        });
        setShowPortEditor(false);
        const resolvedPort = res?.diag?.port ?? res?.config?.port ?? defaultRelayPort;
        onNotice(
          res?.diag?.listening && resolvedPort !== null
            ? `SSH relay now listening on default port 127.0.0.1:${resolvedPort}.`
            : resolvedPort !== null
              ? `SSH relay using default port (127.0.0.1:${resolvedPort}).`
              : "SSH relay reverted to default port."
        );
      } catch (err) {
        onError((err as Error).message);
      } finally {
        setSshRelayBusy(false);
      }
      return;
    }

    const parsedPort = Number(trimmed);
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

  const sshDiag = st.sshRelayDiag;
  const relayEnabled = sshDiag?.enabled ?? st.sshRelayConfig?.enabled ?? false;
  const activeRelayPort =
    sshDiag?.listening && sshDiag.port !== null
      ? sshDiag.port
      : (st.sshRelayConfig?.port ?? sshDiag?.port ?? null);
  const relayOptionsStr = activeRelayPort !== null ? buildNasshRelayOptions(activeRelayPort) : "";
  const relayStatusLabel = sshDiag?.listening
    ? `Listening :${sshDiag.port}`
    : sshDiag?.lastError
      ? "Bind Error"
      : !relayEnabled
        ? "Disabled"
        : "Starting…";
  const relayDotClass = sshDiag?.listening
    ? "dot dot-ok"
    : sshDiag?.lastError
      ? "dot dot-err"
      : !relayEnabled
        ? "dot dot-off"
        : "dot dot-warn";
  const togglePortEditor = () => {
    if (!showPortEditor) {
      setSshRelayPort(
        supportsPortOverride
          ? customRelayPort !== null
            ? String(customRelayPort)
            : ""
          : activeRelayPort !== null
            ? String(activeRelayPort)
            : ""
      );
      setShowPortEditor(true);
    } else {
      setShowPortEditor(false);
    }
  };
  const relayRoutingSummary = failClosedActive
    ? "Fail-closed active — tunneled SSH targets blocked until recovered."
    : proxyMode === "default" || proxyMode === "direct"
      ? "Direct passthrough (all SSH/SFTP hosts connect directly)."
      : proxyMode === "exit_node"
        ? `Exit Node mode (${st.prefs.allowLan ? "LAN Direct, tailnet & public via Exit Node" : "LAN blocked locally, all traffic via WireGuard/Exit Node"}).`
        : proxyMode === "combined"
          ? "Local engine's tailnet/Split DNS/subnets via WireGuard; other hosts Direct passthrough (shared remote engines apply to browser proxy only)."
          : "Tailnet/Split DNS/subnets via WireGuard; other hosts Direct passthrough.";

  return (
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
        Routing ({proxyMode}): {relayRoutingSummary}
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
            {supportsPortOverride
              ? `Default port (${defaultRelayPort ?? "auto"}) is derived from your tailnet identity. Leave empty to use the default, or enter a local override for this device.`
              : "Auto-assigned and persisted per profile. Update the TsProxy IWA for tailnet-derived default ports."}
          </span>
          <div class="row">
            <input
              class="input mono"
              type="number"
              aria-label="SSH Relay Port"
              placeholder={
                supportsPortOverride && defaultRelayPort !== null ? String(defaultRelayPort) : ""
              }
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
                setSshRelayPort(
                  supportsPortOverride
                    ? customRelayPort !== null
                      ? String(customRelayPort)
                      : ""
                    : activeRelayPort !== null
                      ? String(activeRelayPort)
                      : ""
                );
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
  );
}
