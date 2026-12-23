import { useEffect, useRef, useState } from "preact/hooks";
import { getNodeTailnetName, isAllowedBrowseUrl } from "@tsproxy/shared";
import { AdminRpcBody, LocalIwaLaunchState, ManagedEngineView } from "../../shared-types.js";
import { sendCommand } from "../rpc.js";
import { writeClipboardText } from "../utils.js";
import { EngineStateCard } from "./EngineStateCard.js";
import { NodeCopyControls } from "./NodeCopyControls.js";
import { PeerListCard } from "./PeerListCard.js";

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
    cmd:
      | { type: "engine.launchLocal" }
      | { type: "engine.focusLocal"; requestLocalNetworkPermission?: boolean }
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
  const selfDisplayName = st.selfNode
    ? getNodeTailnetName(st.selfNode, st.magicDnsSuffix)
    : "";

  return (
    <>
      <EngineStateCard
        status={st}
        isAdmin={isAdmin}
        onToggleUp={handleToggleUp}
        onFocusLocal={(requestLocalNetworkPermission) =>
          void handleLocalAction({
            type: "engine.focusLocal",
            ...(requestLocalNetworkPermission ? { requestLocalNetworkPermission: true } : {}),
          })
        }
      />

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

      <PeerListCard
        status={st}
        isAdmin={isAdmin}
        expandedNodeKey={expandedNodeKey}
        onToggleExpand={(nodeKey) =>
          setExpandedNodeKey((cur) => (cur === nodeKey ? null : nodeKey))
        }
        copiedId={copiedId}
        onCopy={(id, val, lbl) => copyText(val, lbl, id)}
        onCopyText={(val, lbl) => copyText(val, lbl)}
        onError={onError}
      />
    </>
  );
}
