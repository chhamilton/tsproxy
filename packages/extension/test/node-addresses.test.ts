import { describe, expect, it } from "vitest";
import { extractNodeAddresses, summarizeNodeAddresses } from "../src/popup/node-addresses.js";

describe("node-addresses", () => {
  it("extracts dual-stack MagicDNS node with IPv4, IPv6, FQDN, and short name", () => {
    const summary = summarizeNodeAddresses({
      hostName: "router-east",
      dnsName: "router-east.tail-test.ts.net",
      tailscaleIps: ["100.64.0.71", "fd7a:115c:a1e0::1234"],
    });

    expect(summary.all).toEqual([
      { kind: "ipv4", label: "IPv4", value: "100.64.0.71" },
      { kind: "ipv6", label: "IPv6", value: "fd7a:115c:a1e0::1234" },
      { kind: "fqdn", label: "MagicDNS", value: "router-east.tail-test.ts.net" },
      { kind: "short", label: "Short name", value: "router-east" },
    ]);
    expect(summary.primaryIp?.value).toBe("100.64.0.71");
    expect(summary.primaryHost?.value).toBe("router-east.tail-test.ts.net");
    expect(summary.hasExtraAddresses).toBe(true);
  });

  it("strips trailing dot on MagicDNS FQDN for IPv4-only node", () => {
    const summary = summarizeNodeAddresses({
      hostName: "peer-alpha",
      dnsName: "peer-alpha.tail-e2e.ts.net.",
      tailscaleIps: ["100.64.0.10"],
    });

    expect(summary.all).toEqual([
      { kind: "ipv4", label: "IPv4", value: "100.64.0.10" },
      { kind: "fqdn", label: "MagicDNS", value: "peer-alpha.tail-e2e.ts.net" },
      { kind: "short", label: "Short name", value: "peer-alpha" },
    ]);
    expect(summary.primaryIp?.value).toBe("100.64.0.10");
    expect(summary.primaryHost?.value).toBe("peer-alpha.tail-e2e.ts.net");
    expect(summary.hasExtraAddresses).toBe(true);
  });

  it("uses Hostname label when MagicDNS is disabled", () => {
    const summary = summarizeNodeAddresses({
      hostName: "nas-box",
      dnsName: "",
      tailscaleIps: ["100.64.0.42"],
    });

    expect(summary.all).toEqual([
      { kind: "ipv4", label: "IPv4", value: "100.64.0.42" },
      { kind: "short", label: "Hostname", value: "nas-box" },
    ]);
    expect(summary.primaryIp?.value).toBe("100.64.0.42");
    expect(summary.primaryHost?.value).toBe("nas-box");
    expect(summary.hasExtraAddresses).toBe(false);
  });

  it("uses MagicDNS short label on conflict-renamed nodes", () => {
    const all = extractNodeAddresses({
      hostName: "Box",
      dnsName: "box-1.tail.ts.net",
      tailscaleIps: ["100.64.0.5"],
    });

    expect(all).toEqual([
      { kind: "ipv4", label: "IPv4", value: "100.64.0.5" },
      { kind: "fqdn", label: "MagicDNS", value: "box-1.tail.ts.net" },
      { kind: "short", label: "Short name", value: "box-1" },
    ]);
  });

  it("selects IPv6 as primaryIp on IPv6-only nodes", () => {
    const summary = summarizeNodeAddresses({
      hostName: "v6-node",
      dnsName: "",
      tailscaleIps: ["fd7a:115c:a1e0::99"],
    });

    expect(summary.primaryIp).toEqual({
      kind: "ipv6",
      label: "IPv6",
      value: "fd7a:115c:a1e0::99",
    });
    expect(summary.primaryHost).toEqual({
      kind: "short",
      label: "Hostname",
      value: "v6-node",
    });
    expect(summary.hasExtraAddresses).toBe(false);
  });

  it("deduplicates entries, normalizes whitespace, and handles empty nodes", () => {
    const deduped = extractNodeAddresses({
      hostName: "  dup  ",
      dnsName: "  dup.tail.ts.net.  ",
      tailscaleIps: [" 100.64.0.1 ", "100.64.0.1", "FD7A:115C::1", "fd7a:115c::1", "  "],
    });
    expect(deduped).toEqual([
      { kind: "ipv4", label: "IPv4", value: "100.64.0.1" },
      { kind: "ipv6", label: "IPv6", value: "FD7A:115C::1" },
      { kind: "fqdn", label: "MagicDNS", value: "dup.tail.ts.net" },
      { kind: "short", label: "Short name", value: "dup" },
    ]);

    const empty = summarizeNodeAddresses({
      hostName: "   ",
      dnsName: "",
      tailscaleIps: [],
    });
    expect(empty).toEqual({
      all: [],
      primaryIp: null,
      primaryHost: null,
      hasExtraAddresses: false,
    });
  });
});
