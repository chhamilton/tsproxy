import { describe, expect, it } from "vitest";
import { decideTargetRoute, defaultTailscalePrefs, EngineStatus } from "../src/index.js";

function makeEngine(overrides: Partial<EngineStatus> = {}): EngineStatus {
  return {
    instanceId: "inst-1",
    label: "Personal",
    engineMode: "tailscale",
    backendState: "Running",
    controlUrl: "https://controlplane.tailscale.com",
    magicDnsSuffix: "tail-test.ts.net",
    searchDomains: ["site-a.example.org"],
    derpHosts: [],
    socksPort: 40000,
    controlPort: 61001,
    selfNode: {
      id: "self",
      hostName: "chromebook",
      dnsName: "chromebook.tail-test.ts.net",
      tailscaleIps: ["100.64.0.10"],
      os: "chromeos",
      online: true,
      exitNodeOption: false,
      exitNodeActive: false,
      primaryRoutes: [],
    },
    peers: [
      {
        id: "peer-1",
        hostName: "nas",
        dnsName: "nas.tail-test.ts.net",
        tailscaleIps: ["100.64.0.20", "fd7a:115c:a1e0::20"],
        os: "linux",
        online: true,
        exitNodeOption: false,
        exitNodeActive: false,
        primaryRoutes: ["10.200.1.0/24"],
      },
    ],
    acceptedSubnets: ["10.200.1.0/24"],
    activeExitNode: { id: "exit-1", label: "exit-router" },
    prefs: defaultTailscalePrefs(),
    ...overrides,
  };
}

describe("decideTargetRoute", () => {
  it("blocks empty and loopback hosts in every mode", () => {
    const eng = makeEngine();
    for (const proxyMode of ["default", "direct", "tailnet", "combined", "exit_node"] as const) {
      for (const host of ["", "localhost", "foo.localhost", "127.0.0.1", "127.10.20.30", "::1", "[::1]"]) {
        expect(decideTargetRoute(host, { proxyMode, failClosed: false, engine: eng }).action).toBe(
          "block"
        );
      }
    }
  });

  it("passes non-loopback targets directly in default and direct modes even when backend is stopped", () => {
    const stopped = makeEngine({ backendState: "Stopped" });
    for (const proxyMode of ["default", "direct"] as const) {
      expect(decideTargetRoute("100.64.0.20", { proxyMode, failClosed: false, engine: stopped }).action).toBe(
        "direct"
      );
      expect(decideTargetRoute("public.example.com", { proxyMode, failClosed: false, engine: stopped }).action).toBe(
        "direct"
      );
    }
  });

  it("blocks expanded IPv6, unspecified, zone-ID, and IPv4-mapped loopback targets across all modes", () => {
    const eng = makeEngine();
    for (const host of [
      "0.0.0.0",
      "::",
      "0:0:0:0:0:0:0:1",
      "0:0:0:0:0:0:0:0",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:0:0",
      "::1%lo",
      "[::1%lo]",
      "2130706433",
      "127.1",
      "0177.0.0.1",
      "0x7f000001",
      "0",
    ]) {
      expect(
        decideTargetRoute(host, { proxyMode: "tailnet", failClosed: false, engine: eng }).action,
        host
      ).toBe("block");
    }
  });

  it("routes Tailscale IPs, ULA, MagicDNS, search domains, short names, and subnets via Tailscale in tailnet/combined mode", () => {
    const eng = makeEngine();
    for (const proxyMode of ["tailnet", "combined"] as const) {
      for (const host of [
        "100.64.0.20",
        "fd7a:115c:a1e0::20",
        "[fd7a:115c:a1e0::20]",
        "nas.tail-test.ts.net",
        "NAS.TAIL-TEST.TS.NET.",
        "box.ts.net",
        "router.site-a.example.org",
        "nas",
        "10.200.1.45",
      ]) {
        expect(
          decideTargetRoute(host, { proxyMode, failClosed: false, engine: eng }).action,
          `${proxyMode}: ${host}`
        ).toBe("tailscale");
      }

      // Non-tailnet hosts pass through directly
      expect(decideTargetRoute("public.example.com", { proxyMode, failClosed: false, engine: eng }).action).toBe(
        "direct"
      );
      expect(decideTargetRoute("192.168.99.5", { proxyMode, failClosed: false, engine: eng }).action).toBe(
        "direct"
      );
    }
  });

  it("blocks tailnet targets (no silent direct fallback) when backend offline or failClosed is active", () => {
    const stopped = makeEngine({ backendState: "Stopped" });
    expect(decideTargetRoute("100.64.0.20", { proxyMode: "tailnet", failClosed: false, engine: stopped }).action).toBe(
      "block"
    );
    expect(decideTargetRoute("public.example.com", { proxyMode: "tailnet", failClosed: false, engine: stopped }).action).toBe(
      "direct"
    );

    const running = makeEngine();
    expect(decideTargetRoute("nas.tail-test.ts.net", { proxyMode: "tailnet", failClosed: true, engine: running }).action).toBe(
      "block"
    );
    expect(decideTargetRoute("public.example.com", { proxyMode: "tailnet", failClosed: true, engine: running }).action).toBe(
      "direct"
    );
  });

  it("handles exit_node mode with allowLan, ULA precedence over fc00::/7, subnet precedence, and missing exit node", () => {
    const allowLanEng = makeEngine({ prefs: { ...defaultTailscalePrefs(), allowLan: true } });
    // ULA inside fc00::/7 must still route over Tailscale
    expect(
      decideTargetRoute("fd7a:115c:a1e0::20", { proxyMode: "exit_node", failClosed: false, engine: allowLanEng }).action
    ).toBe("tailscale");
    // Accepted subnet 10.200.1.0/24 must route over Tailscale even when allowLan=true
    expect(
      decideTargetRoute("10.200.1.45", { proxyMode: "exit_node", failClosed: false, engine: allowLanEng }).action
    ).toBe("tailscale");
    // Other LAN IPs go direct when allowLan=true
    expect(
      decideTargetRoute("192.168.99.5", { proxyMode: "exit_node", failClosed: false, engine: allowLanEng }).action
    ).toBe("direct");
    expect(
      decideTargetRoute("172.30.0.40", { proxyMode: "exit_node", failClosed: false, engine: allowLanEng }).action
    ).toBe("direct");
    expect(
      decideTargetRoute("public.example.com", { proxyMode: "exit_node", failClosed: false, engine: allowLanEng }).action
    ).toBe("tailscale");

    // When allowLan=false, non-accepted LAN goes through exit node
    const noLanEng = makeEngine({ prefs: { ...defaultTailscalePrefs(), allowLan: false } });
    expect(
      decideTargetRoute("172.30.0.40", { proxyMode: "exit_node", failClosed: false, engine: noLanEng }).action
    ).toBe("tailscale");

    // Fail-closed blocks even LAN in exit_node mode
    expect(
      decideTargetRoute("172.30.0.40", { proxyMode: "exit_node", failClosed: true, engine: allowLanEng }).action
    ).toBe("block");

    // Missing exit node blocks public targets in exit_node mode
    const noExitEng = makeEngine({ activeExitNode: null });
    expect(
      decideTargetRoute("public.example.com", { proxyMode: "exit_node", failClosed: false, engine: noExitEng }).action
    ).toBe("block");
    expect(
      decideTargetRoute("100.64.0.20", { proxyMode: "exit_node", failClosed: false, engine: noExitEng }).action
    ).toBe("tailscale");
  });

  it("routes splitDnsDomains via Tailscale in tailnet and combined modes", () => {
    const eng = makeEngine({ searchDomains: [], splitDnsDomains: ["split.internal"] });
    for (const proxyMode of ["tailnet", "combined"] as const) {
      expect(
        decideTargetRoute("api.split.internal", { proxyMode, failClosed: false, engine: eng }).action
      ).toBe("tailscale");
      expect(
        decideTargetRoute("split.internal", { proxyMode, failClosed: false, engine: eng }).action
      ).toBe("tailscale");
      expect(
        decideTargetRoute("public.example.com", { proxyMode, failClosed: false, engine: eng }).action
      ).toBe("direct");
    }
  });

  it("matches renamed node tailnet short names in decideTargetRoute", () => {
    const eng = makeEngine({
      peers: [
        {
          id: "peer-west",
          hostName: "GatewayBox",
          dnsName: "router-west.tail-test.ts.net",
          tailscaleIps: ["100.64.0.30"],
          os: "freebsd",
          online: true,
          exitNodeOption: true,
          exitNodeActive: false,
          primaryRoutes: [],
        },
      ],
    });
    expect(
      decideTargetRoute("router-west", { proxyMode: "tailnet", failClosed: false, engine: eng }).action
    ).toBe("tailscale");
    expect(
      decideTargetRoute("gatewaybox", { proxyMode: "tailnet", failClosed: false, engine: eng }).action
    ).toBe("direct");
  });
});
