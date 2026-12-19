const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const DIR_CLIENT_TO_SERVER = 0x01;
export const DIR_SERVER_TO_CLIENT = 0x02;

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function randomIdHex(byteLength = 16): string {
  const bytes = randomBytes(byteLength);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new Error("Invalid base64url characters");
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function concatLengthPrefixed(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += 4 + part.length;
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const part of parts) {
    view.setUint32(offset, part.length, false);
    offset += 4;
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function computeHandshakeMac(
  secretBytes: Uint8Array,
  contextLabel: string,
  clientNonce: Uint8Array,
  serverNonce: Uint8Array,
  instanceId: string,
  clientId: string
): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    toArrayBuffer(secretBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const transcript = concatLengthPrefixed([
    textEncoder.encode(contextLabel),
    clientNonce,
    serverNonce,
    textEncoder.encode(instanceId),
    textEncoder.encode(clientId),
  ]);
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, toArrayBuffer(transcript));
  return new Uint8Array(sig);
}

export async function verifyHandshakeMac(
  secretBytes: Uint8Array,
  contextLabel: string,
  clientNonce: Uint8Array,
  serverNonce: Uint8Array,
  instanceId: string,
  clientId: string,
  candidateMac: Uint8Array
): Promise<boolean> {
  const expected = await computeHandshakeMac(
    secretBytes,
    contextLabel,
    clientNonce,
    serverNonce,
    instanceId,
    clientId
  );
  return constantTimeEqual(expected, candidateMac);
}

// Future improvement: layer an ephemeral ML-KEM (or hybrid P-384 + ML-KEM) key exchange
// into the initial pairing handshake (authenticated by the invite HMAC below) so newly
// minted clientSecrets gain forward secrecy even if a passive localhost observer later
// recovers the invite URI. Avoid bare 256-bit curves (P-256 / X25519).
export async function computePairHandshakeMac(
  secretBytes: Uint8Array,
  contextLabel: string,
  clientNonce: Uint8Array,
  serverNonce: Uint8Array,
  instanceId: string,
  inviteSeq: number,
  expiresAt: number
): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    toArrayBuffer(secretBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const transcript = concatLengthPrefixed([
    textEncoder.encode(contextLabel),
    clientNonce,
    serverNonce,
    textEncoder.encode(instanceId),
    textEncoder.encode(String(inviteSeq)),
    textEncoder.encode(String(expiresAt)),
  ]);
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, toArrayBuffer(transcript));
  return new Uint8Array(sig);
}

export async function verifyPairHandshakeMac(
  secretBytes: Uint8Array,
  contextLabel: string,
  clientNonce: Uint8Array,
  serverNonce: Uint8Array,
  instanceId: string,
  inviteSeq: number,
  expiresAt: number,
  candidateMac: Uint8Array
): Promise<boolean> {
  const expected = await computePairHandshakeMac(
    secretBytes,
    contextLabel,
    clientNonce,
    serverNonce,
    instanceId,
    inviteSeq,
    expiresAt
  );
  return constantTimeEqual(expected, candidateMac);
}

export interface SessionKeys {
  c2sKey: CryptoKey;
  s2cKey: CryptoKey;
}

// Note: Pairing currently derives session keys directly from the single-use invite PSK.
// Future improvement: mix in an ephemeral ML-KEM (or hybrid P-384 + ML-KEM) shared secret
// during pairing for forward secrecy. Avoid bare 256-bit curves (P-256 / X25519).
export async function deriveSessionKeys(
  secretBytes: Uint8Array,
  clientNonce: Uint8Array,
  serverNonce: Uint8Array
): Promise<SessionKeys> {
  const baseKey = await globalThis.crypto.subtle.importKey(
    "raw",
    toArrayBuffer(secretBytes),
    "HKDF",
    false,
    ["deriveKey"]
  );

  const salt = new Uint8Array(clientNonce.length + serverNonce.length);
  salt.set(clientNonce, 0);
  salt.set(serverNonce, clientNonce.length);
  const saltBuf = toArrayBuffer(salt);

  const [c2sKey, s2cKey] = await Promise.all([
    globalThis.crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: saltBuf,
        info: toArrayBuffer(textEncoder.encode("tsproxy-v1-c2s")),
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    ),
    globalThis.crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: saltBuf,
        info: toArrayBuffer(textEncoder.encode("tsproxy-v1-s2c")),
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    ),
  ]);

  return { c2sKey, s2cKey };
}

function buildIvAndAad(directionByte: number, seq: number): { iv: Uint8Array; aad: Uint8Array } {
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff) {
    throw new RangeError(`Sequence out of uint32 range: ${seq}`);
  }
  const iv = new Uint8Array(12);
  iv[0] = directionByte & 0xff;
  const ivView = new DataView(iv.buffer);
  ivView.setUint32(8, seq, false);

  const aad = new Uint8Array(5);
  aad[0] = directionByte & 0xff;
  new DataView(aad.buffer).setUint32(1, seq, false);
  return { iv, aad };
}

export async function encryptJsonFrame(
  key: CryptoKey,
  directionByte: number,
  seq: number,
  payload: unknown
): Promise<Uint8Array> {
  const { iv, aad } = buildIvAndAad(directionByte, seq);
  const plaintext = textEncoder.encode(JSON.stringify(payload));
  const ciphertext = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(aad),
      },
      key,
      toArrayBuffer(plaintext)
    )
  );

  const frame = new Uint8Array(4 + ciphertext.length);
  new DataView(frame.buffer).setUint32(0, seq, false);
  frame.set(ciphertext, 4);
  return frame;
}

export async function decryptJsonFrame<T = unknown>(
  key: CryptoKey,
  directionByte: number,
  expectedSeq: number,
  frameBytes: Uint8Array
): Promise<T> {
  if (frameBytes.length < 4 + 16) {
    throw new Error("Encrypted frame too short");
  }
  const seq = new DataView(frameBytes.buffer, frameBytes.byteOffset, 4).getUint32(0, false);
  if (seq !== expectedSeq) {
    throw new Error(`Unexpected frame sequence: got ${seq}, expected ${expectedSeq}`);
  }
  const { iv, aad } = buildIvAndAad(directionByte, seq);
  const ciphertext = frameBytes.subarray(4);
  const plaintext = await globalThis.crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(aad),
    },
    key,
    toArrayBuffer(ciphertext)
  );
  return JSON.parse(textDecoder.decode(plaintext)) as T;
}
