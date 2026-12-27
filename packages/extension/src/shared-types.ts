import {
  AdminRpcRequest,
  CombinedConflict,
  EngineRole,
  EngineStatus,
  FailSafeMode,
  ProtocolIncompatibility,
  ProxyMode,
} from "@tsproxy/shared";

export interface VersionSkewInfo {
  extensionVersion: string;
  iwaVersion: string;
}

export interface ImportedEngineRecord {
  id: string;
  clientId: string;
  port: number;
  secret: string;
  label: string;
  addedAt: number;
  pendingInviteSeq?: number;
  pendingInviteExpiresAt?: number;
  authError?: string;
}

export interface FailClosedAlert {
  active: boolean;
  reason: string;
  targetMode: ProxyMode;
  at: number;
}

export interface LocalAutoRestartState {
  status: "scheduled" | "relaunching" | "exhausted";
  attempt: number;
  maxAttempts: number;
  retryAt: number | null;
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
  localIwaKnownInstalled: boolean;
  localIwaLaunchState: LocalIwaLaunchState;
  preflight: EnvironmentPreflight;
  theme: ThemePreference;
  combinedConflicts: CombinedConflict[];
  failClosedAlert: FailClosedAlert | null;
  localAutoRestart: LocalAutoRestartState | null;
  localProtocolIncompatibility?: ProtocolIncompatibility | null;
  versionSkew?: VersionSkewInfo | null;
  engines: ManagedEngineView[];
  lastError: string | null;
}

type OmitReqId<T> = T extends { reqId: string } ? Omit<T, "reqId"> : never;
export type AdminRpcBody = OmitReqId<AdminRpcRequest>;

export type PopupCommand =
  | { type: "popup.getState" }
  | { type: "proxy.setMode"; mode: ProxyMode }
  | { type: "proxy.setFailSafeMode"; mode: FailSafeMode }
  | { type: "engine.selectActive"; engineId: string }
  | { type: "engine.launchLocal" }
  | { type: "engine.focusLocal"; requestLocalNetworkPermission?: boolean }
  | { type: "engine.clearLaunchState" }
  | { type: "engine.minimizeLocal" }
  | { type: "engine.importRemote"; uri: string; customLabel?: string }
  | { type: "engine.removeRemote"; engineId: string }
  | { type: "engine.setProfileLabel"; label: string }
  | { type: "engine.adminRpc"; req: AdminRpcBody }
  | { type: "failClosed.recover"; action: "relaunch" | "start" | "default" | "direct" }
  | { type: "ui.setTheme"; theme: ThemePreference }
  | { type: "ui.clearError" }
  | { type: "preflight.recheck" };
