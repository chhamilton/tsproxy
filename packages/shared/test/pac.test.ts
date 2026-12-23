import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { cidrsOverlap } from "../src/cidr.js";
import { analyzeCombinedRoutes, generatePacScript } from "../src/pac.js";
import {
  DEFAULT_CONTROL_URL,
  EngineStatus,
  defaultTailscalePrefs,
  formatCountdown,
  getNodeShortName,
  getNodeTailnetName,
  isAllowedBrowseUrl,
  isValidControlUrl,
  normalizeControlUrlPref,
  resolveControlUrl,
  sanitizeStatusForReadonly,
  validateRemoteEngineStatus,
} from "../src/types.js";

function makeEngine(overrides: Partial<EngineStatus>): EngineStatus {
  const prefs = { ...defaultTailscalePrefs(), ...(overrides.prefs ?? {}) };
  return {
    instanceId: "eng-1",
    label: "Personal",
    engineMode: "tailscale",
    backendState: "Running",
    controlUrl: resolveControlUrl(prefs.controlUrl),
    magicDnsSuffix: "tail111.ts.net",
    searchDomains: ["corp.internal"],
    derpHosts: ["derp1.tailscale.com"],
    socksPort: 41001,
    controlPort: 31111,
    selfNode: {
      id: "self-1",
      hostName: "chromebook",
      dnsName: "chromebook.tail111.ts.net",
      tailscaleIps: ["100.64.0.10", "fd7a:115c:a1e0::10"],
      os: "linux",
      online: true,
      exitNodeOption: false,
      exitNodeActive: false,
      primaryRoutes: [],
    },
    peers: [
      {
        id: "peer-1",
        hostName: "alpha-nas",
        dnsName: "alpha-nas.tail111.ts.net",
        tailscaleIps: ["100.64.0.11", "fd7a:115c:a1e0::11"],
        os: "linux",
        online: true,
        exitNodeOption: true,
        exitNodeActive: false,
        primaryRoutes: ["10.10.0.0/16"],
      },
    ],
    acceptedSubnets: ["10.10.0.0/16"],
    activeExitNode: null,
    prefs,
    ...overrides,
  };
}

function evalPac(pacCode: string, host: string, url = `https://${host}/`): string {
  expect(pacCode).not.toMatch(/\bdnsResolve\b/);
  expect(pacCode).not.toMatch(/\bisInNet\b/);

  const context: Record<string, unknown> = {};
  vm.createContext(context);
  vm.runInContext(pacCode, context);
  const fn = context["FindProxyForURL"] as (u: string, h: string) => string;
  return fn(url, host);
}

describe("CIDR overlap & PAC routing", () => {
  it("detects overlapping and disjoint IPv4/IPv6 CIDRs accurately", () => {
    expect(cidrsOverlap("10.0.0.0/8", "10.1.2.0/24")).toBe(true);
    expect(cidrsOverlap("10.0.0.0/9", "10.128.0.0/9")).toBe(false);
    expect(cidrsOverlap("192.168.1.0/24", "192.168.2.0/24")).toBe(false);
    expect(cidrsOverlap("fd7a:115c:a1e0::/48", "fd7a:115c:a1e0:1234::/64")).toBe(true);
    expect(cidrsOverlap("fd7a:115c:a1e0::/48", "fd7a:115c:a1e1::/48")).toBe(false);
    expect(cidrsOverlap("10.0.0.0/8", "fd7a::/48")).toBe(false);
  });

  it("generates tailnet-mode PAC with Headscale/DERP exemptions and no dnsResolve", () => {
    const engine = makeEngine({
      prefs: {
        ...defaultTailscalePrefs(),
        controlUrl: "https://hs.example.org:8443",
      },
      controlUrl: "https://hs.example.org:8443",
      derpHosts: ["derp99.tailscale.com"],
    });

    const pac = generatePacScript({ mode: "tailnet", activeEngine: engine });
    expect(evalPac(pac, "127.0.0.1")).toBe("DIRECT");
    expect(evalPac(pac, "localhost")).toBe("DIRECT");
    expect(evalPac(pac, "[::1]")).toBe("DIRECT");
    expect(evalPac(pac, "hs.example.org")).toBe("DIRECT");
    expect(evalPac(pac, "controlplane.tailscale.com")).toBe("DIRECT");
    expect(evalPac(pac, "derp99.tailscale.com")).toBe("DIRECT");

    expect(evalPac(pac, "alpha-nas.tail111.ts.net.")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pac, "alpha-nas")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pac, "git.corp.internal")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pac, "100.64.5.9")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pac, "[fd7a:115c:a1e0::11]")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pac, "10.10.42.7")).toBe("SOCKS5 127.0.0.1:41001");

    expect(evalPac(pac, "example.com")).toBe("DIRECT");
    expect(evalPac(pac, "192.168.1.50")).toBe("DIRECT");
  });

  it("handles exit_node mode including allowLan while keeping Tailscale ULA proxied", () => {
    const base = makeEngine({
      activeExitNode: { id: "peer-1", label: "alpha-nas" },
      acceptedSubnets: ["10.10.0.0/16"],
    });

    const pacAllowLan = generatePacScript({
      mode: "exit_node",
      activeEngine: { ...base, prefs: { ...base.prefs, allowLan: true } },
    });
    expect(evalPac(pacAllowLan, "127.0.0.1")).toBe("DIRECT");
    expect(evalPac(pacAllowLan, "derp1.tailscale.com")).toBe("DIRECT");
    expect(evalPac(pacAllowLan, "192.168.1.10")).toBe("DIRECT");
    expect(evalPac(pacAllowLan, "172.16.4.5")).toBe("DIRECT");
    expect(evalPac(pacAllowLan, "fe80::1")).toBe("DIRECT");
    expect(evalPac(pacAllowLan, "fd00::1")).toBe("DIRECT");
    // Tailscale ULA inside fc00::/7 must STILL route via SOCKS5, as must accepted subnets!
    expect(evalPac(pacAllowLan, "[fd7a:115c:a1e0::11]")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pacAllowLan, "100.64.0.11")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pacAllowLan, "10.10.5.5")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pacAllowLan, "example.com")).toBe("SOCKS5 127.0.0.1:41001");

    const pacNoLan = generatePacScript({
      mode: "exit_node",
      activeEngine: { ...base, prefs: { ...base.prefs, allowLan: false } },
    });
    expect(evalPac(pacNoLan, "192.168.1.10")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pacNoLan, "127.0.0.1")).toBe("DIRECT");
  });

  it("routes non-conflicting multi-tailnets in combined mode", () => {
    const engA = makeEngine({
      instanceId: "eng-a",
      label: "Personal",
      socksPort: 41001,
      magicDnsSuffix: "tailA.ts.net",
      searchDomains: ["home.arpa"],
      acceptedSubnets: ["10.10.0.0/16"],
    });
    const engB = makeEngine({
      instanceId: "eng-b",
      label: "Work",
      socksPort: 41002,
      magicDnsSuffix: "tailB.ts.net",
      searchDomains: ["work.internal"],
      derpHosts: ["derp2.tailscale.com"],
      selfNode: {
        id: "self-2",
        hostName: "work-book",
        dnsName: "work-book.tailB.ts.net",
        tailscaleIps: ["100.64.0.20", "fd7a:115c:a1e0::20"],
        os: "linux",
        online: true,
        exitNodeOption: false,
        exitNodeActive: false,
        primaryRoutes: [],
      },
      peers: [
        {
          id: "peer-b1",
          hostName: "beta-db",
          dnsName: "beta-db.tailB.ts.net",
          tailscaleIps: ["100.64.0.21", "fd7a:115c:a1e0::21"],
          os: "linux",
          online: true,
          exitNodeOption: false,
          exitNodeActive: false,
          primaryRoutes: ["10.20.0.0/16"],
        },
      ],
      acceptedSubnets: ["10.20.0.0/16"],
    });

    const { conflicts } = analyzeCombinedRoutes([engA, engB]);
    expect(conflicts).toEqual([]);

    const pac = generatePacScript({ mode: "combined", allEngines: [engA, engB] });
    expect(evalPac(pac, "alpha-nas.tailA.ts.net")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pac, "alpha-nas")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pac, "100.64.0.11")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pac, "10.10.1.2")).toBe("SOCKS5 127.0.0.1:41001");

    expect(evalPac(pac, "beta-db.tailB.ts.net")).toBe("SOCKS5 127.0.0.1:41002");
    expect(evalPac(pac, "beta-db")).toBe("SOCKS5 127.0.0.1:41002");
    expect(evalPac(pac, "100.64.0.21")).toBe("SOCKS5 127.0.0.1:41002");
    expect(evalPac(pac, "10.20.1.2")).toBe("SOCKS5 127.0.0.1:41002");

    expect(evalPac(pac, "100.64.99.99")).toBe("DIRECT");
    expect(evalPac(pac, "derp2.tailscale.com")).toBe("DIRECT");
    expect(evalPac(pac, "example.com")).toBe("DIRECT");
  });

  it("excludes colliding domains, short hostnames, peer IPs, and overlapping subnets in combined mode", () => {
    const engA = makeEngine({
      instanceId: "eng-a",
      label: "TailnetA",
      socksPort: 41001,
      magicDnsSuffix: "shared.ts.net",
      searchDomains: ["shared.corp"],
      acceptedSubnets: ["10.0.0.0/8", "172.20.0.0/16"],
      peers: [
        {
          id: "pa",
          hostName: "nas",
          dnsName: "nas.tail-a.example",
          tailscaleIps: ["100.64.0.1", "100.64.0.11"],
          os: "linux",
          online: true,
          exitNodeOption: false,
          exitNodeActive: false,
          primaryRoutes: [],
        },
      ],
    });
    const engB = makeEngine({
      instanceId: "eng-b",
      label: "TailnetB",
      socksPort: 41002,
      magicDnsSuffix: "shared.ts.net",
      searchDomains: ["shared.corp"],
      acceptedSubnets: ["10.1.2.0/24", "172.21.0.0/16"],
      selfNode: null,
      peers: [
        {
          id: "pb",
          hostName: "nas",
          dnsName: "nas.tail-b.example",
          tailscaleIps: ["100.64.0.1", "100.64.0.22"],
          os: "linux",
          online: true,
          exitNodeOption: false,
          exitNodeActive: false,
          primaryRoutes: [],
        },
      ],
    });

    const { conflicts } = analyzeCombinedRoutes([engA, engB]);
    const kinds = new Set(conflicts.map((c) => c.kind));
    expect(kinds).toEqual(
      new Set(["magic_dns_suffix", "search_domain", "peer_ip", "short_hostname", "subnet_overlap"])
    );

    const pac = generatePacScript({ mode: "combined", allEngines: [engA, engB] });
    // Colliding items fail safe to DIRECT instead of guessing an engine
    expect(evalPac(pac, "box.shared.ts.net")).toBe("DIRECT");
    expect(evalPac(pac, "git.shared.corp")).toBe("DIRECT");
    expect(evalPac(pac, "nas")).toBe("DIRECT");
    expect(evalPac(pac, "100.64.0.1")).toBe("DIRECT");
    expect(evalPac(pac, "10.1.2.5")).toBe("DIRECT");
    expect(evalPac(pac, "10.99.0.1")).toBe("DIRECT");

    // Non-colliding items STILL route accurately!
    expect(evalPac(pac, "nas.tail-a.example")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pac, "100.64.0.11")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pac, "172.20.1.1")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pac, "nas.tail-b.example")).toBe("SOCKS5 127.0.0.1:41002");
    expect(evalPac(pac, "100.64.0.22")).toBe("SOCKS5 127.0.0.1:41002");
    expect(evalPac(pac, "172.21.1.1")).toBe("SOCKS5 127.0.0.1:41002");
  });

  it("blocks targeted traffic while preserving loopback in fail_closed mode", () => {
    const engine = makeEngine({});
    const exitClosed = generatePacScript({
      mode: "fail_closed",
      failClosedTargetMode: "exit_node",
      allEngines: [engine],
    });
    expect(evalPac(exitClosed, "127.0.0.1")).toBe("DIRECT");
    expect(evalPac(exitClosed, "localhost")).toBe("DIRECT");
    expect(evalPac(exitClosed, "example.com")).toBe("SOCKS5 127.0.0.1:1");

    const tailnetClosed = generatePacScript({
      mode: "fail_closed",
      failClosedTargetMode: "tailnet",
      allEngines: [engine],
    });
    expect(evalPac(tailnetClosed, "127.0.0.1")).toBe("DIRECT");
    expect(evalPac(tailnetClosed, "alpha-nas.tail111.ts.net")).toBe("SOCKS5 127.0.0.1:1");
    expect(evalPac(tailnetClosed, "100.64.0.11")).toBe("SOCKS5 127.0.0.1:1");
    expect(evalPac(tailnetClosed, "10.10.1.5")).toBe("SOCKS5 127.0.0.1:1");
    expect(evalPac(tailnetClosed, "example.com")).toBe("DIRECT");
  });

  it("defaults controlUrl to empty string and resolves Tailscale vs Headscale URLs cleanly", () => {
    expect(defaultTailscalePrefs().controlUrl).toBe("");
    expect(normalizeControlUrlPref("")).toBe("");
    expect(normalizeControlUrlPref("  ")).toBe("");
    expect(normalizeControlUrlPref("https://controlplane.tailscale.com/")).toBe("");
    expect(normalizeControlUrlPref("HTTPS://ControlPlane.Tailscale.com")).toBe("");
    expect(normalizeControlUrlPref("https://hs.example.org")).toBe("https://hs.example.org");
    expect(resolveControlUrl("")).toBe(DEFAULT_CONTROL_URL);
    expect(resolveControlUrl("https://hs.example.org")).toBe("https://hs.example.org");

    const engine = makeEngine({
      prefs: {
        ...defaultTailscalePrefs(),
        controlUrl: "",
      },
      controlUrl: resolveControlUrl(""),
    });
    const pac = generatePacScript({ mode: "tailnet", activeEngine: engine });
    expect(evalPac(pac, "controlplane.tailscale.com")).toBe("DIRECT");
  });

  it("validates controlUrl and browseToUrl schemes strictly", () => {
    expect(isValidControlUrl("")).toBe(true);
    expect(isValidControlUrl("https://hs.example.org")).toBe(true);
    expect(isValidControlUrl("http://127.0.0.1:8080")).toBe(true);
    expect(isValidControlUrl("javascript:alert(1)")).toBe(false);
    expect(isValidControlUrl("chrome://settings")).toBe(false);
    expect(isValidControlUrl("ftp://example.com")).toBe(false);
    expect(isValidControlUrl("not a url")).toBe(false);

    expect(isAllowedBrowseUrl("https://login.tailscale.com/a/123", "")).toBe(true);
    expect(isAllowedBrowseUrl("https://hs.example.org/auth", "https://hs.example.org")).toBe(true);
    expect(isAllowedBrowseUrl("http://hs.local:8080/register", "http://hs.local:8080")).toBe(true);
    expect(isAllowedBrowseUrl("http://192.168.1.1/admin", "http://hs.local:8080")).toBe(false);
    expect(isAllowedBrowseUrl("http://hs.local:9090/register", "http://hs.local:8080")).toBe(false);
    expect(isAllowedBrowseUrl("http://login.tailscale.com/a/123", "https://controlplane.tailscale.com")).toBe(false);
    expect(isAllowedBrowseUrl("javascript:alert(1)", "http://hs.local:8080")).toBe(false);
    expect(isAllowedBrowseUrl("chrome://settings", "http://hs.local:8080")).toBe(false);
    expect(isAllowedBrowseUrl("file:///etc/passwd", "http://hs.local:8080")).toBe(false);
    expect(isAllowedBrowseUrl("chrome-extension://abc/index.html", "http://hs.local:8080")).toBe(false);
  });

  it("treats unspecified, expanded IPv6, and IPv4-mapped loopback addresses as DIRECT in exit_node and fail_closed", () => {
    const engine = makeEngine({
      activeExitNode: { id: "exit-1", label: "exit" },
    });
    const exitPac = generatePacScript({ mode: "exit_node", activeEngine: engine });
    const closedPac = generatePacScript({
      mode: "fail_closed",
      failClosedTargetMode: "exit_node",
      allEngines: [engine],
    });
    for (const host of [
      "0.0.0.0",
      "::",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:0:0",
    ]) {
      expect(evalPac(exitPac, host), `exit_node ${host}`).toBe("DIRECT");
      expect(evalPac(closedPac, host), `fail_closed ${host}`).toBe("DIRECT");
    }
  });

  it("routes splitDnsDomains via SOCKS5 in tailnet, combined, and fail_closed modes and flags conflicts", () => {
    const engA = makeEngine({
      instanceId: "eng-a",
      socksPort: 41001,
      searchDomains: [],
      splitDnsDomains: ["internal.corp", "shared.split"],
    });
    const engB = makeEngine({
      instanceId: "eng-b",
      socksPort: 41002,
      magicDnsSuffix: "tail222.ts.net",
      searchDomains: [],
      splitDnsDomains: ["lab.home", "shared.split"],
      selfNode: null,
      peers: [],
      acceptedSubnets: [],
    });

    const tailnetPac = generatePacScript({ mode: "tailnet", activeEngine: engA });
    expect(evalPac(tailnetPac, "db.internal.corp")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(tailnetPac, "internal.corp")).toBe("SOCKS5 127.0.0.1:41001");

    const { conflicts } = analyzeCombinedRoutes([engA, engB]);
    expect(conflicts.some((c) => c.kind === "search_domain" && c.value === "shared.split")).toBe(true);

    const combinedPac = generatePacScript({ mode: "combined", allEngines: [engA, engB] });
    expect(evalPac(combinedPac, "db.internal.corp")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(combinedPac, "gw.lab.home")).toBe("SOCKS5 127.0.0.1:41002");
    expect(evalPac(combinedPac, "x.shared.split")).toBe("DIRECT");

    const failClosedPac = generatePacScript({
      mode: "fail_closed",
      failClosedTargetMode: "tailnet",
      allEngines: [engA],
    });
    expect(evalPac(failClosedPac, "db.internal.corp")).toBe("SOCKS5 127.0.0.1:1");
  });

  it("uses MagicDNS tailnet names instead of raw OS hostnames for display and short-name PAC routing", () => {
    const renamed = {
      id: "n1",
      hostName: "GatewayBox",
      dnsName: "router-west.tail-test.ts.net",
    };
    expect(getNodeTailnetName(renamed, "tail-test.ts.net")).toBe("router-west");
    expect(getNodeShortName(renamed, "tail-test.ts.net")).toBe("router-west");

    const external = {
      id: "n2",
      hostName: "friend-box",
      dnsName: "friend.other.ts.net",
    };
    expect(getNodeTailnetName(external, "tail-test.ts.net")).toBe("friend.other.ts.net");
    expect(getNodeShortName(external, "tail-test.ts.net")).toBe("friend-box");

    const noMagicDns = {
      id: "n3",
      hostName: "GatewayBox",
      dnsName: "",
    };
    expect(getNodeTailnetName(noMagicDns, "tail-test.ts.net")).toBe("GatewayBox");
    expect(getNodeShortName(noMagicDns, "tail-test.ts.net")).toBe("GatewayBox");

    const eng = makeEngine({
      magicDnsSuffix: "tail-test.ts.net",
      socksPort: 41001,
      peers: [
        {
          id: "n1",
          hostName: "GatewayBox",
          dnsName: "router-west.tail-test.ts.net",
          tailscaleIps: ["100.64.0.10"],
          os: "freebsd",
          online: true,
          exitNodeOption: true,
          exitNodeActive: false,
          primaryRoutes: [],
        },
      ],
    });
    const pac = generatePacScript({ mode: "tailnet", activeEngine: eng });
    expect(evalPac(pac, "router-west")).toBe("SOCKS5 127.0.0.1:41001");
    expect(evalPac(pac, "gatewaybox")).toBe("DIRECT");
  });

  it("formats countdown timers cleanly", () => {
    expect(formatCountdown(0)).toBe("0:00");
    expect(formatCountdown(-5000)).toBe("0:00");
    expect(formatCountdown(1)).toBe("0:01");
    expect(formatCountdown(65_000)).toBe("1:05");
    expect(formatCountdown(300_000)).toBe("5:00");
  });

  it("validates remote EngineStatus, redacts readonly diagnostics, and guards PAC generation", () => {
    const valid = makeEngine({
      instanceId: "remote-a",
      socksDiag: {
        totalConnections: 5,
        activeConnections: 1,
        lastError: "Dial secret-host.internal:443 failed",
        lastErrorAt: 123,
      },
      wsDiag: {
        listening: true,
        port: 61234,
        lastError: null,
        lastReject: "Forbidden command from profile X",
        totalAccepted: 2,
      },
      pendingInvite: { uri: "tsproxy://v2/secret", seq: 1, createdAt: 1, expiresAt: 2 },
    });

    const sanitized = sanitizeStatusForReadonly(valid);
    expect(sanitized.pendingInvite).toBeUndefined();
    expect(sanitized.socksDiag?.lastError).toBeNull();
    expect(sanitized.socksDiag?.lastErrorAt).toBeNull();
    expect(sanitized.wsDiag?.lastReject).toBeNull();

    // Accepts matching instanceId and strips admin/diag leakage
    const validated = validateRemoteEngineStatus(valid, "remote-a");
    expect(validated).not.toBeNull();
    expect(validated?.pendingInvite).toBeUndefined();
    expect(validated?.socksDiag?.lastError).toBeNull();
    expect(validated?.wsDiag?.lastReject).toBeNull();

    // Rejects mismatched instanceId, string socksPort injection, missing arrays
    expect(validateRemoteEngineStatus(valid, "other-id")).toBeNull();
    expect(
      validateRemoteEngineStatus({ ...valid, socksPort: "1; PROXY attacker.example:8080" }, "remote-a")
    ).toBeNull();
    expect(validateRemoteEngineStatus({ ...valid, peers: "not-an-array" }, "remote-a")).toBeNull();

    // generatePacScript rejects non-integer socksPort
    expect(() =>
      generatePacScript({
        mode: "tailnet",
        activeEngine: makeEngine({ socksPort: "1; PROXY evil:80" as unknown as number }),
      })
    ).toThrow(/socksPort/);

    // fail_closed survives malformed engine objects without throwing TypeError
    const malformed = { instanceId: "bad" } as unknown as EngineStatus;
    const closedPac = generatePacScript({
      mode: "fail_closed",
      failClosedTargetMode: "tailnet",
      allEngines: [malformed],
    });
    expect(evalPac(closedPac, "100.64.0.1")).toBe("SOCKS5 127.0.0.1:1");
  });

  it("handles same-engine DNS overlap, cross-category conflicts, fail_closed selfNode/FQDNs, and bare dot magicDnsSuffix", () => {
    // Same engine listing example.com in searchDomains and sub.example.com in splitDnsDomains is NOT a conflict
    const sameEngine = makeEngine({
      instanceId: "eng-1",
      label: "One",
      magicDnsSuffix: "alpha.ts.net",
      searchDomains: ["corp.example"],
      splitDnsDomains: ["sub.corp.example"],
      socksPort: 40001,
    });
    const noSelfConflict = analyzeCombinedRoutes([sameEngine]);
    expect(noSelfConflict.conflicts).toEqual([]);
    expect(noSelfConflict.routes[0]?.domains).toEqual(
      expect.arrayContaining(["alpha.ts.net", "corp.example", "sub.corp.example"])
    );

    // Cross-category conflict between engine A magicDnsSuffix and engine B searchDomains
    const engA = makeEngine({
      instanceId: "eng-a",
      label: "A",
      magicDnsSuffix: "team.internal",
      searchDomains: [],
      socksPort: 40001,
    });
    const engB = makeEngine({
      instanceId: "eng-b",
      label: "B",
      magicDnsSuffix: "other.ts.net",
      searchDomains: ["app.team.internal"],
      socksPort: 40002,
    });
    const cross = analyzeCombinedRoutes([engA, engB]);
    expect(cross.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "search_domain",
          value: "team.internal <-> app.team.internal",
        }),
      ])
    );
    expect(cross.routes.find((r) => r.engineId === "eng-a")?.domains).not.toContain("team.internal");
    expect(cross.routes.find((r) => r.engineId === "eng-b")?.domains).not.toContain("app.team.internal");

    // fail_closed includes selfNode short name and external peer FQDN
    const fcPac = generatePacScript({
      mode: "fail_closed",
      failClosedTargetMode: "tailnet",
      allEngines: [
        makeEngine({
          instanceId: "eng-fc",
          magicDnsSuffix: "my.ts.net",
          selfNode: {
            id: "self",
            hostName: "my-laptop",
            dnsName: "my-laptop.my.ts.net.",
            tailscaleIps: ["100.64.0.10"],
            online: true,
          },
          peers: [
            {
              id: "p1",
              hostName: "ext",
              dnsName: "ext-service.custom.org.",
              tailscaleIps: ["100.64.0.20"],
              online: true,
            },
          ],
        }),
      ],
    });
    expect(evalPac(fcPac, "my-laptop")).toBe("SOCKS5 127.0.0.1:1");
    expect(evalPac(fcPac, "ext-service.custom.org")).toBe("SOCKS5 127.0.0.1:1");

    // tailnet mode ignores bare "." magicDnsSuffix so it does not match every host
    const tailPac = generatePacScript({
      mode: "tailnet",
      activeEngine: makeEngine({
        magicDnsSuffix: ".",
        searchDomains: [],
        peers: [],
        socksPort: 40001,
      }),
    });
    expect(evalPac(tailPac, "public.example.com")).toBe("DIRECT");
  });
});
