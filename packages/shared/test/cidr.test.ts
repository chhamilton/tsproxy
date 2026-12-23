import { describe, expect, it } from "vitest";
import {
  cidrsOverlap,
  extractHostnameFromUrl,
  ipInCidrs,
  isIpLiteral,
  normalizeHost,
  parseCidr,
  parseFlexibleIpv4,
  parseIpv4,
  parseIpv4Cidr,
  parseIpv6,
  parseIpv6Cidr,
  v4InParsedCidr,
  v6InParsedCidr,
} from "../src/cidr.js";

describe("shared/cidr", () => {
  it("normalizes hosts and extracts hostnames from URLs", () => {
    expect(normalizeHost("  [FE80::1%eth0]  ")).toBe("fe80::1");
    expect(normalizeHost("Example.COM...")).toBe("example.com");
    expect(extractHostnameFromUrl("https://HOST.Example.com:8443/path")).toBe("host.example.com");
    expect(extractHostnameFromUrl("not-a-url")).toBeNull();
  });

  it("parses strict and flexible IPv4 addresses", () => {
    expect(parseIpv4("100.64.0.1")).toBe(((100 << 24) | (64 << 16) | 1) >>> 0);
    expect(parseIpv4("010.0.0.1")).toBeNull();
    expect(parseIpv4("256.0.0.1")).toBeNull();
    expect(parseIpv4("1.2.3")).toBeNull();

    // Non-canonical octal, hex, and integer forms via WHATWG URL parsing
    expect(parseFlexibleIpv4("0177.0.0.1")).toBe(0x7f000001);
    expect(parseFlexibleIpv4("0x7f000001")).toBe(0x7f000001);
    expect(parseFlexibleIpv4("2130706433")).toBe(0x7f000001);
    expect(parseFlexibleIpv4("127.0.0.1:8080")).toBeNull();
    expect(parseFlexibleIpv4("::1")).toBeNull();
    expect(parseFlexibleIpv4("not-an-ip")).toBeNull();
  });

  it("parses IPv4 CIDRs and checks membership", () => {
    const cidr = parseIpv4Cidr("100.64.12.34/10");
    expect(cidr).toEqual({
      family: 4,
      net: ((100 << 24) | (64 << 16)) >>> 0,
      mask: 0xffc00000,
      prefix: 10,
    });
    expect(parseIpv4Cidr("0.0.0.0/0")?.mask).toBe(0);
    expect(parseIpv4Cidr("10.0.0.0")).toBeNull();
    expect(parseIpv4Cidr("10.0.0.0/33")).toBeNull();
    expect(parseIpv4Cidr("10.0.0.0/08")).toBeNull();
    expect(parseIpv4Cidr("bad/24")).toBeNull();

    expect(v4InParsedCidr(parseIpv4("100.127.255.255")!, cidr!)).toBe(true);
    expect(v4InParsedCidr(parseIpv4("100.128.0.0")!, cidr!)).toBe(false);
  });

  it("parses IPv6 addresses, CIDRs, and checks membership", () => {
    expect(parseIpv6("::1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIpv6("::ffff:127.0.0.1")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 0x0001]);
    expect(parseIpv6("2001:0db8:0000:0000:0000:0000:0000:0001")).toEqual([
      0x2001, 0x0db8, 0, 0, 0, 0, 0, 1,
    ]);
    expect(parseIpv6("2001::1::2")).toBeNull();
    expect(parseIpv6("1:2:3:4:5:6:7:8:9")).toBeNull();
    expect(parseIpv6("1:2:3:4:5:6:7")).toBeNull();
    expect(parseIpv6("1:2:3:4:5:6:7:gggg")).toBeNull();
    expect(parseIpv6("::ffff:999.0.0.1")).toBeNull();
    expect(parseIpv6("1.2.3.4")).toBeNull();

    const v6Cidr = parseIpv6Cidr("fd7a:115c:a1e0::1234/48");
    expect(v6Cidr).toEqual({
      family: 6,
      words: [0xfd7a, 0x115c, 0xa1e0, 0, 0, 0, 0, 0],
      prefix: 48,
    });
    expect(parseIpv6Cidr("fd7a::/129")).toBeNull();
    expect(parseIpv6Cidr("fd7a::")).toBeNull();
    expect(parseIpv6Cidr("fd7a::/04")).toBeNull();
    expect(parseIpv6Cidr("invalid:::/48")).toBeNull();

    const partial = parseIpv6Cidr("fe80::/10")!;
    expect(v6InParsedCidr(parseIpv6("febf::1")!, partial)).toBe(true);
    expect(v6InParsedCidr(parseIpv6("fec0::1")!, partial)).toBe(false);
    expect(v6InParsedCidr(parseIpv6("fe80::1")!, parseCidr("10.0.0.0/8")!)).toBe(false);
    expect(v4InParsedCidr(parseIpv4("10.0.0.1")!, partial)).toBe(false);
  });

  it("handles parseCidr, isIpLiteral, cidrsOverlap, and ipInCidrs", () => {
    expect(parseCidr("10.0.0.0/8")?.family).toBe(4);
    expect(parseCidr("fd7a:115c:a1e0::/48")?.family).toBe(6);

    expect(isIpLiteral("10.0.0.1")).toBe(true);
    expect(isIpLiteral("::1")).toBe(true);
    expect(isIpLiteral("example.com")).toBe(false);

    expect(cidrsOverlap("10.0.0.0/8", "10.10.0.0/16")).toBe(true);
    expect(cidrsOverlap("10.0.0.0/16", "10.1.0.0/16")).toBe(false);
    expect(cidrsOverlap("fd7a:115c:a1e0::/48", "fd7a:115c:a1e0:1::/64")).toBe(true);
    expect(cidrsOverlap("fd7a:115c:a1e0::/48", "fd7a:115c:a1e1::/48")).toBe(false);
    expect(cidrsOverlap("10.0.0.0/8", "fd7a::/16")).toBe(false);
    expect(cidrsOverlap("bad", "10.0.0.0/8")).toBe(false);

    expect(ipInCidrs(parseIpv4("192.168.1.5"), null, ["invalid", "192.168.0.0/16"])).toBe(true);
    expect(ipInCidrs(null, parseIpv6("fd7a:115c:a1e0::1"), ["10.0.0.0/8", "fd7a:115c:a1e0::/48"])).toBe(
      true
    );
    expect(ipInCidrs(parseIpv4("8.8.8.8"), null, ["10.0.0.0/8", "fd7a::/16"])).toBe(false);
  });
});
