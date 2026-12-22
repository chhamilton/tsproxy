import { useEffect, useRef, useState } from "preact/hooks";
import {
  WIREGUARD_PROTOCOL_PQ_HYBRID,
  WIREGUARD_PROTOCOL_V1,
  getNodeTailnetName,
  isAllowedBrowseUrl,
} from "@tsproxy/shared";
import { AdminRpcBody, LocalIwaLaunchState, ManagedEngineView } from "../../shared-types.js";
import { sendCommand } from "../rpc.js";
import { writeClipboardText } from "../utils.js";
import { NodeCopyControls } from "./NodeCopyControls.js";

interface StatusTabProps {
  engine: ManagedEngineView | undefined;
  localIwaKnownInstalled: boolean;
  localIwaLaunchState: LocalIwaLaunchState;
  onOpenInstallGuide: () => void;
  onNotice: (msg: string) => void;
  onError: (err: string) => void;
}

export function StatusTab({
  engine,
  localIwaKnownInstalled,
  localIwaLaunchState,
  onOpenInstallGuide,
  onNotice,
  onError,
}: StatusTabProps) {
  const [peerSearch, setPeerSearch] = useState("");
  const [peerPings, setPeerPings] = useState<
    Record<string, { status: "pending" | "ok" | "error"; text: string }>
  >({});
  const [showAuthKey, setShowAuthKey] = useState(false);
  const [authKey, setAuthKey] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [expandedNodeKey, setExpandedNodeKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (expandedNodeKey === null) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setExpandedNodeKey(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expandedNodeKey]);

  if (!engine) {
    return (
      <div class="card">
        <div class="muted">No engine selected. Launch the local IWA or import a remote key.</div>
      </div>
    );
  }

  const st = engine.status;
  const isAdmin = engine.role === "admin";

  const copyText = (val: string, label: string, copyKey?: string) => {
    void writeClipboardText(val)
      .then(() => {
        if (copyKey) {
          setCopiedId(copyKey);
          if (copyTimerRef.current !== null) {
            window.clearTimeout(copyTimerRef.current);
          }
          copyTimerRef.current = window.setTimeout(() => {
            setCopiedId((cur) => (cur === copyKey ? null : cur));
            copyTimerRef.current = null;
          }, 1500);
        }
        onNotice(`Copied ${label}`);
      })
      .catch((err) => {
        onError((err as Error).message || `Failed to copy ${label}`);
      });
  };

  const runAdmin = async (req: AdminRpcBody) => {
    try {
      await sendCommand({ type: "engine.adminRpc", req });
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const handleLocalAction = async (
    cmd: { type: "engine.launchLocal" } | { type: "engine.focusLocal"; requestLocalNetworkPermission?: boolean }
  ) => {
    try {
      const res = (await sendCommand<{ ok?: boolean; error?: string }>(cmd)) as
        | { ok?: boolean; error?: string }
        | undefined;
      if (res && res.ok === false && res.error) {
        onError(res.error);
      }
    } catch (err) {
      onError((err as Error).message || String(err));
    }
  };

  const handleToggleUp = () => {
    if (!isAdmin) return;
    if (st?.backendState === "Running") {
      void runAdmin({ method: "engine.down" });
    } else {
      void runAdmin({ method: "engine.up" });
    }
  };

  const handleSetExitNode = (exitNodeId: string) => {
    if (!isAdmin) return;
    void runAdmin({
      method: "engine.setPrefs",
      params: { exitNodeId: exitNodeId || null },
    });
  };

  const handlePing = async (peerId: string) => {
    setPeerPings((prev) => ({
      ...prev,
      [peerId]: { status: "pending", text: "Pinging…" },
    }));
    try {
      const res = (await sendCommand<{ latencyMs?: number; via?: string; error?: string }>({
        type: "engine.adminRpc",
        req: { method: "engine.ping", params: { peerId } },
      })) as { latencyMs?: number; via?: string; error?: string };
      if (res?.error) {
        setPeerPings((prev) => ({
          ...prev,
          [peerId]: { status: "error", text: `Ping failed: ${res.error}` },
        }));
      } else {
        setPeerPings((prev) => ({
          ...prev,
          [peerId]: {
            status: "ok",
            text: `Ping: ${res?.latencyMs ?? "?"}ms (${res?.via ?? "ok"})`,
          },
        }));
      }
    } catch (err) {
      const msg = (err as Error).message || String(err);
      setPeerPings((prev) => ({
        ...prev,
        [peerId]: { status: "error", text: `Ping failed: ${msg}` },
      }));
      onError(msg);
    }
  };

  const handleBrowserLogin = async () => {
    if (!isAdmin) return;
    setLoginBusy(true);
    try {
      await sendCommand({ type: "engine.adminRpc", req: { method: "engine.login" } });
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setLoginBusy(false);
    }
  };

  const handleAuthKeySubmit = async (ev: Event) => {
    ev.preventDefault();
    if (!isAdmin || !authKey.trim()) return;
    setLoginBusy(true);
    try {
      await sendCommand({
        type: "engine.adminRpc",
        req: { method: "engine.login", params: { authKey: authKey.trim() } },
      });
      setAuthKey("");
      setShowAuthKey(false);
      onNotice("Submitted pre-auth key.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setLoginBusy(false);
    }
  };

  if (!engine.connected || !st) {
    return (
      <div class="card">
        <div class="card-title">
          <span>{engine.label}</span>
          <span class="pill">
            <span class={engine.authError ? "dot dot-err" : "dot dot-off"} />
            {engine.authError ? "Auth Failed" : "Offline"}
          </span>
        </div>
        {engine.authError && <div class="muted">{engine.authError}</div>}
        {isAdmin ? (
          localIwaLaunchState === "launching" ? (
            <div class="row">
              <span class="muted">Launching local IWA and waiting for handshake…</span>
              <button type="button" class="btn btn-primary" disabled>
                Launching…
              </button>
            </div>
          ) : localIwaKnownInstalled ? (
            <div class="row">
              <span class="muted">Launch the local IWA background engine to begin.</span>
              <button
                type="button"
                class="btn btn-primary"
                onClick={() => void handleLocalAction({ type: "engine.launchLocal" })}
              >
                Launch Engine
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              <div class="muted">
                No local IWA detected in this profile. Install it to host a Tailscale/Headscale engine here,
                or connect to another profile&apos;s IWA in Clients &amp; Keys.
              </div>
              <div class="row" style={{ justifyContent: "flex-end" }}>
                <button type="button" class="btn btn-primary" onClick={onOpenInstallGuide}>
                  Install IWA
                </button>
              </div>
            </div>
          )
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
            <div class="muted">
              Waiting for host IWA on <span class="mono">127.0.0.1:{engine.port}</span>…
            </div>
            {engine.lastConnectError && (
              <div class="muted mono text-warn">
                {engine.lastConnectError}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  const exitCandidates = st.peers
    .filter((p) => p.exitNodeOption)
    .slice()
    .sort((a, b) =>
      getNodeTailnetName(a, st.magicDnsSuffix).localeCompare(
        getNodeTailnetName(b, st.magicDnsSuffix),
        undefined,
        { sensitivity: "base" }
      )
    );
  const query = peerSearch.trim().toLowerCase();
  const filteredPeers = st.peers
    .filter(
      (p) =>
        !query ||
        getNodeTailnetName(p, st.magicDnsSuffix).toLowerCase().includes(query) ||
        p.hostName.toLowerCase().includes(query) ||
        p.dnsName.toLowerCase().includes(query) ||
        p.os.toLowerCase().includes(query) ||
        p.tailscaleIps.some((ip) => ip.includes(query)) ||
        p.primaryRoutes.some((r) => r.toLowerCase().includes(query)) ||
        (p.tags ?? []).some((t) => t.toLowerCase().includes(query)) ||
        (p.protocol ?? "").toLowerCase().includes(query) ||
        ((query === "pq" || query === "hybrid-pq") &&
          (p.protocol === WIREGUARD_PROTOCOL_PQ_HYBRID || Boolean(p.pqCapable)))
    )
    .slice()
    .sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return getNodeTailnetName(a, st.magicDnsSuffix).localeCompare(
        getNodeTailnetName(b, st.magicDnsSuffix),
        undefined,
        { sensitivity: "base" }
      );
    });
  const selfDisplayName = st.selfNode
    ? getNodeTailnetName(st.selfNode, st.magicDnsSuffix)
    : "";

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
                onClick={() =>
                  void handleLocalAction({
                    type: "engine.focusLocal",
                    requestLocalNetworkPermission: true,
                  })
                }
              >
                Grant Permission
              </button>
            ) : udpPerm === "denied" ? (
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => void handleLocalAction({ type: "engine.focusLocal" })}
              >
                Open Engine Window
              </button>
            ) : (
              <button
                type="button"
                class="btn btn-sm"
                onClick={() =>
                  void handleLocalAction({
                    type: "engine.focusLocal",
                    requestLocalNetworkPermission: true,
                  })
                }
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
              onClick={handleToggleUp}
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

      {isAdmin && st.backendState === "NeedsLogin" && (
        <div class="card">
          <div class="card-title">
            <span>Sign In Required</span>
            <span class="mono">{st.controlUrl.replace(/^https?:\/\//, "")}</span>
          </div>
          <div class="muted">
            Authenticate this device with your tailnet ({st.controlUrl}) to enable routing and
            fetch your peers.
          </div>
          <div class="row" style={{ justifyContent: "flex-start", flexWrap: "wrap" }}>
            <button
              type="button"
              class="btn btn-primary"
              disabled={loginBusy}
              onClick={() => void handleBrowserLogin()}
            >
              {loginBusy ? "Opening…" : "Sign In with Browser"}
            </button>
            {st.browseToUrl && isAllowedBrowseUrl(st.browseToUrl, st.controlUrl) && (
              <button
                type="button"
                class="btn"
                onClick={() => copyText(st.browseToUrl!, "login URL")}
              >
                Copy Login URL
              </button>
            )}
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => setShowAuthKey((v) => !v)}
            >
              {showAuthKey ? "Hide Key Input" : "Use Pre-Auth Key"}
            </button>
          </div>
          {showAuthKey && (
            <form onSubmit={(e) => void handleAuthKeySubmit(e)} class="row" style={{ marginTop: "4px" }}>
              <input
                class="input mono"
                type="password"
                aria-label="Pre-auth key"
                autoComplete="off"
                spellcheck={false}
                placeholder="tskey-auth-..."
                value={authKey}
                onInput={(e) => setAuthKey((e.currentTarget as HTMLInputElement).value)}
              />
              <button type="submit" class="btn btn-primary" disabled={loginBusy || !authKey.trim()}>
                Connect
              </button>
            </form>
          )}
        </div>
      )}

      {st.selfNode && (
        <div class="card">
          <div class="card-title">
            <span>This Device</span>
            <span class="mono">{selfDisplayName}</span>
          </div>
          {(st.tailnetName || st.magicDnsSuffix) && (
            <div class="muted">
              {st.tailnetName ? (
                <>
                  Tailnet: <strong>{st.tailnetName}</strong>
                </>
              ) : (
                <>
                  MagicDNS: <span class="mono">{st.magicDnsSuffix}</span>
                </>
              )}
              {st.tailnetName && st.magicDnsSuffix ? (
                <span class="mono"> · {st.magicDnsSuffix}</span>
              ) : null}
            </div>
          )}
          <NodeCopyControls
            nodeKey="self"
            nodeName={selfDisplayName}
            node={st.selfNode}
            expanded={expandedNodeKey === "self"}
            onToggleExpand={() =>
              setExpandedNodeKey((cur) => (cur === "self" ? null : "self"))
            }
            copiedId={copiedId}
            onCopy={(id, val, lbl) => copyText(val, lbl, id)}
          />
        </div>
      )}

      {st.acceptedSubnets.length > 0 && (
        <div class="card">
          <div class="card-title">
            <span>Subnet Routes</span>
            <span class="mono">{isAdmin ? "Active" : "Host-managed"}</span>
          </div>
          <div class="chip-row">
            {st.acceptedSubnets.map((cidr) => (
              <button
                key={cidr}
                type="button"
                class="pill mono copyable"
                title={`Copy subnet ${cidr}`}
                aria-label={`Copy subnet ${cidr}`}
                onClick={() => copyText(cidr, cidr)}
              >
                {cidr}
              </button>
            ))}
          </div>
        </div>
      )}

      <div class="card">
        <div class="card-title">
          <span>Exit Node</span>
          <span class="mono">{st.activeExitNode ? st.activeExitNode.label : "None"}</span>
        </div>
        {isAdmin ? (
          <>
            <select
              class="engine-select"
              aria-label="Exit node"
              value={st.prefs.exitNodeId ?? ""}
              onChange={(e) => handleSetExitNode((e.currentTarget as HTMLSelectElement).value)}
            >
              <option value="">None (Tailnet / Direct only)</option>
              {exitCandidates.map((p) => (
                <option key={p.id} value={p.id}>
                  {getNodeTailnetName(p, st.magicDnsSuffix)} ({p.tailscaleIps[0] ?? p.os})
                </option>
              ))}
            </select>
            <label class="check-row">
              <input
                type="checkbox"
                checked={st.prefs.allowLan}
                onChange={(e) =>
                  void runAdmin({
                    method: "engine.setPrefs",
                    params: { allowLan: (e.currentTarget as HTMLInputElement).checked },
                  })
                }
              />
              <span>Allow local network (LAN) access when Exit Node is active</span>
            </label>
          </>
        ) : (
          <div class="muted">
            Host Exit Node: <strong>{st.activeExitNode?.label ?? "None"}</strong> (managed by host profile)
          </div>
        )}
      </div>

      <div class="card">
        <div class="card-title">
          <span>Machines ({filteredPeers.length})</span>
        </div>
        <input
          class="input"
          type="text"
          aria-label="Search machines or IPs"
          placeholder="Search machines or IPs…"
          value={peerSearch}
          onInput={(e) => setPeerSearch((e.currentTarget as HTMLInputElement).value)}
        />
        {filteredPeers.length === 0 ? (
          <div class="muted">No matching peers.</div>
        ) : (
          filteredPeers.map((peer) => {
            const displayName = getNodeTailnetName(peer, st.magicDnsSuffix);
            const ping = peerPings[peer.id];
            const isPending = ping?.status === "pending";
            return (
              <div class="list-item peer-item" key={peer.id}>
                <div class="peer-header">
                  <div class="peer-title">
                    <span class={peer.online ? "dot dot-ok" : "dot dot-off"} />
                    <strong>{displayName}</strong>
                    {peer.exitNodeActive ? (
                      <span class="pill">Exit</span>
                    ) : peer.exitNodeOption ? (
                      <span class="chip-xs">Exit opt</span>
                    ) : null}
                    {peer.protocol === WIREGUARD_PROTOCOL_PQ_HYBRID ? (
                      <span
                        class="chip-xs chip-pq"
                        title="Active hybrid post-quantum WireGuard (wg-v1-ts-pqh-v1: X25519 + ML-KEM-768)"
                      >
                        PQ
                      </span>
                    ) : peer.protocol === WIREGUARD_PROTOCOL_V1 ? (
                      <span
                        class="chip-xs chip-warn"
                        title="Classical WireGuard v1 (X25519 only) — upgrade peer to Tailscale v1.106+ for hybrid PQ"
                      >
                        WG v1
                      </span>
                    ) : peer.pqCapable ? (
                      <span
                        class="chip-xs"
                        title="Peer advertises hybrid post-quantum WireGuard support (Tailscale v1.106+); no active session yet"
                      >
                        PQ ready
                      </span>
                    ) : null}
                    {peer.os && <span class="muted">{peer.os}</span>}
                  </div>
                  {isAdmin && (
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={isPending}
                      onClick={() => void handlePing(peer.id)}
                    >
                      {isPending ? "Pinging…" : "Ping"}
                    </button>
                  )}
                </div>
                <NodeCopyControls
                  nodeKey={peer.id}
                  nodeName={displayName}
                  node={peer}
                  expanded={expandedNodeKey === peer.id}
                  onToggleExpand={() =>
                    setExpandedNodeKey((cur) => (cur === peer.id ? null : peer.id))
                  }
                  copiedId={copiedId}
                  onCopy={(id, val, lbl) => copyText(val, lbl, id)}
                />
                {(peer.primaryRoutes.length > 0 || (peer.tags && peer.tags.length > 0)) && (
                  <div class="chip-row">
                    {peer.primaryRoutes.map((route) => (
                      <button
                        key={route}
                        type="button"
                        class="chip-xs mono copyable"
                        title={`Copy route ${route}`}
                        aria-label={`Copy route ${route}`}
                        onClick={() => copyText(route, route)}
                      >
                        {route}
                      </button>
                    ))}
                    {(peer.tags ?? []).map((tag) => (
                      <span key={tag} class="chip-xs mono">
                        {tag}
                      </span>
                    ))}
                  </div>
                )}
                {ping && (
                  <div
                    class={
                      ping.status === "ok"
                        ? "peer-ping mono text-ok"
                        : ping.status === "error"
                          ? "peer-ping mono text-danger"
                          : "peer-ping mono muted"
                    }
                  >
                    {ping.text}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </>
  );
}
