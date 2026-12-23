export const IWA_CSP: string;

export function validateUnsignedBundle(
  unsignedBytes: Uint8Array,
  expectedOriginWithSlash: string,
  opts?: { expectedVersion?: string; expectedUpdateManifestUrl?: string }
): {
  urls: string[];
  manifestVersion: string;
  updateManifestUrl: string;
};
export function readPrivateKeyFromPem(
  keyPath: string,
  explicitPassphrase?: string
): Promise<{
  privateKey: unknown;
  bundleIdStr: string;
  baseOriginWithSlash: string;
}>;
export function signAndVerifyBundle(
  unsignedBytes: Uint8Array,
  privateKey: unknown,
  bundleIdStr: string,
  outputPath: string
): Promise<{
  signedBytes: Uint8Array;
  sha256: string;
}>;
export function signUnsignedWbn(opts: {
  inputPath: string;
  outputPath: string;
  keyPath?: string;
  passphrase?: string;
  parsedKey?: {
    privateKey: unknown;
    bundleIdStr: string;
    baseOriginWithSlash: string;
  };
  expectedVersion?: string;
  expectedUpdateManifestUrl?: string;
}): Promise<{
  outputPath: string;
  bundleIdStr: string;
  byteLength: number;
  sha256: string;
  exchangeCount: number;
  manifestVersion: string;
  updateManifestUrl: string;
}>;
