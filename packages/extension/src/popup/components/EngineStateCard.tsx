import { EngineStatus } from "@tsproxy/shared";

interface EngineStateCardProps {
  status: EngineStatus;
  isAdmin: boolean;
  onToggleUp: () => void;
  onFocusLocal: (requestLocalNetworkPermission?: boolean) => void;
}

export function EngineStateCard({
  status: st,
  isAdmin,
  onToggleUp,
  onFocusLocal,
}: EngineStateCardProps) {
  const udpDiag = isAdmin ? st.udpDiag : undefined;
  const udpPerm = udpDiag?.localNetworkPermission;
  const udpWaitingForStartup = Boolean(
    udpDiag &&
      st.prefs.directUdp !== false &&
      !udpDiag.enabled &&
      udpDiag.lastError === null &&
      udpPerm !== "prompt" &&
      udpPerm !== "denied"
  );
  const udpNeedsAttention = Boolean(
    udpDiag &&
      st.prefs.directUdp !== false &&
      !udpDiag.enabled &&
      (udpPerm === "prompt" || udpPerm === "denied" || udpDiag.lastError !== null)
  );

  return (
    <>
      {st.networkOffline && (
        <div class="banner banner-card banner-warn">
          <div class="banner-title">
            <span>Network Offline</span>
          </div>
          <div>
            No active network connection detected. The tunnel will reconnect automatically once network access returns.
          </div>
        </div>
      )}

      {udpNeedsAttention && udpDiag && (
        <div class="banner banner-card banner-warn">
          <div class="banner-title">
            <span>
              {udpPerm === "prompt"
                ? "Local Network Permission Needed"
                : udpPerm === "denied"
                  ? "Local Network Permission Blocked"
                  : "Direct UDP Unavailable (Using DERP)"}
            </span>
          </div>
          <div>
            {udpPerm === "prompt"
              ? "Direct P2P UDP is currently relaying via DERP until Local Network Access is granted in the TsProxy Engine window."
              : udpPerm === "denied"
                ? "Direct P2P UDP is blocked (relaying via DERP). Enable Local Network Access in the Engine window's site permissions, or disable Direct UDP in Settings."
                : `Direct P2P UDP could not start (${udpDiag.lastError ?? "unavailable"}).`}
          </div>
          <div class="banner-actions">
            {udpPerm === "prompt" ? (
              <button
                type="button"
                class="btn btn-sm btn-primary"
                onClick={() => onFocusLocal(true)}
              >
                Grant Permission
              </button>
            ) : udpPerm === "denied" ? (
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => onFocusLocal()}
              >
                Open Engine Window
              </button>
            ) : (
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => onFocusLocal(true)}
              >
                Retry in Engine Window
              </button>
            )}
          </div>
        </div>
      )}

      <div class="card">
        <div class="card-title">
          <span>Engine State ({isAdmin ? "Admin" : "Read-Only"})</span>
          <span class="pill">
            <span
              class={
                st.backendState === "Running" && !st.networkOffline
                  ? "dot dot-ok"
                  : "dot dot-warn"
              }
            />
            {st.networkOffline && st.backendState === "Running" ? "Offline" : st.backendState}
          </span>
        </div>

        <div class="row">
          <div class="mono">
            SOCKS: {st.socksPort ? `127.0.0.1:${st.socksPort}` : "stopped"}
            {st.socksDiag
              ? ` (${st.socksDiag.activeConnections}/${st.socksDiag.totalConnections})`
              : ""}
            {st.controlPort ? ` · Ctrl :${st.controlPort}` : ""}
          </div>
          {isAdmin && st.backendState !== "NeedsLogin" && (
            <button
              type="button"
              class={st.backendState === "Running" ? "btn btn-sm" : "btn btn-sm btn-primary"}
              onClick={onToggleUp}
            >
              {st.backendState === "Running" ? "Pause Engine" : "Start Engine"}
            </button>
          )}
        </div>

        {st.clockStats && (
          <div class="muted mono">
            Clock Worker: {st.clockStats.ticks} ticks · max drift {st.clockStats.maxDriftMs}ms
          </div>
        )}

        {isAdmin && st.udpDiag && (
          <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
            <div class={udpNeedsAttention ? "muted mono text-warn" : "muted mono"}>
              Direct UDP:{" "}
              {st.udpDiag.enabled
                ? `active · ${st.udpDiag.activeSockets} sock · TX ${st.udpDiag.txPackets} / RX ${st.udpDiag.rxPackets}${
                    st.udpDiag.txErrors > 0 || st.udpDiag.rebinds > 0
                      ? ` · ${st.udpDiag.txErrors} err / ${st.udpDiag.rebinds} rebind`
                      : ""
                  }`
                : st.prefs.directUdp === false
                  ? "disabled (DERP-only)"
                  : udpWaitingForStartup
                    ? "starting…"
                    : udpPerm === "prompt"
                      ? "DERP-only (local network permission needed)"
                      : udpPerm === "denied"
                        ? "DERP-only (local network permission denied)"
                        : `DERP-only (${st.udpDiag.lastError ?? "unavailable"})`}
            </div>
            {st.udpDiag.enabled && st.udpDiag.lastError && (
              <div class="muted mono text-warn" style={{ wordBreak: "break-word" }}>
                Last UDP error: {st.udpDiag.lastError}
              </div>
            )}
          </div>
        )}

        {isAdmin && st.wsDiag && (
          <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
            <div class="muted mono">
              Control WS:{" "}
              {st.wsDiag.listening
                ? `listening :${st.wsDiag.port} · accepted ${st.wsDiag.totalAccepted}`
                : `not listening (${st.wsDiag.lastError ?? "stopped"})`}
            </div>
            {st.wsDiag.lastReject && (
              <div class="muted mono text-warn">
                Last WS reject: {st.wsDiag.lastReject}
              </div>
            )}
          </div>
        )}

        {st.socksDiag?.lastError && (
          <div class="muted mono text-warn" style={{ wordBreak: "break-word" }}>
            Last SOCKS error
            {st.socksDiag.lastErrorAt
              ? ` (${new Date(st.socksDiag.lastErrorAt).toLocaleTimeString()})`
              : ""}
            : {st.socksDiag.lastError}
          </div>
        )}

        {st.healthWarnings && st.healthWarnings.length > 0 && (
          <div class="muted text-warn" style={{ fontSize: "11px" }}>
            {st.healthWarnings.join(" · ")}
          </div>
        )}

        {st.errorMessage && <div class="muted text-danger">{st.errorMessage}</div>}
      </div>
    </>
  );
}
