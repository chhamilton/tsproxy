import { PeerInfo } from "@tsproxy/shared";

export type CopyableAddressKind = "ipv4" | "ipv6" | "fqdn" | "short";

export interface CopyableAddress {
  kind: CopyableAddressKind;
  label: string;
  value: string;
}

export interface NodeAddressSummary {
  all: CopyableAddress[];
  primaryIp: CopyableAddress | null;
  primaryHost: CopyableAddress | null;
  hasExtraAddresses: boolean;
}

export function extractNodeAddresses(
  node: Pick<PeerInfo, "hostName" | "dnsName" | "tailscaleIps">
): CopyableAddress[] {
  const result: CopyableAddress[] = [];
  const seen = new Set<string>();

  const pushUnique = (kind: CopyableAddressKind, label: string, raw: string) => {
    const value = raw.trim();
    if (!value) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push({ kind, label, value });
  };

  const trimmedIps = (node.tailscaleIps ?? []).map((ip) => ip.trim()).filter(Boolean);
  for (const ip of trimmedIps) {
    if (!ip.includes(":")) {
      pushUnique("ipv4", "IPv4", ip);
    }
  }
  for (const ip of trimmedIps) {
    if (ip.includes(":")) {
      pushUnique("ipv6", "IPv6", ip);
    }
  }

  const fqdn = (node.dnsName ?? "").trim().replace(/\.+$/, "");
  if (fqdn && fqdn.includes(".")) {
    pushUnique("fqdn", "MagicDNS", fqdn);
  }

  if (fqdn) {
    const magicShort = fqdn.split(".")[0]?.trim() ?? "";
    if (magicShort) {
      pushUnique("short", "Short name", magicShort);
    }
  } else {
    const hostName = (node.hostName ?? "").trim();
    if (hostName) {
      pushUnique("short", "Hostname", hostName);
    }
  }

  return result;
}

export function summarizeNodeAddresses(
  node: Pick<PeerInfo, "hostName" | "dnsName" | "tailscaleIps">
): NodeAddressSummary {
  const all = extractNodeAddresses(node);
  const primaryIp =
    all.find((a) => a.kind === "ipv4") ?? all.find((a) => a.kind === "ipv6") ?? null;
  const primaryHost =
    all.find((a) => a.kind === "fqdn") ?? all.find((a) => a.kind === "short") ?? null;
  const inlineCount = (primaryIp ? 1 : 0) + (primaryHost ? 1 : 0);
  const hasExtraAddresses = all.length > inlineCount;
  return {
    all,
    primaryIp,
    primaryHost,
    hasExtraAddresses,
  };
}
