export type ProxyMode = "default" | "direct" | "tailnet" | "combined" | "exit_node";

export type FailSafeMode = "fail_closed" | "fail_open";

export type EngineRole = "admin" | "readonly";

export interface TailscalePrefs {
  controlUrl: string;
  hostname: string;
  exitNodeId: string | null;
  allowLan: boolean;
  acceptDns: boolean;
  acceptRoutes: boolean;
  directUdp?: boolean;
}

export const DEFAULT_CONTROL_URL = "https://controlplane.tailscale.com";

// Chromium Direct Sockets TCPServerSocket requires localPort == 0 || localPort >= 32768.
// Manual overrides accept 32768-65535; auto-assigned sticky ports use 61000-65535
// (above default Linux/ChromeOS ephemeral ip_local_port_range 32768-60999).
export const SSH_RELAY_PORT_MIN = 32768;
export const SSH_RELAY_PORT_MAX = 65535;
export const SSH_RELAY_AUTO_PORT_MIN = 61000;
export const SSH_RELAY_AUTO_PORT_MAX = 65535;
export const SSH_RELAY_DEFAULT_ALLOWED_ORIGINS = [
  "chrome-untrusted://terminal",
  "chrome-extension://iodihamcpbpeioajjeobimgagajmlibd",
] as const;

export function isValidSshRelayPort(port: unknown): port is number {
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= SSH_RELAY_PORT_MIN &&
    port <= SSH_RELAY_PORT_MAX
  );
}

function hashString32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // Murmur3 fmix32 avalanche for uniform modulo distribution
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * Derive a deterministic SSH relay port in SSH_RELAY_AUTO_PORT_MIN..MAX from
 * the signed-in Tailnet identity. Returns null when no Tailnet identity is
 * available yet (e.g., standard Tailscale before login).
 */
export function deriveTailnetSshRelayPort(identity: {
  controlUrl?: string | null;
  magicDnsSuffix?: string | null;
  tailnetName?: string | null;
}): number | null {
  const suffix = (identity.magicDnsSuffix ?? "").trim().replace(/\.+$/, "").toLowerCase();
  const name = (identity.tailnetName ?? "").trim().toLowerCase();
  const customControl = normalizeControlUrlPref(identity.controlUrl)
    .replace(/\/+$/, "")
    .toLowerCase();
  const tailnetId = suffix || name || customControl;
  if (!tailnetId) {
    return null;
  }
  const ctrl = resolveControlUrl(identity.controlUrl).replace(/\/+$/, "").toLowerCase();
  const key = `tsproxy-ssh-relay-v1\0${ctrl}\0${tailnetId}`;
  const span = SSH_RELAY_AUTO_PORT_MAX - SSH_RELAY_AUTO_PORT_MIN + 1;
  return SSH_RELAY_AUTO_PORT_MIN + (hashString32(key) % span);
}

export function pickRandomSshRelayPort(excludePort?: number): number {
  const span = SSH_RELAY_AUTO_PORT_MAX - SSH_RELAY_AUTO_PORT_MIN + 1;
  for (let i = 0; i < 16; i++) {
    const candidate = SSH_RELAY_AUTO_PORT_MIN + Math.floor(Math.random() * span);
    if (candidate !== excludePort) {
      return candidate;
    }
  }
  return excludePort === SSH_RELAY_AUTO_PORT_MIN
    ? SSH_RELAY_AUTO_PORT_MIN + 1
    : SSH_RELAY_AUTO_PORT_MIN;
}

export interface SshRelayConfig {
  enabled: boolean;
  /** Effective configured port (customPort ?? defaultPort). */
  port: number;
  /** Tailnet-derived default port (or synced/fallback port before tailnet identity is known). */
  defaultPort?: number;
  /** Local device override port; null/undefined uses defaultPort. */
  customPort?: number | null;
}

export interface SshRelayDiagnostics {
  enabled: boolean;
  listening: boolean;
  port: number | null;
  targetPort?: number | null;
  activeSessions: number;
  totalSessions: number;
  lastRoute: string | null;
  lastError: string | null;
  lastErrorAt: number | null;
  lastReject: string | null;
}

export function defaultSshRelayConfig(excludePort?: number): SshRelayConfig {
  const port = pickRandomSshRelayPort(excludePort);
  return {
    enabled: false,
    port,
    defaultPort: port,
    customPort: null,
  };
}

export function buildNasshRelayOptions(port: number): string {
  return `--proxy-mode=corp-relay-v4@google.com --proxy-host=127.0.0.1 --proxy-port=${port} --no-use-ssl --relay-method=direct`;
}

export function normalizeControlUrlPref(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const canonical = trimmed.replace(/\/+$/, "").toLowerCase();
  if (canonical === DEFAULT_CONTROL_URL) return "";
  return trimmed;
}

export function resolveControlUrl(raw?: string | null): string {
  return normalizeControlUrlPref(raw) || DEFAULT_CONTROL_URL;
}

export function formatCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function isValidControlUrl(raw?: string | null): boolean {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return true;
  try {
    const u = new URL(trimmed);
    return (u.protocol === "https:" || u.protocol === "http:") && u.hostname.length > 0;
  } catch {
    return false;
  }
}

export function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function isAllowedBrowseUrl(rawUrl?: string | null, controlUrl?: string | null): boolean {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (!parsed.hostname) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    try {
      const ctrl = new URL(resolveControlUrl(controlUrl));
      return ctrl.protocol === "http:" && parsed.origin === ctrl.origin;
    } catch {
      return false;
    }
  }
  return false;
}

export function defaultTailscalePrefs(): TailscalePrefs {
  return {
    controlUrl: "",
    hostname: "chromeos-iwa",
    exitNodeId: null,
    allowLan: true,
    acceptDns: true,
    acceptRoutes: true,
    directUdp: true,
  };
}

export const WIREGUARD_PROTOCOL_V1 = "wg-v1";
export const WIREGUARD_PROTOCOL_PQ_HYBRID = "wg-v1-ts-pqh-v1";

export interface PeerInfo {
  id: string;
  hostName: string;
  dnsName: string;
  tailscaleIps: string[];
  os: string;
  online: boolean;
  exitNodeOption: boolean;
  exitNodeActive: boolean;
  primaryRoutes: string[];
  tags?: string[];
  curAddr?: string;
  relay?: string;
  protocol?: string;
  pqCapable?: boolean;
}

export function getNodeTailnetName(
  node: Pick<PeerInfo, "hostName" | "dnsName"> & { id?: string },
  magicDnsSuffix?: string
): string {
  const dns = (node.dnsName ?? "").trim().replace(/\.+$/, "");
  const sfx = (magicDnsSuffix ?? "").trim().replace(/\.+$/, "").toLowerCase();
  if (dns) {
    if (sfx && dns.toLowerCase().endsWith(`.${sfx}`)) {
      return dns.slice(0, -(sfx.length + 1));
    }
    if (!sfx && dns.includes(".")) {
      return dns.split(".")[0]!;
    }
    return dns;
  }
  return (node.hostName ?? "").trim() || (node.id ?? "");
}

export function getNodeShortName(
  node: Pick<PeerInfo, "hostName" | "dnsName">,
  magicDnsSuffix?: string
): string {
  const dns = (node.dnsName ?? "").trim().replace(/\.+$/, "");
  const sfx = (magicDnsSuffix ?? "").trim().replace(/\.+$/, "").toLowerCase();
  if (dns) {
    if (sfx && dns.toLowerCase().endsWith(`.${sfx}`)) {
      const trimmed = dns.slice(0, -(sfx.length + 1));
      if (trimmed && !trimmed.includes(".")) {
        return trimmed;
      }
    } else if (!sfx && dns.includes(".")) {
      const first = dns.split(".")[0]?.trim() ?? "";
      if (first) {
        return first;
      }
    } else if (!dns.includes(".")) {
      return dns;
    }
  }
  return (node.hostName ?? "").trim();
}

export interface SharedClientInfo {
  clientId: string;
  label: string;
  connected: boolean;
  createdAt: number;
  lastSeenAt: number;
}

export interface ActiveInviteStatus {
  uri: string;
  seq: number;
  createdAt: number;
  expiresAt: number;
}

export interface ClockStats {
  ticks: number;
  maxDriftMs: number;
  lastTickAt: number;
}

export interface WsServerDiagnostics {
  listening: boolean;
  port: number | null;
  lastError: string | null;
  lastReject: string | null;
  totalAccepted: number;
}

export interface SocksServerDiagnostics {
  totalConnections: number;
  activeConnections: number;
  lastError: string | null;
  lastErrorAt: number | null;
}

export type LocalNetworkPermissionState = "granted" | "prompt" | "denied" | "unknown";

export interface UdpBridgeDiagnostics {
  available: boolean;
  enabled: boolean;
  activeSockets: number;
  txPackets: number;
  rxPackets: number;
  txDropped: number;
  rxDropped: number;
  txErrors: number;
  rebinds: number;
  localNetworkPermission?: LocalNetworkPermissionState;
  lastError: string | null;
}

export const ADMIN_PROTOCOL_VERSION = 2;
export const MIN_SUPPORTED_IWA_PROTOCOL_VERSION = 1;
export const MIN_SUPPORTED_EXTENSION_PROTOCOL_VERSION = 1;

export type AdminCapability = "sshRelay.portOverride" | "sshRelay.syncedDefaultPort";

export const IWA_ADMIN_CAPABILITIES: readonly AdminCapability[] = [
  "sshRelay.portOverride",
  "sshRelay.syncedDefaultPort",
];

export const EXTENSION_ADMIN_CAPABILITIES: readonly AdminCapability[] = [
  "sshRelay.portOverride",
  "sshRelay.syncedDefaultPort",
];

export type ProtocolIncompatibleAction = "update_extension" | "update_iwa";

export interface ProtocolIncompatibility {
  source: "iwa" | "extension";
  action: ProtocolIncompatibleAction;
  reason: string;
  iwaVersion?: string;
  extensionVersion?: string;
  iwaProtocolVersion: number;
  extensionProtocolVersion: number;
  minRequiredProtocolVersion: number;
}

export function evaluateAdminProtocolCompatibility(params: {
  iwaVersion?: string;
  extensionVersion?: string;
  iwaProtocolVersion: number;
  minExtensionProtocolVersion: number;
  extensionProtocolVersion: number;
  minIwaProtocolVersion: number;
  evaluator: "iwa" | "extension";
}): ProtocolIncompatibility | null {
  const iwaVerLabel = params.iwaVersion ? `v${params.iwaVersion}` : "installed version";
  const extVerLabel = params.extensionVersion ? `v${params.extensionVersion}` : "installed version";
  if (params.iwaProtocolVersion < params.minIwaProtocolVersion) {
    return {
      source: params.evaluator,
      action: "update_iwa",
      reason: `TsProxy extension (${extVerLabel}) requires a newer TsProxy IWA (protocol v${params.minIwaProtocolVersion}+, running v${params.iwaProtocolVersion}). Update the TsProxy IWA and restart it.`,
      iwaVersion: params.iwaVersion,
      extensionVersion: params.extensionVersion,
      iwaProtocolVersion: params.iwaProtocolVersion,
      extensionProtocolVersion: params.extensionProtocolVersion,
      minRequiredProtocolVersion: params.minIwaProtocolVersion,
    };
  }
  if (params.extensionProtocolVersion < params.minExtensionProtocolVersion) {
    return {
      source: params.evaluator,
      action: "update_extension",
      reason: `TsProxy IWA (${iwaVerLabel}) requires a newer TsProxy extension (protocol v${params.minExtensionProtocolVersion}+, connected v${params.extensionProtocolVersion}). Update the TsProxy Chrome extension.`,
      iwaVersion: params.iwaVersion,
      extensionVersion: params.extensionVersion,
      iwaProtocolVersion: params.iwaProtocolVersion,
      extensionProtocolVersion: params.extensionProtocolVersion,
      minRequiredProtocolVersion: params.minExtensionProtocolVersion,
    };
  }
  return null;
}

export function hasAdminCapability(
  status: Pick<EngineStatus, "capabilities" | "sshRelayConfig"> | null | undefined,
  capability: AdminCapability
): boolean {
  if (!status) return false;
  if (Array.isArray(status.capabilities)) {
    return status.capabilities.includes(capability);
  }
  if (
    capability === "sshRelay.portOverride" &&
    status.sshRelayConfig &&
    (status.sshRelayConfig.defaultPort !== undefined ||
      status.sshRelayConfig.customPort !== undefined)
  ) {
    return true;
  }
  return false;
}

export interface EngineStatus {
  instanceId: string;
  label: string;
  appVersion?: string;
  protocolVersion?: number;
  capabilities?: AdminCapability[];
  tailscaleVersion?: string;
  engineMode: "tailscale";
  backendState: "Stopped" | "NeedsLogin" | "Starting" | "Running" | "Error";
  networkOffline?: boolean;
  controlUrl: string;
  magicDnsSuffix: string;
  searchDomains: string[];
  splitDnsDomains?: string[];
  derpHosts: string[];
  socksPort: number | null;
  controlPort: number | null;
  selfNode: PeerInfo | null;
  peers: PeerInfo[];
  acceptedSubnets: string[];
  activeExitNode: { id: string; label: string } | null;
  prefs: TailscalePrefs;
  tailnetName?: string;
  healthWarnings?: string[];
  browseToUrl?: string | null;
  errorMessage?: string | null;
  clockStats?: ClockStats;
  wsDiag?: WsServerDiagnostics;
  socksDiag?: SocksServerDiagnostics;
  udpDiag?: UdpBridgeDiagnostics;
  sshRelayConfig?: SshRelayConfig;
  sshRelayDiag?: SshRelayDiagnostics;
  effectiveProxyMode?: ProxyMode;
  sharedClients?: SharedClientInfo[];
  pendingInvite?: ActiveInviteStatus | null;
}

export type CombinedConflictKind =
  | "magic_dns_suffix"
  | "search_domain"
  | "peer_ip"
  | "subnet_overlap"
  | "short_hostname";

export interface CombinedConflict {
  kind: CombinedConflictKind;
  value: string;
  engines: { id: string; label: string }[];
}

export type AdminRpcRequest =
  | { reqId: string; method: "engine.up" }
  | { reqId: string; method: "engine.down" }
  | { reqId: string; method: "engine.login"; params?: { authKey?: string } }
  | { reqId: string; method: "engine.logout" }
  | { reqId: string; method: "engine.setPrefs"; params: Partial<TailscalePrefs> }
  | { reqId: string; method: "engine.setLabel"; params: { label: string } }
  | { reqId: string; method: "engine.ping"; params: { peerId: string } }
  | { reqId: string; method: "engine.refreshNetwork"; params?: { reason?: string; forceReset?: boolean } }
  | { reqId: string; method: "engine.revokeClient"; params: { clientId: string } }
  | { reqId: string; method: "engine.revokeAllClients" }
  | { reqId: string; method: "engine.createInvite" }
  | { reqId: string; method: "engine.getStatus" }
  | { reqId: string; method: "engine.requestLocalNetworkPermission" }
  | {
      reqId: string;
      method: "sshRelay.setConfig";
      params: {
        enabled?: boolean;
        /** Local custom port override (32768-65535), or null to clear the override and revert to defaultPort. */
        port?: number | null;
        /** Synced default port from chrome.storage.sync (applied only before tailnet identity is derived). */
        syncedDefaultPort?: number;
      };
    }
  | { reqId: string; method: "proxy.syncMode"; params: { mode: ProxyMode; failClosed: boolean } }
  | { reqId: string; method: "control.ping" };

export type AdminPortInbound =
  | {
      type: "ANNOUNCE";
      status: EngineStatus;
      protocolVersion?: number;
      minExtensionProtocolVersion?: number;
      capabilities?: AdminCapability[];
    }
  | {
      type: "INCOMPATIBLE";
      reason: string;
      action: ProtocolIncompatibleAction;
      iwaVersion?: string;
      iwaProtocolVersion: number;
      minExtensionProtocolVersion: number;
    }
  | { type: "STATUS_UPDATE"; status: EngineStatus }
  | { type: "RPC_RESPONSE"; reqId: string; ok: true; result?: unknown }
  | { type: "RPC_RESPONSE"; reqId: string; ok: false; error: string }
  | { type: "HEARTBEAT"; ts: number }
  | { type: "SHUTTING_DOWN" };

export type AdminPortOutbound =
  | {
      type: "HELLO";
      appVersion: string;
      protocolVersion: number;
      minIwaProtocolVersion: number;
      capabilities?: AdminCapability[];
    }
  | { type: "RPC_REQUEST"; req: AdminRpcRequest }
  | { type: "HEARTBEAT_ACK"; ts: number };

export type WsHandshakeMessage =
  | { type: "hello"; v: 1; instanceId: string; serverNonce: string }
  | {
      type: "auth";
      instanceId: string;
      clientId: string;
      label: string;
      clientNonce: string;
      mac: string;
    }
  | {
      type: "pair";
      instanceId: string;
      inviteSeq: number;
      expiresAt: number;
      label: string;
      clientNonce: string;
      mac: string;
    }
  | { type: "auth_ok"; serverMac: string };

export type ReadonlyClientEvent =
  | { type: "pair.credentials"; clientId: string; clientSecret: string }
  | { type: "status.update"; status: EngineStatus }
  | { type: "control.pong"; ts: number }
  | { type: "error"; code: 403; message: string };

export type ReadonlyClientCommand = { type: "control.ping"; ts: number };

const VALID_BACKEND_STATES = new Set<EngineStatus["backendState"]>([
  "Stopped",
  "NeedsLogin",
  "Starting",
  "Running",
  "Error",
]);

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw);
}

function isStringArray(raw: unknown): raw is string[] {
  return Array.isArray(raw) && raw.every((item) => typeof item === "string");
}

function isValidPeerInfo(raw: unknown): raw is PeerInfo {
  if (!isPlainObject(raw)) return false;
  if (
    typeof raw.id !== "string" ||
    typeof raw.hostName !== "string" ||
    typeof raw.dnsName !== "string" ||
    typeof raw.os !== "string" ||
    typeof raw.online !== "boolean" ||
    typeof raw.exitNodeOption !== "boolean" ||
    typeof raw.exitNodeActive !== "boolean" ||
    !isStringArray(raw.tailscaleIps) ||
    !isStringArray(raw.primaryRoutes)
  ) {
    return false;
  }
  if (raw.tags !== undefined && !isStringArray(raw.tags)) return false;
  return true;
}

export function validateRemoteEngineStatus(
  raw: unknown,
  expectedInstanceId?: string
): EngineStatus | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.instanceId !== "string" || raw.instanceId.length === 0) return null;
  if (expectedInstanceId !== undefined && raw.instanceId !== expectedInstanceId) return null;
  if (typeof raw.label !== "string") return null;
  if (raw.engineMode !== "tailscale") return null;
  if (
    typeof raw.backendState !== "string" ||
    !VALID_BACKEND_STATES.has(raw.backendState as EngineStatus["backendState"])
  ) {
    return null;
  }
  if (typeof raw.controlUrl !== "string" || typeof raw.magicDnsSuffix !== "string") return null;
  if (raw.socksPort !== null && !isValidPort(raw.socksPort)) return null;
  if (raw.controlPort !== null && !isValidPort(raw.controlPort)) return null;

  if (
    !isStringArray(raw.searchDomains) ||
    !isStringArray(raw.derpHosts) ||
    !isStringArray(raw.acceptedSubnets)
  ) {
    return null;
  }
  if (raw.splitDnsDomains !== undefined && !isStringArray(raw.splitDnsDomains)) return null;
  if (raw.healthWarnings !== undefined && !isStringArray(raw.healthWarnings)) return null;

  if (raw.selfNode !== null && !isValidPeerInfo(raw.selfNode)) return null;
  if (!Array.isArray(raw.peers) || !raw.peers.every(isValidPeerInfo)) return null;

  if (raw.activeExitNode !== null) {
    if (
      !isPlainObject(raw.activeExitNode) ||
      typeof raw.activeExitNode.id !== "string" ||
      typeof raw.activeExitNode.label !== "string"
    ) {
      return null;
    }
  }

  if (!isPlainObject(raw.prefs)) return null;
  if (
    typeof raw.prefs.controlUrl !== "string" ||
    typeof raw.prefs.hostname !== "string" ||
    (raw.prefs.exitNodeId !== null && typeof raw.prefs.exitNodeId !== "string") ||
    typeof raw.prefs.allowLan !== "boolean" ||
    typeof raw.prefs.acceptDns !== "boolean" ||
    typeof raw.prefs.acceptRoutes !== "boolean"
  ) {
    return null;
  }
  if (raw.prefs.directUdp !== undefined && typeof raw.prefs.directUdp !== "boolean") return null;

  if (raw.networkOffline !== undefined && typeof raw.networkOffline !== "boolean") return null;
  if (raw.appVersion !== undefined && typeof raw.appVersion !== "string") return null;
  if (raw.tailscaleVersion !== undefined && typeof raw.tailscaleVersion !== "string") return null;
  if (raw.tailnetName !== undefined && typeof raw.tailnetName !== "string") return null;
  if (
    raw.errorMessage !== undefined &&
    raw.errorMessage !== null &&
    typeof raw.errorMessage !== "string"
  ) {
    return null;
  }

  return sanitizeStatusForReadonly(raw as unknown as EngineStatus);
}

export function sanitizeStatusForReadonly(status: EngineStatus): EngineStatus {
  const {
    sharedClients: _ignoredClients,
    pendingInvite: _ignoredInvite,
    browseToUrl: _ignoredUrl,
    sshRelayConfig: _ignoredSshCfg,
    sshRelayDiag: _ignoredSshDiag,
    effectiveProxyMode: _ignoredProxyMode,
    protocolVersion: _ignoredProtocolVersion,
    capabilities: _ignoredCapabilities,
    ...safe
  } = status;
  if (safe.socksDiag) {
    safe.socksDiag = { ...safe.socksDiag, lastError: null, lastErrorAt: null };
  }
  if (safe.wsDiag) {
    safe.wsDiag = { ...safe.wsDiag, lastReject: null };
  }
  return safe;
}
