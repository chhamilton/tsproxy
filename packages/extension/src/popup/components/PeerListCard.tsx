import { useState } from "preact/hooks";
import {
  EngineStatus,
  WIREGUARD_PROTOCOL_PQ_HYBRID,
  WIREGUARD_PROTOCOL_V1,
  getNodeTailnetName,
} from "@tsproxy/shared";
import { sendCommand } from "../rpc.js";
import { NodeCopyControls } from "./NodeCopyControls.js";

interface PeerListCardProps {
  status: EngineStatus;
  isAdmin: boolean;
  expandedNodeKey: string | null;
  onToggleExpand: (nodeKey: string) => void;
  copiedId: string | null;
  onCopy: (id: string, val: string, label: string) => void;
  onCopyText: (val: string, label: string) => void;
  onError: (err: string) => void;
}

export function PeerListCard({
  status: st,
  isAdmin,
  expandedNodeKey,
  onToggleExpand,
  copiedId,
  onCopy,
  onCopyText,
  onError,
}: PeerListCardProps) {
  const [peerSearch, setPeerSearch] = useState("");
  const [peerPings, setPeerPings] = useState<
    Record<string, { status: "pending" | "ok" | "error"; text: string }>
  >({});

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

  return (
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
                onToggleExpand={() => onToggleExpand(peer.id)}
                copiedId={copiedId}
                onCopy={onCopy}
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
                      onClick={() => onCopyText(route, route)}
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
  );
}
