import { fromBase64Url, toBase64Url } from "./crypto.js";

export const RENDEZVOUS_SCHEME = "tsproxy://v2/";
export const LEGACY_RENDEZVOUS_SCHEME_V1 = "tsproxy://v1/";
export const MAX_RENDEZVOUS_URI_LENGTH = 4096;
export const INVITE_TTL_MS = 5 * 60 * 1000;
// Chromium Direct Sockets TCPServerSocket enforces localPort == 0 || localPort >= 32768.
// Use 61000-64999 above Linux's default 32768-60999 ephemeral port range.
export const CONTROL_PORT_MIN = 61000;
export const CONTROL_PORT_MAX = 64999;

const SAFE_INSTANCE_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
const RESERVED_INSTANCE_IDS = new Set(["__local__", "__proto__", "constructor", "prototype"]);

export interface RendezvousPayload {
  v: 2;
  id: string;
  seq: number;
  port: number;
  secret: string;
  exp: number;
  label: string;
}

export interface DecodeRendezvousOptions {
  nowMs?: number;
  ignoreExpiry?: boolean;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeRendezvousUri(payload: RendezvousPayload): string {
  validatePayload(payload);
  const jsonBytes = textEncoder.encode(JSON.stringify(payload));
  return `${RENDEZVOUS_SCHEME}${toBase64Url(jsonBytes)}`;
}

export function decodeRendezvousUri(
  rawUri: string,
  opts?: DecodeRendezvousOptions
): RendezvousPayload {
  const trimmed = rawUri.trim();
  if (trimmed.length > MAX_RENDEZVOUS_URI_LENGTH) {
    throw new Error(`Rendezvous URI exceeds maximum length (${MAX_RENDEZVOUS_URI_LENGTH})`);
  }
  if (trimmed.startsWith(LEGACY_RENDEZVOUS_SCHEME_V1)) {
    throw new Error(
      "Legacy tsproxy://v1/ key is no longer supported — generate a new key from the host profile."
    );
  }
  if (!trimmed.startsWith(RENDEZVOUS_SCHEME)) {
    throw new Error(`Rendezvous URI must start with ${RENDEZVOUS_SCHEME}`);
  }
  const encoded = trimmed.slice(RENDEZVOUS_SCHEME.length);
  if (!encoded) {
    throw new Error("Rendezvous URI payload is empty");
  }
  let parsed: unknown;
  try {
    const jsonBytes = fromBase64Url(encoded);
    parsed = JSON.parse(textDecoder.decode(jsonBytes));
  } catch (err) {
    throw new Error(`Malformed rendezvous URI payload: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Rendezvous payload must be a JSON object");
  }
  const candidate = parsed as Partial<RendezvousPayload>;
  validatePayload(candidate);
  if (!opts?.ignoreExpiry && (opts?.nowMs ?? Date.now()) > candidate.exp) {
    throw new Error("This key has expired — generate a new key from the host profile.");
  }
  return {
    v: 2,
    id: candidate.id,
    seq: candidate.seq,
    port: candidate.port,
    secret: candidate.secret,
    exp: candidate.exp,
    label: candidate.label,
  };
}

function validatePayload(
  candidate: Partial<RendezvousPayload>
): asserts candidate is RendezvousPayload {
  if (candidate.v !== 2) {
    throw new Error(`Unsupported rendezvous version: ${String(candidate.v)}`);
  }
  if (
    typeof candidate.id !== "string" ||
    !SAFE_INSTANCE_ID_RE.test(candidate.id) ||
    RESERVED_INSTANCE_IDS.has(candidate.id)
  ) {
    throw new Error("Invalid rendezvous instance id");
  }
  if (
    typeof candidate.seq !== "number" ||
    !Number.isSafeInteger(candidate.seq) ||
    candidate.seq < 1
  ) {
    throw new Error(`Invalid rendezvous invite sequence: ${String(candidate.seq)}`);
  }
  if (
    typeof candidate.port !== "number" ||
    !Number.isInteger(candidate.port) ||
    candidate.port < 32768 ||
    candidate.port > 65535
  ) {
    throw new Error(`Invalid rendezvous port: ${String(candidate.port)}`);
  }
  if (typeof candidate.secret !== "string") {
    throw new Error("Invalid rendezvous secret");
  }
  const secretBytes = fromBase64Url(candidate.secret);
  if (secretBytes.length !== 32) {
    throw new Error(`Invalid rendezvous secret length: expected 32 bytes, got ${secretBytes.length}`);
  }
  if (
    typeof candidate.exp !== "number" ||
    !Number.isInteger(candidate.exp) ||
    !Number.isFinite(candidate.exp) ||
    candidate.exp <= 0
  ) {
    throw new Error(`Invalid rendezvous expiration: ${String(candidate.exp)}`);
  }
  if (typeof candidate.label !== "string" || candidate.label.trim().length === 0 || candidate.label.length > 64) {
    throw new Error("Invalid rendezvous label");
  }
}
