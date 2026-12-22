import { BufferedStreamReader } from "./buffered-reader.js";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const MAX_HTTP_HEADER_BYTES = 16 * 1024;
export const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_WS_FRAGMENTS = 1024;
export const WS_MAX_HEADER_OVERHEAD = 14;

const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const SINGLE_VALUE_HTTP_HEADERS = new Set([
  "host",
  "origin",
  "sec-websocket-key",
  "sec-websocket-version",
  "upgrade",
  "content-length",
]);

export const WS_OPCODE_CONT = 0x0;
export const WS_OPCODE_TEXT = 0x1;
export const WS_OPCODE_BINARY = 0x2;
export const WS_OPCODE_CLOSE = 0x8;
export const WS_OPCODE_PING = 0x9;
export const WS_OPCODE_PONG = 0xa;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type HttpHeadParseResult =
  | { status: "need_more" }
  | { status: "reject"; httpStatus: number; reason: string }
  | {
      status: "ok";
      method: string;
      target: string;
      headers: Map<string, string>;
      bytesConsumed: number;
    };

export function parseHttpRequestHead(
  buf: Uint8Array,
  maxHeaderBytes = MAX_HTTP_HEADER_BYTES
): HttpHeadParseResult {
  const limit = Math.min(buf.length, maxHeaderBytes);
  let headerEnd = -1;
  for (let i = 0; i <= limit - 4; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
      headerEnd = i;
      break;
    }
  }
  if (headerEnd === -1) {
    if (buf.length >= maxHeaderBytes) {
      return { status: "reject", httpStatus: 431, reason: "HTTP headers too large" };
    }
    return { status: "need_more" };
  }

  const headerText = textDecoder.decode(buf.subarray(0, headerEnd));
  const lines = headerText.split("\r\n");
  if (lines.length === 0) {
    return { status: "reject", httpStatus: 400, reason: "Empty HTTP request" };
  }
  const reqParts = lines[0]!.split(" ");
  if (reqParts.length !== 3 || reqParts[2] !== "HTTP/1.1") {
    return { status: "reject", httpStatus: 400, reason: "Invalid HTTP/1.1 request line" };
  }

  const headers = new Map<string, string>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const colon = line.indexOf(":");
    if (colon <= 0) {
      return { status: "reject", httpStatus: 400, reason: "Malformed HTTP header line" };
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    if (!HTTP_TOKEN_RE.test(name)) {
      return { status: "reject", httpStatus: 400, reason: "Invalid HTTP header name" };
    }
    const val = line.slice(colon + 1).trim();
    if (headers.has(name)) {
      if (SINGLE_VALUE_HTTP_HEADERS.has(name)) {
        return { status: "reject", httpStatus: 400, reason: `Duplicate HTTP header: ${name}` };
      }
      headers.set(name, `${headers.get(name)}, ${val}`);
    } else {
      headers.set(name, val);
    }
  }

  return {
    status: "ok",
    method: reqParts[0]!,
    target: reqParts[1]!,
    headers,
    bytesConsumed: headerEnd + 4,
  };
}

export function validateWsUpgradeHeaders(
  headers: Map<string, string>
): { ok: true; secWebSocketKey: string } | { ok: false; reason: string } {
  const upgrade = headers.get("upgrade")?.toLowerCase();
  const connTokens = (headers.get("connection") ?? "")
    .toLowerCase()
    .split(",")
    .map((s) => s.trim());
  if (upgrade !== "websocket" || !connTokens.includes("upgrade")) {
    return { ok: false, reason: "Missing WebSocket upgrade headers" };
  }

  if (headers.get("sec-websocket-version") !== "13") {
    return { ok: false, reason: "Unsupported Sec-WebSocket-Version" };
  }

  const wsKey = headers.get("sec-websocket-key");
  if (!wsKey || !/^[A-Za-z0-9+/]{22}==$/.test(wsKey)) {
    return { ok: false, reason: "Invalid Sec-WebSocket-Key" };
  }

  return { ok: true, secWebSocketKey: wsKey };
}

export async function computeWebSocketAccept(secWebSocketKey: string): Promise<string> {
  const input = textEncoder.encode(secWebSocketKey + WS_MAGIC_GUID);
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-1", input));
  let binary = "";
  for (let i = 0; i < digest.length; i++) {
    binary += String.fromCharCode(digest[i]!);
  }
  return btoa(binary);
}

export function truncateCloseReason(reason: string, maxUtf8Bytes = 120): string {
  const clean = reason.replace(/[\r\n]+/g, " ").trim();
  let used = 0;
  let out = "";
  for (const ch of clean) {
    const chLen = textEncoder.encode(ch).byteLength;
    if (used + chLen > maxUtf8Bytes) {
      break;
    }
    out += ch;
    used += chLen;
  }
  return out;
}

export function encodeWsFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) {
    headerLen = 4;
  } else if (len > 0xffff) {
    headerLen = 10;
  }

  const out = new Uint8Array(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = len;
  } else if (len <= 0xffff) {
    out[1] = 126;
    new DataView(out.buffer).setUint16(2, len, false);
  } else {
    out[1] = 127;
    const view = new DataView(out.buffer);
    view.setUint32(2, 0, false);
    view.setUint32(6, len, false);
  }
  out.set(payload, headerLen);
  return out;
}

export function encodeWsCloseFrame(code: number, reason = ""): Uint8Array {
  // RFC 6455 §5.5: control frame payload must be <= 125 bytes (2-byte code + <= 123-byte reason).
  const reasonBytes = textEncoder.encode(truncateCloseReason(reason, 123));
  const payload = new Uint8Array(2 + reasonBytes.byteLength);
  new DataView(payload.buffer).setUint16(0, code, false);
  payload.set(reasonBytes, 2);
  return encodeWsFrame(WS_OPCODE_CLOSE, payload);
}

export type WsFrameDecodeResult =
  | { status: "need_more" }
  | { status: "error"; reason: string }
  | {
      status: "ok";
      frame: { fin: boolean; opcode: number; payload: Uint8Array };
      bytesConsumed: number;
    };

export function tryDecodeWsClientFrame(
  buf: Uint8Array,
  maxPayloadBytes = MAX_WS_PAYLOAD_BYTES
): WsFrameDecodeResult {
  if (buf.length < 2) return { status: "need_more" };
  const b0 = buf[0]!;
  const b1 = buf[1]!;
  if ((b0 & 0x70) !== 0) {
    return { status: "error", reason: "Reserved WebSocket bits must be zero" };
  }
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  if (!masked) {
    return { status: "error", reason: "RFC 6455 client frames must be masked" };
  }

  let payloadLen = b1 & 0x7f;
  let offset = 2;
  if (payloadLen === 126) {
    if (buf.length < 4) return { status: "need_more" };
    payloadLen = new DataView(buf.buffer, buf.byteOffset + 2, 2).getUint16(0, false);
    offset = 4;
  } else if (payloadLen === 127) {
    if (buf.length < 10) return { status: "need_more" };
    const view = new DataView(buf.buffer, buf.byteOffset + 2, 8);
    const high = view.getUint32(0, false);
    const low = view.getUint32(4, false);
    if (high !== 0 || low > maxPayloadBytes) {
      return { status: "error", reason: "WebSocket frame exceeds max allowed size" };
    }
    payloadLen = low;
    offset = 10;
  }

  if ((opcode & 0x08) !== 0) {
    if (!fin) {
      return { status: "error", reason: "Control frames must not be fragmented" };
    }
    if (payloadLen > 125) {
      return { status: "error", reason: "Control frame payload exceeds 125 bytes" };
    }
  }

  if (payloadLen > maxPayloadBytes) {
    return { status: "error", reason: "WebSocket frame exceeds max allowed size" };
  }

  const totalLen = offset + 4 + payloadLen;
  if (buf.length < totalLen) {
    return { status: "need_more" };
  }

  const maskKey = buf.subarray(offset, offset + 4);
  const maskedData = buf.subarray(offset + 4, totalLen);
  const payload = new Uint8Array(payloadLen);
  for (let i = 0; i < payloadLen; i++) {
    payload[i] = maskedData[i]! ^ maskKey[i & 3]!;
  }

  return {
    status: "ok",
    frame: { fin, opcode, payload },
    bytesConsumed: totalLen,
  };
}

export function createWriteQueue(writer: WritableStreamDefaultWriter<Uint8Array>): {
  write: (data: Uint8Array) => Promise<void>;
  drain: () => Promise<void>;
} {
  let tail: Promise<void> = Promise.resolve();
  return {
    write: (data: Uint8Array): Promise<void> => {
      const next = tail.then(
        () => writer.write(data),
        () => writer.write(data)
      );
      tail = next.catch(() => {});
      return next;
    },
    drain: (): Promise<void> => tail,
  };
}

export async function readNextWsMessage(opts: {
  buffered: BufferedStreamReader;
  sendFrame: (data: Uint8Array) => Promise<void>;
  sendClose: (code: number, reason: string) => Promise<void>;
  maxPayloadBytes?: number;
  maxFragments?: number;
  deadlineAtMs?: number;
  closeReason?: string;
}): Promise<{ opcode: number; payload: Uint8Array } | null> {
  const maxPayloadBytes = opts.maxPayloadBytes ?? MAX_WS_PAYLOAD_BYTES;
  const maxFragments = opts.maxFragments ?? MAX_WS_FRAGMENTS;
  let fragmentedOpcode: number | null = null;
  const fragments: Uint8Array[] = [];
  let totalFragBytes = 0;

  while (true) {
    const decoded = tryDecodeWsClientFrame(opts.buffered.peek(), maxPayloadBytes);
    if (decoded.status === "need_more") {
      let gotMore: boolean;
      try {
        gotMore = await opts.buffered.fillMore(
          maxPayloadBytes + WS_MAX_HEADER_OVERHEAD,
          opts.deadlineAtMs
        );
      } catch (err) {
        const msg = (err as Error)?.message || "";
        if (msg.startsWith("Buffered stream exceeded")) {
          await opts.sendClose(1009, "Message too large");
          return null;
        }
        throw err;
      }
      if (!gotMore) {
        return null;
      }
      continue;
    }
    if (decoded.status === "error") {
      await opts.sendClose(1002, decoded.reason);
      return null;
    }

    opts.buffered.consume(decoded.bytesConsumed);
    const { fin, opcode, payload } = decoded.frame;

    if (opcode === WS_OPCODE_CLOSE) {
      await opts.sendClose(1000, opts.closeReason ?? "bye");
      return null;
    }
    if (opcode === WS_OPCODE_PING) {
      await opts.sendFrame(encodeWsFrame(WS_OPCODE_PONG, payload));
      continue;
    }
    if (opcode === WS_OPCODE_PONG) {
      continue;
    }

    if (opcode === WS_OPCODE_CONT) {
      if (fragmentedOpcode === null) {
        await opts.sendClose(1002, "Unexpected continuation frame");
        return null;
      }
      totalFragBytes += payload.length;
      if (totalFragBytes > maxPayloadBytes) {
        await opts.sendClose(1009, "Fragmented message too large");
        return null;
      }
      if (fragments.length >= maxFragments) {
        await opts.sendClose(1009, "Too many WebSocket fragments");
        return null;
      }
      fragments.push(payload);
      if (fin) {
        const merged = new Uint8Array(totalFragBytes);
        let off = 0;
        for (const f of fragments) {
          merged.set(f, off);
          off += f.length;
        }
        return { opcode: fragmentedOpcode, payload: merged };
      }
      continue;
    }

    if (fragmentedOpcode !== null) {
      await opts.sendClose(1002, "Interleaved frame during fragmentation");
      return null;
    }

    if (fin) {
      return { opcode, payload };
    }
    fragmentedOpcode = opcode;
    fragments.push(payload);
    totalFragBytes = payload.length;
  }
}
