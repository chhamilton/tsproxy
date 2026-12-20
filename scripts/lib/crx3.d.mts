export function readRsaPrivateKey(
  keyPath: string,
  explicitPassphrase?: string
): Promise<{
  privateKey: unknown;
  publicKeyDer: Buffer;
  publicKeyPem: string;
  crxId: Buffer;
  crxIdHex: string;
}>;
export function packCrx3Bytes(zipBytes: Uint8Array, privateKey: unknown): Buffer;
export function verifyCrx3Bytes(
  crxBytes: Uint8Array,
  expectedPublicKeyPem?: string
): {
  crxIdHex: string;
  publicKeyPem: string;
  zipByteLength: number;
  headerByteLength: number;
};
export function signZipToCrx3(opts: {
  zipPath: string;
  outputPath: string;
  keyPath: string;
  passphrase?: string;
}): Promise<{
  outputPath: string;
  byteLength: number;
  sha256: string;
  crxIdHex: string;
  publicKeyPem: string;
}>;
