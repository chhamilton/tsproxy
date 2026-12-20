import { EnvironmentPreflight, PreflightSeverity, ProxyControlStatus } from "../shared-types.js";

export const MIN_IWA_CHROME_VERSION = 116;

export interface RawPreflightProbe {
  checkedAt?: number;
  proxyApiAvailable: boolean;
  hasProxyPermission: boolean;
  hasLoopbackHostPermission: boolean;
  proxyLevelOfControl: ProxyControlStatus;
  proxyError: string | null;
  incognitoAccessAllowed: boolean;
  incognitoLevelOfControl: ProxyControlStatus | null;
  platformOs: string;
  chromeMajorVersion: number | null;
}

export function parseChromeMajorVersion(userAgent: string): number | null {
  const m = userAgent.match(/Chrom(?:e|ium)\/(\d+)\./);
  if (!m) return null;
  const parsed = Number.parseInt(m[1]!, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function createInitialPreflight(): EnvironmentPreflight {
  return evaluatePreflight({
    checkedAt: 0,
    proxyApiAvailable: false,
    hasProxyPermission: false,
    hasLoopbackHostPermission: false,
    proxyLevelOfControl: "unavailable",
    proxyError: "Checking browser proxy permissions…",
    incognitoAccessAllowed: false,
    incognitoLevelOfControl: null,
    platformOs: "unknown",
    chromeMajorVersion: null,
  });
}

export function evaluatePreflight(raw: RawPreflightProbe): EnvironmentPreflight {
  const incognitoProxyBlocked =
    raw.incognitoAccessAllowed &&
    (raw.incognitoLevelOfControl === "not_controllable" ||
      raw.incognitoLevelOfControl === "controlled_by_other_extensions" ||
      raw.incognitoLevelOfControl === "unavailable");

  let canControlProxy = false;
  let proxyStatus: PreflightSeverity = "error";
  let proxyMessage = "";

  if (!raw.proxyApiAvailable || !raw.hasProxyPermission || raw.proxyLevelOfControl === "unavailable") {
    canControlProxy = false;
    proxyStatus = "error";
    proxyMessage =
      raw.proxyError ?? "Browser proxy API or 'proxy' permission is unavailable.";
  } else if (raw.proxyLevelOfControl === "not_controllable") {
    canControlProxy = false;
    proxyStatus = "error";
    proxyMessage =
      "Locked by enterprise policy (ProxySettings/ProxyMode). Extensions cannot modify proxy settings in this profile.";
  } else if (raw.proxyLevelOfControl === "controlled_by_other_extensions") {
    canControlProxy = false;
    proxyStatus = "warn";
    proxyMessage =
      "Overridden by another proxy extension with higher precedence. Reload TsProxy in chrome://extensions or disable the competing extension.";
  } else {
    canControlProxy = true;
    if (!raw.hasLoopbackHostPermission) {
      proxyStatus = "warn";
      proxyMessage =
        "Proxy control available, but http://127.0.0.1/* host permission is missing (cross-profile sharing may fail).";
    } else if (incognitoProxyBlocked) {
      proxyStatus = "warn";
      proxyMessage =
        "Regular windows controllable, but Incognito proxy is locked or overridden.";
    } else {
      proxyStatus = "ok";
      proxyMessage =
        raw.proxyLevelOfControl === "controlled_by_this_extension"
          ? "Active (controlled by TsProxy)"
          : "Ready (controllable by TsProxy)";
    }
  }

  let iwaPlatformStatus: EnvironmentPreflight["iwaPlatformStatus"];
  let iwaPlatformNote: string;

  if (raw.chromeMajorVersion !== null && raw.chromeMajorVersion < MIN_IWA_CHROME_VERSION) {
    iwaPlatformStatus = "unsupported";
    iwaPlatformNote = `Chrome ${raw.chromeMajorVersion} is below the minimum version (${MIN_IWA_CHROME_VERSION}) required for Isolated Web Apps.`;
  } else if (raw.platformOs === "android" || raw.platformOs === "openbsd") {
    iwaPlatformStatus = "unsupported";
    iwaPlatformNote = `Isolated Web Apps are not supported on ${raw.platformOs}.`;
  } else if (raw.platformOs === "cros") {
    iwaPlatformStatus = "supported";
    iwaPlatformNote =
      "ChromeOS supports IWAs via chrome://iwa-dev (or chrome://web-app-internals on older Chrome). Extensions cannot read IWA enterprise policy (IsolatedWebAppUserInstallationEnabled / IsolatedWebAppsDeveloperModeAllowed) — verify in chrome://policy if install is blocked.";
  } else {
    iwaPlatformStatus = "flags_required";
    iwaPlatformNote = `Desktop Chrome (${raw.platformOs}) requires #enable-isolated-web-apps in chrome://flags and enabling Developer mode in chrome://iwa-dev (older Chrome also requires #enable-isolated-web-app-dev-mode in chrome://flags). Extensions cannot read IWA enterprise policy — verify in chrome://policy.`;
  }

  return {
    checkedAt: raw.checkedAt ?? Date.now(),
    proxyApiAvailable: raw.proxyApiAvailable,
    hasProxyPermission: raw.hasProxyPermission,
    hasLoopbackHostPermission: raw.hasLoopbackHostPermission,
    proxyLevelOfControl: raw.proxyLevelOfControl,
    proxyError: raw.proxyError,
    incognitoAccessAllowed: raw.incognitoAccessAllowed,
    incognitoProxyBlocked,
    platformOs: raw.platformOs,
    chromeMajorVersion: raw.chromeMajorVersion,
    iwaPlatformStatus,
    iwaPlatformNote,
    canControlProxy,
    proxyStatus,
    proxyMessage,
  };
}

function normalizeLevelOfControl(value: string | undefined): ProxyControlStatus {
  switch (value) {
    case "controlled_by_this_extension":
    case "controllable_by_this_extension":
    case "controlled_by_other_extensions":
    case "not_controllable":
      return value;
    default:
      return "unavailable";
  }
}

function permissionsContains(query: chrome.permissions.Permissions): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      chrome.permissions.contains(query, (granted) => {
        if (chrome.runtime.lastError) {
          resolve(false);
        } else {
          resolve(Boolean(granted));
        }
      });
    } catch {
      resolve(false);
    }
  });
}

function getProxyLevel(incognito: boolean): Promise<{ level: ProxyControlStatus; error: string | null }> {
  return new Promise((resolve) => {
    try {
      chrome.proxy.settings.get({ incognito }, (details) => {
        if (chrome.runtime.lastError) {
          resolve({
            level: "unavailable",
            error: chrome.runtime.lastError.message ?? "chrome.proxy.settings.get failed",
          });
        } else {
          resolve({
            level: normalizeLevelOfControl(details?.levelOfControl),
            error: null,
          });
        }
      });
    } catch (err) {
      resolve({
        level: "unavailable",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

function getIncognitoAllowed(): Promise<boolean> {
  if (typeof chrome.extension?.isAllowedIncognitoAccess !== "function") {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    try {
      chrome.extension.isAllowedIncognitoAccess((allowed) => {
        if (chrome.runtime.lastError) {
          resolve(false);
        } else {
          resolve(Boolean(allowed));
        }
      });
    } catch {
      resolve(false);
    }
  });
}

function getPlatformOs(): Promise<string> {
  if (typeof chrome.runtime?.getPlatformInfo !== "function") {
    return Promise.resolve("unknown");
  }
  return new Promise((resolve) => {
    try {
      chrome.runtime.getPlatformInfo((info) => {
        if (chrome.runtime.lastError || !info?.os) {
          resolve("unknown");
        } else {
          resolve(info.os);
        }
      });
    } catch {
      resolve("unknown");
    }
  });
}

export async function probeEnvironmentPreflight(): Promise<EnvironmentPreflight> {
  const proxyApiAvailable = typeof chrome.proxy?.settings?.get === "function";
  const canCheckPermissions = typeof chrome.permissions?.contains === "function";

  const [hasProxyPermission, hasLoopbackHostPermission, incognitoAccessAllowed, platformOs] =
    await Promise.all([
      canCheckPermissions ? permissionsContains({ permissions: ["proxy"] }) : Promise.resolve(false),
      canCheckPermissions
        ? permissionsContains({ origins: ["http://127.0.0.1/*"] })
        : Promise.resolve(false),
      getIncognitoAllowed(),
      getPlatformOs(),
    ]);

  let proxyLevelOfControl: ProxyControlStatus = "unavailable";
  let proxyError: string | null = null;
  let incognitoLevelOfControl: ProxyControlStatus | null = null;

  if (!proxyApiAvailable) {
    proxyError = "chrome.proxy.settings API is unavailable in this browser.";
  } else if (!hasProxyPermission) {
    proxyError = "The 'proxy' permission is not granted to TsProxy.";
  } else {
    const regular = await getProxyLevel(false);
    proxyLevelOfControl = regular.level;
    proxyError = regular.error;

    if (incognitoAccessAllowed) {
      const inc = await getProxyLevel(true);
      incognitoLevelOfControl = inc.level;
    }
  }

  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  return evaluatePreflight({
    checkedAt: Date.now(),
    proxyApiAvailable,
    hasProxyPermission,
    hasLoopbackHostPermission,
    proxyLevelOfControl,
    proxyError,
    incognitoAccessAllowed,
    incognitoLevelOfControl,
    platformOs,
    chromeMajorVersion: parseChromeMajorVersion(ua),
  });
}
