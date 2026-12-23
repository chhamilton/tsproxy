export const DEFAULT_UPDATE_MANIFEST_URL: string;
export function isValidIwaBundleId(val: unknown): val is string;
export function isValidExtensionId(val: unknown): val is string;
export function isValidChromeVersion(val: unknown): val is string;
export function isValidHttpsUrl(val: unknown): val is string;
export function readAppVersion(rootDir: string): string;
export function loadBuildConfig(
  rootDir: string,
  envMode: "dev" | "prod",
  opts?: { requireExtensionId?: boolean; requireUpdateManifestUrl?: boolean }
): {
  iwaBundleId: string;
  iwaOrigin: string;
  extensionId: string;
  extensionPublicKey: string;
  updateManifestUrl: string;
};
