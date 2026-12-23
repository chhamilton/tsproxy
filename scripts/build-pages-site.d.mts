export const GOOGLE_SITE_VERIFICATION: string;
export interface SwbnReleaseEntry {
  tagName: string;
  version: string;
  publishedAt: string | null;
  htmlUrl: string;
  swbnName: string;
  swbnDownloadUrl: string;
  sumsDownloadUrl: string | null;
}
export interface UpdateManifest {
  versions: Array<{ version: string; src: string; channels?: string[] }>;
}
export function compareChromeVersions(a: string, b: string): number;
export function extractSwbnReleases(releases: unknown[]): SwbnReleaseEntry[];
export function buildUpdateManifest(
  swbnReleases: SwbnReleaseEntry[],
  baseUrl: string
): UpdateManifest;
export function renderLandingHtml(opts: {
  repo: string;
  prodConfig?: { extensionId?: string; iwaBundleId?: string; iwaOrigin?: string } | null;
  latestRelease?: SwbnReleaseEntry | null;
}): string;
export function renderIwaHtml(opts: {
  repo: string;
  baseUrl: string;
  manifestUrl: string;
  prodConfig?: { extensionId?: string; iwaBundleId?: string; iwaOrigin?: string } | null;
  latestRelease?: SwbnReleaseEntry | null;
  manifest: UpdateManifest;
}): string;
export function renderPrivacyHtml(opts: { repo: string }): string;
export function buildPagesSite(opts: {
  rootDir?: string;
  outDir: string;
  repo: string;
  baseUrl?: string;
  releases: unknown[];
  skipDownload?: boolean;
  downloadAsset?: (url: string, destPath: string) => Promise<void>;
}): Promise<{
  outDir: string;
  manifestUrl: string;
  manifest: UpdateManifest;
  latestRelease: SwbnReleaseEntry | null;
  swbnReleases: SwbnReleaseEntry[];
  copiedAssets: string[];
}>;
