import { FailSafeMode, ProxyMode } from "@tsproxy/shared";
import { ImportedEngineRecord, ThemePreference } from "../shared-types.js";

export const RESERVED_ENGINE_KEYS = new Set(["__local__", "__proto__", "constructor", "prototype"]);
export const VALID_PROXY_MODES = new Set<ProxyMode>([
  "default",
  "direct",
  "tailnet",
  "combined",
  "exit_node",
]);
export const VALID_FAIL_SAFE_MODES = new Set<FailSafeMode>(["fail_closed", "fail_open"]);
export const VALID_THEMES = new Set<ThemePreference>(["system", "light", "dark"]);
export const VALID_RECOVER_ACTIONS = new Set(["relaunch", "start", "default", "direct"]);

export function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export interface PersistedExtensionConfig {
  proxyMode: ProxyMode;
  failSafeMode: FailSafeMode;
  theme: ThemePreference;
  activeEngineId: string | null;
  localEngineId: string | null;
  localEngineLabel: string;
  localEngineDesiredRunning: boolean;
  profileLabel: string;
  remoteEngines: Record<string, ImportedEngineRecord>;
}

export const DEFAULT_CONFIG: PersistedExtensionConfig = {
  proxyMode: "default",
  failSafeMode: "fail_closed",
  theme: "system",
  activeEngineId: null,
  localEngineId: null,
  localEngineLabel: "Local Engine",
  localEngineDesiredRunning: false,
  profileLabel: "Secondary Profile",
  remoteEngines: {},
};

export function sanitizePersistedConfig(raw: unknown): PersistedExtensionConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_CONFIG, remoteEngines: {} };
  }
  const storedCfg = raw as Partial<PersistedExtensionConfig>;
  const sanitizedRemote: Record<string, ImportedEngineRecord> = {};
  if (storedCfg.remoteEngines && typeof storedCfg.remoteEngines === "object") {
    for (const key of Object.keys(storedCfg.remoteEngines)) {
      if (RESERVED_ENGINE_KEYS.has(key)) continue;
      const val = storedCfg.remoteEngines[key];
      if (val && typeof val === "object" && !Array.isArray(val) && val.id === key) {
        sanitizedRemote[key] = val;
      }
    }
  }
  return {
    ...DEFAULT_CONFIG,
    ...storedCfg,
    remoteEngines: sanitizedRemote,
  };
}

export function persistSessionKey(key: string, value: unknown): void {
  const session = typeof chrome !== "undefined" ? chrome.storage?.session : undefined;
  if (!session) return;
  try {
    const p =
      value === null || value === undefined
        ? session.remove?.([key])
        : session.set?.({ [key]: value });
    if (p && typeof p.catch === "function") {
      void p.catch(() => {});
    }
  } catch {
    // Ignore storage errors in restricted/mock environments
  }
}
