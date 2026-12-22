import { ParsedCidr, normalizeHost, parseCidr, parseFlexibleIpv4, parseIpv6 } from "./pac.js";
import { EngineStatus, ProxyMode, getNodeShortName } from "./types.js";

export type TargetRouteAction = "tailscale" | "direct" | "block";

export interface TargetRouteDecision {
  action: TargetRouteAction;
  reason: string;
}

export interface TargetRouteContext {
  proxyMode: ProxyMode;
  failClosed: boolean;
  engine: Pick<
    EngineStatus,
    | "backendState"
    | "magicDnsSuffix"
    | "searchDomains"
    | "splitDnsDomains"
    | "acceptedSubnets"
    | "selfNode"
    | "peers"
    | "activeExitNode"
    | "prefs"
  >;
}

const TAILSCALE_BASE_CIDRS = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"] as const;
const LAN_CIDRS = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "169.254.0.0/16",
  "fe80::/10",
  "fc00::/7",
] as const;

function v4InParsedCidr(ipNum: number, cidr: ParsedCidr): boolean {
  return cidr.family === 4 && ((ipNum & cidr.mask) >>> 0) === cidr.net;
}

function v6InParsedCidr(words: number[], cidr: ParsedCidr): boolean {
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

function ipInCidrs(v4: number | null, v6: number[] | null, cidrs: readonly string[]): boolean {
  for (const raw of cidrs) {
    const parsed = parseCidr(raw);
    if (!parsed) continue;
    if (v4 !== null && v4InParsedCidr(v4, parsed)) return true;
    if (v6 !== null && v6InParsedCidr(v6, parsed)) return true;
  }
  return false;
}

function isLoopbackParsed(h: string, v4: number | null, v6: number[] | null): boolean {
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (v4 !== null && (v4 === 0 || ((v4 & 0xff000000) >>> 0) === 0x7f000000)) return true;
  if (v6 !== null) {
    const leadZero =
      v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0;
    if (leadZero && v6[5] === 0 && v6[6] === 0 && (v6[7] === 0 || v6[7] === 1)) {
      return true;
    }
    if (
      leadZero &&
      v6[5] === 0xffff &&
      ((v6[6]! & 0xff00) === 0x7f00 || (v6[6] === 0 && v6[7] === 0))
    ) {
      return true;
    }
  }
  return false;
}

export function isLoopbackHost(host: string): boolean {
  const h = normalizeHost(host);
  if (!h) return false;
  const v4 = parseFlexibleIpv4(h);
  const v6 = v4 === null ? parseIpv6(h) : null;
  return isLoopbackParsed(h, v4, v6);
}

function matchDomainOrSub(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function matchesTailnetTarget(
  h: string,
  v4: number | null,
  v6: number[] | null,
  engine: TargetRouteContext["engine"]
): boolean {
  if (v4 !== null || v6 !== null) {
    return ipInCidrs(v4, v6, [...TAILSCALE_BASE_CIDRS, ...engine.acceptedSubnets]);
  }

  const domains = new Set<string>(["ts.net"]);
  const suffix = normalizeHost(engine.magicDnsSuffix);
  if (suffix) domains.add(suffix);
  for (const sd of [...engine.searchDomains, ...(engine.splitDnsDomains ?? [])]) {
    const norm = normalizeHost(sd);
    if (norm) domains.add(norm);
  }

  const shortNames = new Set<string>();
  const nodes = engine.selfNode ? [engine.selfNode, ...engine.peers] : [...engine.peers];
  for (const p of nodes) {
    const short = normalizeHost(getNodeShortName(p, engine.magicDnsSuffix));
    if (short && !short.includes(".")) {
      shortNames.add(short);
    }
    const dns = normalizeHost(p.dnsName);
    if (dns && dns.includes(".")) {
      domains.add(dns);
    }
  }

  for (const d of domains) {
    if (matchDomainOrSub(h, d)) return true;
  }
  if (!h.includes(".") && shortNames.has(h)) {
    return true;
  }
  return false;
}

/**
 * Pure routing decision matching TsProxy's browser proxy-mode semantics so the
 * localhost Corp Relay v4 SSH/SFTP relay routes consistently with Chrome tabs.
 */
export function decideTargetRoute(host: string, ctx: TargetRouteContext): TargetRouteDecision {
  const h = normalizeHost(host);
  if (!h) {
    return { action: "block", reason: "Loopback target blocked: empty host" };
  }

  const v4 = parseFlexibleIpv4(h);
  const v6 = v4 === null ? parseIpv6(h) : null;
  if (isLoopbackParsed(h, v4, v6)) {
    return { action: "block", reason: "Loopback target blocked" };
  }

  const { proxyMode, failClosed, engine } = ctx;

  if (proxyMode === "default" || proxyMode === "direct") {
    return { action: "direct", reason: `Proxy mode is ${proxyMode}` };
  }

  const isTailnet = matchesTailnetTarget(h, v4, v6, engine);

  if (proxyMode === "tailnet" || proxyMode === "combined") {
    if (!isTailnet) {
      return { action: "direct", reason: `Non-tailnet target in ${proxyMode} mode` };
    }
    if (failClosed) {
      return { action: "block", reason: "Fail-closed active for tailnet target" };
    }
    if (engine.backendState !== "Running") {
      return { action: "block", reason: `Tailscale backend is ${engine.backendState}` };
    }
    return { action: "tailscale", reason: `Tailnet target in ${proxyMode} mode` };
  }

  // exit_node mode:
  // Check Tailscale CGNAT/ULA + accepted subnets BEFORE LAN CIDRs so
  // fd7a:115c:a1e0::/48 (inside fc00::/7) and advertised subnets never bypass Tailscale.
  if (isTailnet) {
    if (failClosed) {
      return { action: "block", reason: "Fail-closed active for tailnet target" };
    }
    if (engine.backendState !== "Running") {
      return { action: "block", reason: `Tailscale backend is ${engine.backendState}` };
    }
    return { action: "tailscale", reason: "Tailnet target in exit_node mode" };
  }

  if ((v4 !== null || v6 !== null) && ipInCidrs(v4, v6, LAN_CIDRS)) {
    if (engine.prefs.allowLan && !failClosed) {
      return { action: "direct", reason: "LAN target allowed in exit_node mode" };
    }
  }

  if (failClosed) {
    return { action: "block", reason: "Fail-closed active in exit_node mode" };
  }
  if (engine.backendState !== "Running") {
    return { action: "block", reason: `Tailscale backend is ${engine.backendState}` };
  }
  if (!engine.activeExitNode) {
    return { action: "block", reason: "No active exit node selected" };
  }
  return { action: "tailscale", reason: "Exit node active" };
}
