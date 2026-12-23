export interface ParsedIpv4Cidr {
  family: 4;
  net: number;
  mask: number;
  prefix: number;
}

export interface ParsedIpv6Cidr {
  family: 6;
  words: number[]; // 8 x 16-bit big-endian segments
  prefix: number;
}

export type ParsedCidr = ParsedIpv4Cidr | ParsedIpv6Cidr;

export function normalizeHost(raw: string): string {
  let h = raw.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) {
    h = h.slice(1, -1);
  }
  const zoneIdx = h.indexOf("%");
  if (zoneIdx !== -1) {
    h = h.slice(0, zoneIdx);
  }
  while (h.endsWith(".")) {
    h = h.slice(0, -1);
  }
  return h;
}

export function extractHostnameFromUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    return normalizeHost(u.hostname) || null;
  } catch {
    return null;
  }
}

export function parseIpv4(raw: string): number | null {
  const s = normalizeHost(raw);
  const parts = s.split(".");
  if (parts.length !== 4) {
    return null;
  }
  let out = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]*)$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return null;
    }
    out = ((out << 8) | n) >>> 0;
  }
  return out;
}

export function parseFlexibleIpv4(raw: string): number | null {
  const strict = parseIpv4(raw);
  if (strict !== null) {
    return strict;
  }
  const s = normalizeHost(raw);
  if (!s || s.includes(":") || /[\s/?#@\\]/.test(s) || !/^[0-9a-fx.]+$/i.test(s)) {
    return null;
  }
  try {
    const u = new URL(`http://${s}`);
    return parseIpv4(u.hostname);
  } catch {
    return null;
  }
}

export function parseIpv4Cidr(cidr: string): ParsedIpv4Cidr | null {
  const slash = cidr.indexOf("/");
  if (slash === -1) {
    return null;
  }
  const ipStr = cidr.slice(0, slash);
  const prefixStr = cidr.slice(slash + 1);
  if (!/^(0|[1-9][0-9]*)$/.test(prefixStr)) {
    return null;
  }
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) {
    return null;
  }
  const ip = parseIpv4(ipStr);
  if (ip === null) {
    return null;
  }
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return {
    family: 4,
    net: (ip & mask) >>> 0,
    mask,
    prefix,
  };
}

export function parseIpv6(raw: string): number[] | null {
  const s = normalizeHost(raw);
  if (!s.includes(":")) {
    return null;
  }
  const dblColonIdx = s.indexOf("::");
  if (dblColonIdx !== -1 && s.indexOf("::", dblColonIdx + 2) !== -1) {
    return null;
  }

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) {
      return [];
    }
    const parts = side.split(":");
    const words: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (allowIpv4Tail && i === parts.length - 1 && part.includes(".")) {
        const v4 = parseIpv4(part);
        if (v4 === null) {
          return null;
        }
        words.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) {
          return null;
        }
        words.push(parseInt(part, 16));
      }
    }
    return words;
  };

  if (dblColonIdx === -1) {
    const words = parseSide(s, true);
    if (!words || words.length !== 8) {
      return null;
    }
    return words;
  }

  const leftStr = s.slice(0, dblColonIdx);
  const rightStr = s.slice(dblColonIdx + 2);
  const left = parseSide(leftStr, false);
  const right = parseSide(rightStr, true);
  if (!left || !right) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function maskIpv6Words(words: number[], prefix: number): number[] {
  const masked = new Array<number>(8).fill(0);
  let remaining = prefix;
  for (let i = 0; i < 8 && remaining > 0; i++) {
    if (remaining >= 16) {
      masked[i] = words[i]!;
      remaining -= 16;
    } else {
      const mask = (0xffff << (16 - remaining)) & 0xffff;
      masked[i] = words[i]! & mask;
      remaining = 0;
    }
  }
  return masked;
}

export function parseIpv6Cidr(cidr: string): ParsedIpv6Cidr | null {
  const slash = cidr.indexOf("/");
  if (slash === -1) {
    return null;
  }
  const ipStr = cidr.slice(0, slash);
  const prefixStr = cidr.slice(slash + 1);
  if (!/^(0|[1-9][0-9]*)$/.test(prefixStr)) {
    return null;
  }
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 128) {
    return null;
  }
  const words = parseIpv6(ipStr);
  if (!words) {
    return null;
  }
  return {
    family: 6,
    words: maskIpv6Words(words, prefix),
    prefix,
  };
}

export function parseCidr(cidr: string): ParsedCidr | null {
  const trimmed = cidr.trim();
  if (trimmed.includes(":")) {
    return parseIpv6Cidr(trimmed);
  }
  return parseIpv4Cidr(trimmed);
}

export function isIpLiteral(raw: string): boolean {
  return parseIpv4(raw) !== null || parseIpv6(raw) !== null;
}

export function cidrsOverlap(cidrA: string, cidrB: string): boolean {
  const a = parseCidr(cidrA);
  const b = parseCidr(cidrB);
  if (!a || !b || a.family !== b.family) {
    return false;
  }
  const minPrefix = Math.min(a.prefix, b.prefix);
  if (a.family === 4 && b.family === 4) {
    const mask = minPrefix === 0 ? 0 : (0xffffffff << (32 - minPrefix)) >>> 0;
    return ((a.net & mask) >>> 0) === ((b.net & mask) >>> 0);
  }
  if (a.family === 6 && b.family === 6) {
    const ma = maskIpv6Words(a.words, minPrefix);
    const mb = maskIpv6Words(b.words, minPrefix);
    for (let i = 0; i < 8; i++) {
      if (ma[i] !== mb[i]) {
        return false;
      }
    }
    return true;
  }
  return false;
}

export function v4InParsedCidr(ipNum: number, cidr: ParsedCidr): boolean {
  return cidr.family === 4 && ((ipNum & cidr.mask) >>> 0) === cidr.net;
}

export function v6InParsedCidr(words: number[], cidr: ParsedCidr): boolean {
  if (cidr.family !== 6) return false;
  let remaining = cidr.prefix;
  for (let i = 0; i < 8 && remaining > 0; i++) {
    if (remaining >= 16) {
      if (words[i] !== cidr.words[i]) return false;
      remaining -= 16;
    } else {
      const mask = (0xffff << (16 - remaining)) & 0xffff;
      if ((words[i]! & mask) !== cidr.words[i]) return false;
      remaining = 0;
    }
  }
  return true;
}

export const TAILSCALE_BASE_CIDRS = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"] as const;
export const LAN_CIDRS = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "169.254.0.0/16",
  "fe80::/10",
  "fc00::/7",
] as const;

export function ipInCidrs(
  v4: number | null,
  v6: number[] | null,
  cidrs: readonly string[]
): boolean {
  for (const raw of cidrs) {
    const parsed = parseCidr(raw);
    if (!parsed) continue;
    if (v4 !== null && v4InParsedCidr(v4, parsed)) return true;
    if (v6 !== null && v6InParsedCidr(v6, parsed)) return true;
  }
  return false;
}
