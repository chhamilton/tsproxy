import {
  CombinedConflict,
  DEFAULT_CONTROL_URL,
  EngineStatus,
  ProxyMode,
  getNodeShortName,
  isValidPort,
  resolveControlUrl,
} from "./types.js";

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

export interface CombinedRoutePlan {
  engineId: string;
  label: string;
  socksPort: number;
  domains: string[];
  shortNames: string[];
  peerIps: string[];
  subnets: string[];
}

export interface CombinedAnalysisResult {
  routes: CombinedRoutePlan[];
  conflicts: CombinedConflict[];
}

function domainsOverlap(a: string, b: string): boolean {
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

export function analyzeCombinedRoutes(engines: EngineStatus[]): CombinedAnalysisResult {
  const eligible = engines.filter(
    (e) => e.backendState === "Running" && isValidPort(e.socksPort)
  );
  const conflicts: CombinedConflict[] = [];

  // 1. MagicDNS suffixes
  const suffixMap = new Map<string, EngineStatus[]>();
  for (const e of eligible) {
    const suffix = normalizeHost(e.magicDnsSuffix);
    if (!suffix) continue;
    const list = suffixMap.get(suffix) ?? [];
    list.push(e);
    suffixMap.set(suffix, list);
  }
  const collidingSuffixes = new Set<string>();
  const allSuffixes = [...suffixMap.keys()];
  for (let i = 0; i < allSuffixes.length; i++) {
    const sA = allSuffixes[i]!;
    const eA = suffixMap.get(sA)!;
    if (eA.length > 1) {
      collidingSuffixes.add(sA);
      conflicts.push({
        kind: "magic_dns_suffix",
        value: sA,
        engines: eA.map((x) => ({ id: x.instanceId, label: x.label })),
      });
    }
    for (let j = i + 1; j < allSuffixes.length; j++) {
      const sB = allSuffixes[j]!;
      if (domainsOverlap(sA, sB)) {
        collidingSuffixes.add(sA);
        collidingSuffixes.add(sB);
        const combinedEngines = new Map<string, { id: string; label: string }>();
        for (const x of [...eA, ...suffixMap.get(sB)!]) {
          combinedEngines.set(x.instanceId, { id: x.instanceId, label: x.label });
        }
        conflicts.push({
          kind: "magic_dns_suffix",
          value: `${sA} <-> ${sB}`,
          engines: [...combinedEngines.values()],
        });
      }
    }
  }

  // 2. Search domains
  const searchMap = new Map<string, Set<EngineStatus>>();
  for (const e of eligible) {
    for (const raw of [...e.searchDomains, ...(e.splitDnsDomains ?? [])]) {
      const d = normalizeHost(raw);
      if (!d || d === "ts.net") continue;
      const set = searchMap.get(d) ?? new Set<EngineStatus>();
      set.add(e);
      searchMap.set(d, set);
    }
  }
  const collidingSearchDomains = new Set<string>();
  const allSearch = [...searchMap.keys()];
  for (let i = 0; i < allSearch.length; i++) {
    const dA = allSearch[i]!;
    const setA = searchMap.get(dA)!;
    if (setA.size > 1) {
      collidingSearchDomains.add(dA);
      conflicts.push({
        kind: "search_domain",
        value: dA,
        engines: [...setA].map((x) => ({ id: x.instanceId, label: x.label })),
      });
    }
    for (let j = i + 1; j < allSearch.length; j++) {
      const dB = allSearch[j]!;
      if (domainsOverlap(dA, dB)) {
        const merged = new Map<string, { id: string; label: string }>();
        for (const x of [...setA, ...searchMap.get(dB)!]) {
          merged.set(x.instanceId, { id: x.instanceId, label: x.label });
        }
        if (merged.size > 1) {
          collidingSearchDomains.add(dA);
          collidingSearchDomains.add(dB);
          conflicts.push({
            kind: "search_domain",
            value: `${dA} <-> ${dB}`,
            engines: [...merged.values()],
          });
        }
      }
    }
  }

  // 2b. Cross-category overlap between MagicDNS suffixes and search/split DNS domains
  for (const [suffix, eList] of suffixMap.entries()) {
    for (const [searchDom, sSet] of searchMap.entries()) {
      if (!domainsOverlap(suffix, searchDom)) continue;
      const merged = new Map<string, { id: string; label: string }>();
      for (const x of [...eList, ...sSet]) {
        merged.set(x.instanceId, { id: x.instanceId, label: x.label });
      }
      if (merged.size > 1) {
        collidingSuffixes.add(suffix);
        collidingSearchDomains.add(searchDom);
        conflicts.push({
          kind: "search_domain",
          value: suffix === searchDom ? suffix : `${suffix} <-> ${searchDom}`,
          engines: [...merged.values()],
        });
      }
    }
  }

  // 3. Peer IPs & short hostnames & FQDNs
  const ipMap = new Map<string, Set<EngineStatus>>();
  const shortMap = new Map<string, Set<EngineStatus>>();
  const fqdnMap = new Map<string, Set<EngineStatus>>();

  for (const e of eligible) {
    const nodes = e.selfNode ? [e.selfNode, ...e.peers] : [...e.peers];
    for (const p of nodes) {
      for (const rawIp of p.tailscaleIps) {
        const ip = normalizeHost(rawIp);
        if (!isIpLiteral(ip)) continue;
        const set = ipMap.get(ip) ?? new Set<EngineStatus>();
        set.add(e);
        ipMap.set(ip, set);
      }
      const short = normalizeHost(getNodeShortName(p, e.magicDnsSuffix));
      if (short && !short.includes(".")) {
        const set = shortMap.get(short) ?? new Set<EngineStatus>();
        set.add(e);
        shortMap.set(short, set);
      }
      const fqdn = normalizeHost(p.dnsName);
      if (fqdn && fqdn.includes(".")) {
        const set = fqdnMap.get(fqdn) ?? new Set<EngineStatus>();
        set.add(e);
        fqdnMap.set(fqdn, set);
      }
    }
  }

  const collidingIps = new Set<string>();
  for (const [ip, set] of ipMap.entries()) {
    if (set.size > 1) {
      collidingIps.add(ip);
      conflicts.push({
        kind: "peer_ip",
        value: ip,
        engines: [...set].map((x) => ({ id: x.instanceId, label: x.label })),
      });
    }
  }

  const collidingShorts = new Set<string>();
  for (const [short, set] of shortMap.entries()) {
    if (set.size > 1) {
      collidingShorts.add(short);
      conflicts.push({
        kind: "short_hostname",
        value: short,
        engines: [...set].map((x) => ({ id: x.instanceId, label: x.label })),
      });
    }
  }

  // 4. Subnet CIDRs overlap check
  interface EngineCidr {
    engine: EngineStatus;
    cidr: string;
  }
  const allEngineCidrs: EngineCidr[] = [];
  for (const e of eligible) {
    for (const rawCidr of e.acceptedSubnets) {
      const trimmed = rawCidr.trim();
      if (parseCidr(trimmed)) {
        allEngineCidrs.push({ engine: e, cidr: trimmed });
      }
    }
  }

  const excludedEngineCidrs = new Set<string>(); // `${engineId}|${cidr}`
  const recordedOverlapPairs = new Set<string>();
  for (let i = 0; i < allEngineCidrs.length; i++) {
    for (let j = i + 1; j < allEngineCidrs.length; j++) {
      const a = allEngineCidrs[i]!;
      const b = allEngineCidrs[j]!;
      if (a.engine.instanceId === b.engine.instanceId) continue;
      if (cidrsOverlap(a.cidr, b.cidr)) {
        excludedEngineCidrs.add(`${a.engine.instanceId}|${a.cidr}`);
        excludedEngineCidrs.add(`${b.engine.instanceId}|${b.cidr}`);
        const pairKey = [
          `${a.engine.instanceId}:${a.cidr}`,
          `${b.engine.instanceId}:${b.cidr}`,
        ]
          .sort()
          .join("|");
        if (!recordedOverlapPairs.has(pairKey)) {
          recordedOverlapPairs.add(pairKey);
          conflicts.push({
            kind: "subnet_overlap",
            value: a.cidr === b.cidr ? a.cidr : `${a.cidr} <-> ${b.cidr}`,
            engines: [
              { id: a.engine.instanceId, label: a.engine.label },
              { id: b.engine.instanceId, label: b.engine.label },
            ],
          });
        }
      }
    }
  }

  // 5. Build unambiguous per-engine route plans
  const routes: CombinedRoutePlan[] = eligible.map((e) => {
    const domainsSet = new Set<string>();
    const suffix = normalizeHost(e.magicDnsSuffix);
    if (suffix && !collidingSuffixes.has(suffix)) {
      domainsSet.add(suffix);
    }
    for (const raw of [...e.searchDomains, ...(e.splitDnsDomains ?? [])]) {
      const d = normalizeHost(raw);
      if (d && d !== "ts.net" && !collidingSearchDomains.has(d)) {
        domainsSet.add(d);
      }
    }

    const shortSet = new Set<string>();
    const ipSet = new Set<string>();
    const nodes = e.selfNode ? [e.selfNode, ...e.peers] : [...e.peers];
    for (const p of nodes) {
      for (const rawIp of p.tailscaleIps) {
        const ip = normalizeHost(rawIp);
        if (isIpLiteral(ip) && !collidingIps.has(ip)) {
          ipSet.add(ip);
        }
      }
      const short = normalizeHost(getNodeShortName(p, e.magicDnsSuffix));
      if (short && !short.includes(".") && !collidingShorts.has(short)) {
        shortSet.add(short);
      }
      const fqdn = normalizeHost(p.dnsName);
      if (fqdn && fqdn.includes(".")) {
        const owners = fqdnMap.get(fqdn);
        if (owners && owners.size === 1) {
          // Only add explicit FQDN if not already matched by this engine's non-colliding suffix/search domains
          const covered = [...domainsSet].some((d) => fqdn === d || fqdn.endsWith(`.${d}`));
          if (!covered) {
            domainsSet.add(fqdn);
          }
        }
      }
    }

    const subnetsSet = new Set<string>();
    for (const rawCidr of e.acceptedSubnets) {
      const trimmed = rawCidr.trim();
      if (parseCidr(trimmed) && !excludedEngineCidrs.has(`${e.instanceId}|${trimmed}`)) {
        subnetsSet.add(trimmed);
      }
    }

    return {
      engineId: e.instanceId,
      label: e.label,
      socksPort: e.socksPort!,
      domains: [...domainsSet].sort(),
      shortNames: [...shortSet].sort(),
      peerIps: [...ipSet].sort(),
      subnets: [...subnetsSet].sort(),
    };
  });

  return { routes, conflicts };
}

export interface PacBuildInput {
  mode: Exclude<ProxyMode, "default" | "direct"> | "fail_closed";
  activeEngine?: EngineStatus | null;
  allEngines?: EngineStatus[];
  failClosedTargetMode?: ProxyMode;
}

const DEFAULT_CONTROL_HOSTS = [
  "controlplane.tailscale.com",
  "login.tailscale.com",
  "log.tailscale.com",
];

function collectExemptHosts(engines: EngineStatus[]): string[] {
  const hosts = new Set<string>([
    ...DEFAULT_CONTROL_HOSTS,
    ...(extractHostnameFromUrl(DEFAULT_CONTROL_URL) ? [extractHostnameFromUrl(DEFAULT_CONTROL_URL)!] : []),
  ]);
  for (const e of engines) {
    if (!e || typeof e !== "object") continue;
    const cu = extractHostnameFromUrl(resolveControlUrl(e.controlUrl));
    if (cu) hosts.add(cu);
    const prefCu = extractHostnameFromUrl(resolveControlUrl(e.prefs?.controlUrl));
    if (prefCu) hosts.add(prefCu);
    for (const derp of Array.isArray(e.derpHosts) ? e.derpHosts : []) {
      if (typeof derp !== "string") continue;
      const nd = normalizeHost(derp);
      if (nd) hosts.add(nd);
    }
  }
  return [...hosts].sort();
}

/**
 * Shared pure-JS PAC helper preamble.
 * IMPORTANT: Never uses dnsResolve() or isInNet() so hostnames stay remote-resolved via SOCKS5.
 */
const PAC_HELPERS = `
function normHost(raw) {
  var h = String(raw || "").toLowerCase();
  if (h.charAt(0) === "[" && h.charAt(h.length - 1) === "]") {
    h = h.slice(1, -1);
  }
  var pct = h.indexOf("%");
  if (pct !== -1) h = h.slice(0, pct);
  while (h.length > 0 && h.charAt(h.length - 1) === ".") {
    h = h.slice(0, -1);
  }
  return h;
}
function matchDomainOrSub(host, domain) {
  return host === domain || (host.length > domain.length && host.slice(host.length - domain.length - 1) === "." + domain);
}
function parseV4(s) {
  var parts = s.split(".");
  if (parts.length !== 4) return null;
  var out = 0;
  for (var i = 0; i < 4; i++) {
    var p = parts[i];
    if (!/^(0|[1-9][0-9]*)$/.test(p)) return null;
    var n = Number(p);
    if (n < 0 || n > 255) return null;
    out = ((out << 8) | n) >>> 0;
  }
  return out;
}
function v4InCidr(ipNum, netNum, maskNum) {
  return ((ipNum & maskNum) >>> 0) === netNum;
}
function parseV6(s) {
  if (s.indexOf(":") === -1) return null;
  var dbl = s.indexOf("::");
  if (dbl !== -1 && s.indexOf("::", dbl + 2) !== -1) return null;
  function side(str, allowV4) {
    if (!str) return [];
    var parts = str.split(":");
    var w = [];
    for (var i = 0; i < parts.length; i++) {
      var pt = parts[i];
      if (allowV4 && i === parts.length - 1 && pt.indexOf(".") !== -1) {
        var v4 = parseV4(pt);
        if (v4 === null) return null;
        w.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(pt)) return null;
        w.push(parseInt(pt, 16));
      }
    }
    return w;
  }
  if (dbl === -1) {
    var full = side(s, true);
    return full && full.length === 8 ? full : null;
  }
  var left = side(s.slice(0, dbl), false);
  var right = side(s.slice(dbl + 2), true);
  if (!left || !right) return null;
  var miss = 8 - (left.length + right.length);
  if (miss < 1) return null;
  var out = left.slice();
  for (var k = 0; k < miss; k++) out.push(0);
  return out.concat(right);
}
function v6InCidr(ipWords, netWords, prefix) {
  var rem = prefix;
  for (var i = 0; i < 8 && rem > 0; i++) {
    if (rem >= 16) {
      if (ipWords[i] !== netWords[i]) return false;
      rem -= 16;
    } else {
      var mask = (0xffff << (16 - rem)) & 0xffff;
      if ((ipWords[i] & mask) !== netWords[i]) return false;
      rem = 0;
    }
  }
  return true;
}
function isLoopback(h, v4, v6) {
  if (h === "localhost" || h.slice(-10) === ".localhost") return true;
  if (v4 !== null && (v4 === 0 || v4InCidr(v4, 0x7f000000, 0xff000000))) return true;
  if (v6 !== null) {
    var leadZero = v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0;
    if (leadZero && v6[5] === 0 && v6[6] === 0 && (v6[7] === 0 || v6[7] === 1)) return true;
    if (leadZero && v6[5] === 0xffff && (((v6[6] & 0xff00) === 0x7f00) || (v6[6] === 0 && v6[7] === 0))) return true;
  }
  return false;
}
`.trim();

function serializeCidrMatchers(cidrs: string[]): {
  v4: { net: number; mask: number }[];
  v6: { words: number[]; prefix: number }[];
} {
  const v4: { net: number; mask: number }[] = [];
  const v6: { words: number[]; prefix: number }[] = [];
  for (const cidr of cidrs) {
    const parsed = parseCidr(cidr);
    if (!parsed) continue;
    if (parsed.family === 4) {
      v4.push({ net: parsed.net, mask: parsed.mask });
    } else {
      v6.push({ words: parsed.words, prefix: parsed.prefix });
    }
  }
  return { v4, v6 };
}

export function generatePacScript(input: PacBuildInput): string {
  const allEngines = input.allEngines ?? (input.activeEngine ? [input.activeEngine] : []);
  const exemptHosts = collectExemptHosts(allEngines);

  if (input.mode === "fail_closed") {
    const target = input.failClosedTargetMode ?? "exit_node";
    if (target === "tailnet" || target === "combined") {
      // Fail-closed blocks tailnet domains & CGNAT/ULA + active subnets to blackhole SOCKS5, while leaving loopback DIRECT.
      // Or if no specific tailnet routes remain known, block *.ts.net + 100.64.0.0/10 + fd7a:115c:a1e0::/48 + non-loopback if exit_node.
      const domains = new Set<string>(["ts.net"]);
      const subnets = new Set<string>(["100.64.0.0/10", "fd7a:115c:a1e0::/48"]);
      const shortNames = new Set<string>();
      for (const e of allEngines) {
        if (!e || typeof e !== "object") continue;
        if (typeof e.magicDnsSuffix === "string" && e.magicDnsSuffix) {
          const ms = normalizeHost(e.magicDnsSuffix);
          if (ms) domains.add(ms);
        }
        const searchList = Array.isArray(e.searchDomains) ? e.searchDomains : [];
        const splitList = Array.isArray(e.splitDnsDomains) ? e.splitDnsDomains : [];
        for (const d of [...searchList, ...splitList]) {
          if (typeof d !== "string") continue;
          const n = normalizeHost(d);
          if (n) domains.add(n);
        }
        for (const s of Array.isArray(e.acceptedSubnets) ? e.acceptedSubnets : []) {
          if (typeof s === "string") subnets.add(s);
        }
        const nodes = [
          ...(e.selfNode && typeof e.selfNode === "object" ? [e.selfNode] : []),
          ...(Array.isArray(e.peers) ? e.peers : []),
        ];
        for (const p of nodes) {
          if (!p || typeof p !== "object") continue;
          const sh = normalizeHost(getNodeShortName(p, e.magicDnsSuffix));
          if (sh && !sh.includes(".")) shortNames.add(sh);
          const fqdn = normalizeHost(p.dnsName);
          if (fqdn && fqdn.includes(".")) domains.add(fqdn);
        }
      }
      const { v4, v6 } = serializeCidrMatchers([...subnets]);
      return `
${PAC_HELPERS}
var DOMAINS = ${JSON.stringify([...domains])};
var SHORTS = ${JSON.stringify([...shortNames])};
var V4_CIDRS = ${JSON.stringify(v4)};
var V6_CIDRS = ${JSON.stringify(v6)};
function FindProxyForURL(url, host) {
  var h = normHost(host);
  var v4 = parseV4(h);
  var v6 = v4 === null ? parseV6(h) : null;
  if (isLoopback(h, v4, v6)) return "DIRECT";
  for (var i = 0; i < DOMAINS.length; i++) {
    if (matchDomainOrSub(h, DOMAINS[i])) return "SOCKS5 127.0.0.1:1";
  }
  if (v4 === null && v6 === null) {
    for (var s = 0; s < SHORTS.length; s++) {
      if (h === SHORTS[s]) return "SOCKS5 127.0.0.1:1";
    }
  }
  if (v4 !== null) {
    for (var j = 0; j < V4_CIDRS.length; j++) {
      if (v4InCidr(v4, V4_CIDRS[j].net, V4_CIDRS[j].mask)) return "SOCKS5 127.0.0.1:1";
    }
  }
  if (v6 !== null) {
    for (var k = 0; k < V6_CIDRS.length; k++) {
      if (v6InCidr(v6, V6_CIDRS[k].words, V6_CIDRS[k].prefix)) return "SOCKS5 127.0.0.1:1";
    }
  }
  return "DIRECT";
}
`.trim();
    }

    return `
${PAC_HELPERS}
function FindProxyForURL(url, host) {
  var h = normHost(host);
  var v4 = parseV4(h);
  var v6 = v4 === null ? parseV6(h) : null;
  if (isLoopback(h, v4, v6)) return "DIRECT";
  return "SOCKS5 127.0.0.1:1";
}
`.trim();
  }

  if (input.mode === "combined") {
    const { routes } = analyzeCombinedRoutes(allEngines);
    const compiledRoutes = routes.map((r) => {
      const cidrs = serializeCidrMatchers(r.subnets);
      return {
        proxy: `SOCKS5 127.0.0.1:${r.socksPort}`,
        domains: r.domains,
        shortNames: r.shortNames,
        peerIps: r.peerIps,
        v4Cidrs: cidrs.v4,
        v6Cidrs: cidrs.v6,
      };
    });

    return `
${PAC_HELPERS}
var EXEMPT_HOSTS = ${JSON.stringify(exemptHosts)};
var ROUTES = ${JSON.stringify(compiledRoutes)};
function FindProxyForURL(url, host) {
  var h = normHost(host);
  var v4 = parseV4(h);
  var v6 = v4 === null ? parseV6(h) : null;
  if (isLoopback(h, v4, v6)) return "DIRECT";
  for (var e = 0; e < EXEMPT_HOSTS.length; e++) {
    if (h === EXEMPT_HOSTS[e]) return "DIRECT";
  }
  for (var r = 0; r < ROUTES.length; r++) {
    var route = ROUTES[r];
    if (v4 !== null || v6 !== null) {
      for (var p = 0; p < route.peerIps.length; p++) {
        if (h === route.peerIps[p]) return route.proxy;
      }
      if (v4 !== null) {
        for (var c4 = 0; c4 < route.v4Cidrs.length; c4++) {
          if (v4InCidr(v4, route.v4Cidrs[c4].net, route.v4Cidrs[c4].mask)) return route.proxy;
        }
      }
      if (v6 !== null) {
        for (var c6 = 0; c6 < route.v6Cidrs.length; c6++) {
          if (v6InCidr(v6, route.v6Cidrs[c6].words, route.v6Cidrs[c6].prefix)) return route.proxy;
        }
      }
    } else {
      for (var d = 0; d < route.domains.length; d++) {
        if (matchDomainOrSub(h, route.domains[d])) return route.proxy;
      }
      for (var s = 0; s < route.shortNames.length; s++) {
        if (h === route.shortNames[s]) return route.proxy;
      }
    }
  }
  return "DIRECT";
}
`.trim();
  }

  const engine = input.activeEngine;
  if (!engine || !isValidPort(engine.socksPort)) {
    throw new Error(`Cannot build PAC script for mode=${input.mode} without active engine socksPort`);
  }
  const socksTarget = `SOCKS5 127.0.0.1:${engine.socksPort}`;

  if (input.mode === "tailnet") {
    const domains = new Set<string>(["ts.net"]);
    const magicSuffix = normalizeHost(engine.magicDnsSuffix);
    if (magicSuffix) domains.add(magicSuffix);
    for (const sd of [...engine.searchDomains, ...(engine.splitDnsDomains ?? [])]) {
      const n = normalizeHost(sd);
      if (n) domains.add(n);
    }
    const shortNames = new Set<string>();
    const nodes = engine.selfNode ? [engine.selfNode, ...engine.peers] : [...engine.peers];
    for (const p of nodes) {
      const sh = normalizeHost(getNodeShortName(p, engine.magicDnsSuffix));
      if (sh && !sh.includes(".")) shortNames.add(sh);
      const fqdn = normalizeHost(p.dnsName);
      if (fqdn && fqdn.includes(".")) {
        const covered = [...domains].some((d) => fqdn === d || fqdn.endsWith(`.${d}`));
        if (!covered) domains.add(fqdn);
      }
    }
    const cidrs = ["100.64.0.0/10", "fd7a:115c:a1e0::/48", ...engine.acceptedSubnets];
    const { v4, v6 } = serializeCidrMatchers(cidrs);

    return `
${PAC_HELPERS}
var EXEMPT_HOSTS = ${JSON.stringify(exemptHosts)};
var DOMAINS = ${JSON.stringify([...domains].sort())};
var SHORTS = ${JSON.stringify([...shortNames].sort())};
var V4_CIDRS = ${JSON.stringify(v4)};
var V6_CIDRS = ${JSON.stringify(v6)};
var PROXY = ${JSON.stringify(socksTarget)};
function FindProxyForURL(url, host) {
  var h = normHost(host);
  var v4 = parseV4(h);
  var v6 = v4 === null ? parseV6(h) : null;
  if (isLoopback(h, v4, v6)) return "DIRECT";
  for (var e = 0; e < EXEMPT_HOSTS.length; e++) {
    if (h === EXEMPT_HOSTS[e]) return "DIRECT";
  }
  if (v4 !== null) {
    for (var i = 0; i < V4_CIDRS.length; i++) {
      if (v4InCidr(v4, V4_CIDRS[i].net, V4_CIDRS[i].mask)) return PROXY;
    }
    return "DIRECT";
  }
  if (v6 !== null) {
    for (var j = 0; j < V6_CIDRS.length; j++) {
      if (v6InCidr(v6, V6_CIDRS[j].words, V6_CIDRS[j].prefix)) return PROXY;
    }
    return "DIRECT";
  }
  for (var d = 0; d < DOMAINS.length; d++) {
    if (matchDomainOrSub(h, DOMAINS[d])) return PROXY;
  }
  for (var s = 0; s < SHORTS.length; s++) {
    if (h === SHORTS[s]) return PROXY;
  }
  return "DIRECT";
}
`.trim();
  }

  // exit_node mode
  // Note: Tailscale ULA (fd7a:115c:a1e0::/48) sits inside fc00::/7, so we check Tailscale IPs
  // BEFORE checking allowLan LAN ranges (10/8, 172.16/12, 192.168/16, 169.254/16, fe80::/10, fc00::/7).
  const tsCidrs = serializeCidrMatchers(["100.64.0.0/10", "fd7a:115c:a1e0::/48"]);
  const lanCidrs = serializeCidrMatchers([
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "169.254.0.0/16",
    "fe80::/10",
    "fc00::/7",
  ]);
  const acceptedCidrs = serializeCidrMatchers(engine.acceptedSubnets);
  const allowLan = Boolean(engine.prefs.allowLan);

  return `
${PAC_HELPERS}
var EXEMPT_HOSTS = ${JSON.stringify(exemptHosts)};
var ALLOW_LAN = ${JSON.stringify(allowLan)};
var TS_V4 = ${JSON.stringify(tsCidrs.v4)};
var TS_V6 = ${JSON.stringify(tsCidrs.v6)};
var SUB_V4 = ${JSON.stringify(acceptedCidrs.v4)};
var SUB_V6 = ${JSON.stringify(acceptedCidrs.v6)};
var LAN_V4 = ${JSON.stringify(lanCidrs.v4)};
var LAN_V6 = ${JSON.stringify(lanCidrs.v6)};
var PROXY = ${JSON.stringify(socksTarget)};
function FindProxyForURL(url, host) {
  var h = normHost(host);
  var v4 = parseV4(h);
  var v6 = v4 === null ? parseV6(h) : null;
  if (isLoopback(h, v4, v6)) return "DIRECT";
  for (var e = 0; e < EXEMPT_HOSTS.length; e++) {
    if (h === EXEMPT_HOSTS[e]) return "DIRECT";
  }
  if (v4 !== null) {
    for (var t4 = 0; t4 < TS_V4.length; t4++) {
      if (v4InCidr(v4, TS_V4[t4].net, TS_V4[t4].mask)) return PROXY;
    }
    for (var s4 = 0; s4 < SUB_V4.length; s4++) {
      if (v4InCidr(v4, SUB_V4[s4].net, SUB_V4[s4].mask)) return PROXY;
    }
    if (ALLOW_LAN) {
      for (var l4 = 0; l4 < LAN_V4.length; l4++) {
        if (v4InCidr(v4, LAN_V4[l4].net, LAN_V4[l4].mask)) return "DIRECT";
      }
    }
    return PROXY;
  }
  if (v6 !== null) {
    for (var t6 = 0; t6 < TS_V6.length; t6++) {
      if (v6InCidr(v6, TS_V6[t6].words, TS_V6[t6].prefix)) return PROXY;
    }
    for (var s6 = 0; s6 < SUB_V6.length; s6++) {
      if (v6InCidr(v6, SUB_V6[s6].words, SUB_V6[s6].prefix)) return PROXY;
    }
    if (ALLOW_LAN) {
      for (var l6 = 0; l6 < LAN_V6.length; l6++) {
        if (v6InCidr(v6, LAN_V6[l6].words, LAN_V6[l6].prefix)) return "DIRECT";
      }
    }
    return PROXY;
  }
  return PROXY;
}
`.trim();
}
