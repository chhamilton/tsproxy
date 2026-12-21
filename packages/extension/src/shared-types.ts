import {
  AdminRpcRequest,
  CombinedConflict,
  EngineRole,
  EngineStatus,
  FailSafeMode,
  ProxyMode,
} from "@tsproxy/shared";

export interface ImportedEngineRecord {
  id: string;
  clientId: string;
  port: number;
  secret: string;
  label: string;
  addedAt: number;
  pendingInviteSeq?: number;
  pendingInviteExpiresAt?: number;
}

export interface FailClosedAlert {
  active: boolean;
  reason: string;
  targetMode: ProxyMode;
  at: number;
}

export interface ManagedEngineView {
  id: string;
  label: string;
  role: EngineRole;
  connected: boolean;
  authError: string | null;
  lastConnectError?: string | null;
  status: EngineStatus | null;
  port?: number;
  clientId?: string;
}

export type LocalIwaLaunchState = "idle" | "launching" | "not_installed";

export type ThemePreference = "system" | "light" | "dark";

export type ProxyControlStatus =
  | "controlled_by_this_extension"
  | "controllable_by_this_extension"
  | "controlled_by_other_extensions"
  | "not_controllable"
  | "unavailable";

export type PreflightSeverity = "ok" | "warn" | "error";

export interface EnvironmentPreflight {
  checkedAt: number;
  proxyApiAvailable: boolean;
  hasProxyPermission: boolean;
  hasLoopbackHostPermission: boolean;
  proxyLevelOfControl: ProxyControlStatus;
  proxyError: string | null;
  incognitoAccessAllowed: boolean;
  incognitoProxyBlocked: boolean;
  platformOs: string;
  chromeMajorVersion: number | null;
  iwaPlatformStatus: "supported" | "flags_required" | "unsupported";
  iwaPlatformNote: string;
  canControlProxy: boolean;
  proxyStatus: PreflightSeverity;
  proxyMessage: string;
}

export interface ExtensionStateSnapshot {
  proxyMode: ProxyMode;
  failSafeMode: FailSafeMode;
  activeEngineId: string | null;
  profileLabel: string;
  localIwaOrigin: string;
  localIwaWindowOpen: boolean;
  localIwaKnownInstalled: boolean;
  localIwaLaunchState: LocalIwaLaunchState;
  levelOfControl: string;
  preflight: EnvironmentPreflight;
  theme: ThemePreference;
  combinedConflicts: CombinedConflict[];
  failClosedAlert: FailClosedAlert | null;
  engines: ManagedEngineView[];
  lastError: string | null;
}

export type AdminRpcBody =
  | { method: "engine.up" }
  | { method: "engine.down" }
  | { method: "engine.login"; params?: { authKey?: string } }
  | { method: "engine.logout" }
  | { method: "engine.setPrefs"; params: Extract<AdminRpcRequest, { method: "engine.setPrefs" }>["params"] }
  | { method: "engine.setLabel"; params: { label: string } }
  | { method: "engine.ping"; params: { peerId: string } }
  | { method: "engine.refreshNetwork"; params?: { reason?: string; forceReset?: boolean } }
  | { method: "engine.revokeClient"; params: { clientId: string } }
  | { method: "engine.revokeAllClients" }
  | { method: "engine.createInvite" }
  | { method: "engine.getStatus" }
  | { method: "engine.minimize" }
  | { method: "sshRelay.setConfig"; params: Extract<AdminRpcRequest, { method: "sshRelay.setConfig" }>["params"] }
  | { method: "proxy.syncMode"; params: Extract<AdminRpcRequest, { method: "proxy.syncMode" }>["params"] }
  | { method: "control.ping" };

export type PopupCommand =
  | { type: "popup.getState" }
  | { type: "proxy.setMode"; mode: ProxyMode }
  | { type: "proxy.setFailSafeMode"; mode: FailSafeMode }
  | { type: "engine.selectActive"; engineId: string }
  | { type: "engine.launchLocal" }
  | { type: "engine.clearLaunchState" }
  | { type: "engine.minimizeLocal" }
  | { type: "engine.importRemote"; uri: string; customLabel?: string }
  | { type: "engine.removeRemote"; engineId: string }
  | { type: "engine.setProfileLabel"; label: string }
  | { type: "engine.adminRpc"; req: AdminRpcBody }
  | { type: "failClosed.recover"; action: "relaunch" | "default" | "direct" }
  | { type: "ui.setTheme"; theme: ThemePreference }
  | { type: "preflight.recheck" };
