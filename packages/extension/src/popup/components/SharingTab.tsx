import { ActiveInviteStatus, formatCountdown } from "@tsproxy/shared";
import { useEffect, useState } from "preact/hooks";
import { ExtensionStateSnapshot, ManagedEngineView } from "../../shared-types.js";
import { sendCommand } from "../rpc.js";
import { writeClipboardText } from "../utils.js";

interface SharingTabProps {
  snapshot: ExtensionStateSnapshot;
  localAdminEngine: ManagedEngineView | undefined;
  onNotice: (msg: string) => void;
  onError: (err: string) => void;
}

export function SharingTab({
  snapshot,
  localAdminEngine,
  onNotice,
  onError,
}: SharingTabProps) {
  const [importUri, setImportUri] = useState("");
  const [importLabel, setImportLabel] = useState("");
  const [profileLabel, setProfileLabel] = useState(snapshot.profileLabel);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [generatingKey, setGeneratingKey] = useState(false);

  useEffect(() => {
    setProfileLabel(snapshot.profileLabel);
  }, [snapshot.profileLabel]);

  const localStatus = localAdminEngine?.status;
  const rawInvite = localStatus?.pendingInvite ?? null;

  useEffect(() => {
    if (!rawInvite || Date.now() >= rawInvite.expiresAt) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= rawInvite.expiresAt) {
        clearInterval(id);
      }
    }, 1000);
    return () => clearInterval(id);
  }, [rawInvite?.seq, rawInvite?.expiresAt]);

  const activeInvite = rawInvite && nowMs < rawInvite.expiresAt ? rawInvite : null;
  const remoteEngines = snapshot.engines.filter((e) => e.role === "readonly");

  const handleCopyInvite = () => {
    if (!activeInvite) return;
    void writeClipboardText(activeInvite.uri)
      .then(() => {
        onNotice("Copied single-use client key. Paste it into another profile's extension.");
      })
      .catch((err) => {
        onError((err as Error).message);
      });
  };

  const handleGenerateAndCopy = async () => {
    setGeneratingKey(true);
    try {
      const res = await sendCommand<{ invite: ActiveInviteStatus }>({
        type: "engine.adminRpc",
        req: { method: "engine.createInvite" },
      });
      let copied = false;
      try {
        await writeClipboardText(res.invite.uri);
        copied = true;
      } catch {
        copied = false;
      }
      setNowMs(Date.now());
      onNotice(
        copied
          ? "Generated and copied 5-minute single-use key."
          : "Generated 5-minute single-use key. Click Copy Key to copy it."
      );
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setGeneratingKey(false);
    }
  };

  const handleRemoveRemote = async (engineId: string) => {
    try {
      await sendCommand({ type: "engine.removeRemote", engineId });
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const handleRevokeClient = async (clientId: string, label: string) => {
    try {
      await sendCommand({
        type: "engine.adminRpc",
        req: { method: "engine.revokeClient", params: { clientId } },
      });
      onNotice(`Revoked client "${label}".`);
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const handleRevokeAll = async () => {
    try {
      await sendCommand({ type: "engine.adminRpc", req: { method: "engine.revokeAllClients" } });
      onNotice("Revoked all secondary profile clients.");
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const handleImport = async (ev: Event) => {
    ev.preventDefault();
    try {
      await sendCommand({
        type: "engine.importRemote",
        uri: importUri,
        customLabel: importLabel || undefined,
      });
      setImportUri("");
      setImportLabel("");
      onNotice("Imported remote engine.");
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const handleSaveProfileLabel = async () => {
    try {
      await sendCommand({ type: "engine.setProfileLabel", label: profileLabel });
      onNotice("Saved profile label.");
    } catch (err) {
      onError((err as Error).message);
    }
  };

  return (
    <>
      {localAdminEngine?.connected && localStatus && (
        <div class="card">
          <div class="card-title">
            <span>Share This Engine</span>
            <span class="mono">Port :{localStatus.controlPort ?? "?"}</span>
          </div>
          <div class="muted">
            Generate/copy a unique key for each secondary Chrome profile. Connected clients get
            read-only status + SOCKS5 access and can be revoked individually.
          </div>

          {!activeInvite ? (
            <>
              <div class="muted">No active key. Keys are single-use and expire in 5 minutes.</div>
              <div class="row">
                <button
                  type="button"
                  class="btn btn-primary"
                  disabled={generatingKey}
                  onClick={() => void handleGenerateAndCopy()}
                >
                  Generate &amp; Copy Key
                </button>
              </div>
            </>
          ) : (
            <>
              <div class="row">
                <code
                  class="input mono"
                  style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                >
                  {`${activeInvite.uri.slice(0, 24)}…${activeInvite.uri.slice(-8)}`}
                </code>
                <button type="button" class="btn btn-primary" onClick={handleCopyInvite}>
                  Copy Key
                </button>
                <button
                  type="button"
                  class="btn"
                  disabled={generatingKey}
                  onClick={() => void handleGenerateAndCopy()}
                >
                  New Key
                </button>
              </div>
              <div class="muted mono" style={{ fontSize: "11px" }}>
                Single-use key #{activeInvite.seq} · expires in{" "}
                {formatCountdown(activeInvite.expiresAt - nowMs)}
              </div>
            </>
          )}

          <div class="card-title" style={{ marginTop: "4px" }}>
            <span>Authorized Clients ({localStatus.sharedClients?.length ?? 0})</span>
            {(localStatus.sharedClients?.length ?? 0) > 0 && (
              <button
                type="button"
                class="btn btn-sm btn-danger"
                onClick={() => void handleRevokeAll()}
              >
                Revoke All
              </button>
            )}
          </div>

          {(localStatus.sharedClients?.length ?? 0) === 0 ? (
            <div class="muted">No secondary profiles paired yet.</div>
          ) : (
            localStatus.sharedClients!.map((client) => (
              <div class="list-item" key={client.clientId}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span class={client.connected ? "dot dot-ok" : "dot dot-off"} />
                    <strong>{client.label}</strong>
                  </div>
                  <div class="muted mono">
                    {client.connected ? "Connected" : "Offline"} · seen{" "}
                    {new Date(client.lastSeenAt).toLocaleTimeString()}
                  </div>
                </div>
                <button
                  type="button"
                  class="btn btn-sm btn-danger"
                  onClick={() => void handleRevokeClient(client.clientId, client.label)}
                >
                  Revoke
                </button>
              </div>
            ))
          )}
        </div>
      )}

      <div class="card">
        <div class="card-title">Connect to Another Profile&apos;s IWA</div>
        <div class="field">
          <label class="field-label" htmlFor="sharing-profile-label">
            Client Name for This Profile (sent to remote host)
          </label>
          <div class="row">
            <input
              id="sharing-profile-label"
              class="input"
              type="text"
              placeholder="e.g. Work Profile"
              value={profileLabel}
              onInput={(e) => setProfileLabel((e.currentTarget as HTMLInputElement).value)}
            />
            <button type="button" class="btn" onClick={() => void handleSaveProfileLabel()}>
              Save
            </button>
          </div>
          <span class="muted" style={{ fontSize: "11px" }}>
            Displayed in the host profile&apos;s Authorized Clients list and IWA window so you can
            identify and revoke this profile individually. Separate from your local IWA&apos;s name in
            Settings.
          </span>
        </div>

        <form onSubmit={(e) => void handleImport(e)} style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          <div class="field">
            <label class="field-label" htmlFor="sharing-import-uri">
              Paste Client Key (tsproxy://v2/…)
            </label>
            <input
              id="sharing-import-uri"
              class="input mono"
              type="text"
              autoComplete="off"
              spellcheck={false}
              placeholder="tsproxy://v2/..."
              value={importUri}
              onInput={(e) => setImportUri((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
          <div class="row">
            <input
              class="input"
              type="text"
              aria-label="Custom engine nickname"
              placeholder="Custom nickname (optional)"
              value={importLabel}
              onInput={(e) => setImportLabel((e.currentTarget as HTMLInputElement).value)}
            />
            <button type="submit" class="btn btn-primary" disabled={!importUri.trim()}>
              Add Engine
            </button>
          </div>
        </form>

        {remoteEngines.length > 0 && (
          <>
            <div class="card-title" style={{ marginTop: "4px" }}>
              Imported Engines ({remoteEngines.length})
            </div>
            {remoteEngines.map((eng) => (
              <div class="list-item" key={eng.id}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span
                      class={
                        eng.authError ? "dot dot-err" : eng.connected ? "dot dot-ok" : "dot dot-off"
                      }
                    />
                    <strong>{eng.label}</strong>
                  </div>
                  <div class={eng.authError ? "mono text-danger" : "muted mono"}>
                    127.0.0.1:{eng.port} ·{" "}
                    {eng.authError ? eng.authError : eng.connected ? "Connected" : "Connecting…"}
                  </div>
                  {!eng.connected && !eng.authError && eng.lastConnectError && (
                    <div class="muted mono text-warn" style={{ marginTop: "2px" }}>
                      {eng.lastConnectError}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  class="btn btn-sm btn-danger"
                  onClick={() => void handleRemoveRemote(eng.id)}
                >
                  Remove
                </button>
              </div>
            ))}
          </>
        )}
      </div>
    </>
  );
}
