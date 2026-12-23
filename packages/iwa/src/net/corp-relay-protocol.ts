import {
  MAX_HTTP_HEADER_BYTES,
  parseHttpRequestHead,
  validateWsUpgradeHeaders,
} from "./ws-framing.js";

export const CORP_RELAY_TAG_CONNECT_SUCCESS = 1;
export const CORP_RELAY_TAG_DATA = 4;
export const CORP_RELAY_TAG_ACK = 7;
export const CORP_RELAY_MAX_DATA_CHUNK = 16 * 1024;

const XSSI_PREFIX = ")]}'\n";

const textEncoder = new TextEncoder();

export function encodeCorpV4ConnectSuccess(sid: string): Uint8Array {
  const sidBytes = textEncoder.encode(sid);
  const out = new Uint8Array(6 + sidBytes.length);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, CORP_RELAY_TAG_CONNECT_SUCCESS, false);
  dv.setUint32(2, sidBytes.length, false);
  out.set(sidBytes, 6);
  return out;
}

export function encodeCorpV4Data(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(6 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, CORP_RELAY_TAG_DATA, false);
  dv.setUint32(2, data.length, false);
  out.set(data, 6);
  return out;
}

export function encodeCorpV4Ack(ack: bigint): Uint8Array {
  const out = new Uint8Array(10);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, CORP_RELAY_TAG_ACK, false);
  dv.setBigUint64(2, ack, false);
  return out;
}

export type CorpV4ClientPacket =
  | { kind: "data"; data: Uint8Array }
  | { kind: "ack"; ack: bigint }
  | { kind: "unknown"; tag: number };

export function decodeCorpV4ClientPacket(
  buf: Uint8Array
): { status: "ok"; packet: CorpV4ClientPacket } | { status: "error"; reason: string } {
  if (buf.byteLength < 2) {
    return { status: "error", reason: "Corp-v4 packet shorter than 2 bytes" };
  }
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = dv.getUint16(0, false);

  if (tag === CORP_RELAY_TAG_DATA) {
    if (buf.byteLength < 6) {
      return { status: "error", reason: "Corp-v4 DATA packet truncated header" };
    }
    const len = dv.getUint32(2, false);
    if (6 + len !== buf.byteLength) {
      return {
        status: "error",
        reason: `Corp-v4 DATA length mismatch: header=${len} body=${buf.byteLength - 6}`,
      };
    }
    return {
      status: "ok",
      packet: { kind: "data", data: buf.subarray(6, 6 + len) },
    };
  }

  if (tag === CORP_RELAY_TAG_ACK) {
    if (buf.byteLength < 10) {
      return { status: "error", reason: "Corp-v4 ACK packet truncated" };
    }
    return {
      status: "ok",
      packet: { kind: "ack", ack: dv.getBigUint64(2, false) },
    };
  }

  return { status: "ok", packet: { kind: "unknown", tag } };
}

export type CorpRelayHttpParseResult =
  | { status: "need_more" }
  | { status: "reject"; httpStatus: number; reason: string; origin?: string }
  | { status: "options"; origin: string; bytesConsumed: number }
  | { status: "endpoint"; origin: string; bytesConsumed: number }
  | { status: "cookie"; origin: string; bytesConsumed: number }
  | {
      status: "ws_connect";
      origin: string;
      secWebSocketKey: string;
      host: string;
      port: number;
      dstUsername: string;
      bytesConsumed: number;
    };

export function parseCorpRelayHttpRequest(
  buf: Uint8Array,
  allowedHosts: readonly string[],
  allowedOrigins: readonly string[]
): CorpRelayHttpParseResult {
  const head = parseHttpRequestHead(buf, MAX_HTTP_HEADER_BYTES);
  if (head.status !== "ok") {
    return head;
  }
  const { method, target: rawTarget, headers, bytesConsumed } = head;

  const hostHdr = headers.get("host");
  if (!hostHdr || !allowedHosts.includes(hostHdr)) {
    return {
      status: "reject",
      httpStatus: 403,
      reason: `Unexpected Host header: ${hostHdr ?? "<missing>"}`,
    };
  }

  const origin = headers.get("origin");
  if (!origin || !allowedOrigins.includes(origin)) {
    return {
      status: "reject",
      httpStatus: 403,
      reason: `Forbidden Origin: ${origin ?? "<missing>"}`,
    };
  }

  if (!rawTarget.startsWith("/") || rawTarget.startsWith("//")) {
    return {
      status: "reject",
      httpStatus: 400,
      reason: "Request target must be origin-form",
      origin,
    };
  }

  let url: URL;
  try {
    url = new URL(rawTarget, `http://${hostHdr}`);
  } catch {
    return { status: "reject", httpStatus: 400, reason: "Malformed request target", origin };
  }

  const pathname = url.pathname;

  if (pathname === "/endpoint" || pathname === "/cookie") {
    if (method === "OPTIONS") {
      return { status: "options", origin, bytesConsumed };
    }
    if (method !== "GET") {
      return {
        status: "reject",
        httpStatus: 405,
        reason: `Method ${method} not allowed for ${pathname}`,
        origin,
      };
    }
    return {
      status: pathname === "/endpoint" ? "endpoint" : "cookie",
      origin,
      bytesConsumed,
    };
  }

  if (pathname === "/v4/reconnect") {
    return {
      status: "reject",
      httpStatus: 410,
      reason: "Session reconnect is not supported by TsProxy Corp Relay v4",
      origin,
    };
  }

  if (pathname !== "/v4/connect") {
    return {
      status: "reject",
      httpStatus: 404,
      reason: `Unknown relay path: ${pathname}`,
      origin,
    };
  }

  if (method !== "GET") {
    return {
      status: "reject",
      httpStatus: 405,
      reason: `Method ${method} not allowed for /v4/connect`,
      origin,
    };
  }

  const wsCheck = validateWsUpgradeHeaders(headers);
  if (!wsCheck.ok) {
    return {
      status: "reject",
      httpStatus: 400,
      reason: wsCheck.reason,
      origin,
    };
  }
  const wsKey = wsCheck.secWebSocketKey;

  const protoTokens = (headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!protoTokens.includes("ssh")) {
    return {
      status: "reject",
      httpStatus: 400,
      reason: "Missing required Sec-WebSocket-Protocol: ssh",
      origin,
    };
  }

  const targetHost = (url.searchParams.get("host") ?? "").trim();
  const portStr = (url.searchParams.get("port") ?? "").trim();
  if (!targetHost) {
    return { status: "reject", httpStatus: 400, reason: "Missing host query parameter", origin };
  }
  if (!/^\d+$/.test(portStr)) {
    return { status: "reject", httpStatus: 400, reason: "Invalid port query parameter", origin };
  }
  const targetPort = Number(portStr);
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    return { status: "reject", httpStatus: 400, reason: `Out-of-range port: ${portStr}`, origin };
  }

  return {
    status: "ws_connect",
    origin,
    secWebSocketKey: wsKey,
    host: targetHost,
    port: targetPort,
    dstUsername: url.searchParams.get("dstUsername") ?? "",
    bytesConsumed,
  };
}

export function buildCorpRelayJsonResponse(origin: string, endpoint: string): Uint8Array {
  const body = `${XSSI_PREFIX}${JSON.stringify({ endpoint })}`;
  const bodyBytes = textEncoder.encode(body);
  const headers = [
    "HTTP/1.1 200 OK",
    "Content-Type: application/json; charset=utf-8",
    `Access-Control-Allow-Origin: ${origin}`,
    "Access-Control-Allow-Credentials: true",
    "Vary: Origin",
    "Cache-Control: no-store",
    `Content-Length: ${bodyBytes.byteLength}`,
    "Connection: close",
    "",
    "",
  ].join("\r\n");
  const headerBytes = textEncoder.encode(headers);
  const out = new Uint8Array(headerBytes.byteLength + bodyBytes.byteLength);
  out.set(headerBytes, 0);
  out.set(bodyBytes, headerBytes.byteLength);
  return out;
}
