import { describe, expect, it } from "vitest";
import {
  IWA_ADMIN_CAPABILITIES,
  SSH_RELAY_AUTO_PORT_MAX,
  SSH_RELAY_AUTO_PORT_MIN,
  defaultTailscalePrefs,
  deriveTailnetSshRelayPort,
  evaluateAdminProtocolCompatibility,
  hasAdminCapability,
  isValidSshRelayPort,
  sanitizeStatusForReadonly,
} from "../src/types.js";

describe("SSH relay tailnet port derivation", () => {
  it("validates SSH relay ports strictly in 32768..65535", () => {
    expect(isValidSshRelayPort(32768)).toBe(true);
    expect(isValidSshRelayPort(61000)).toBe(true);
    expect(isValidSshRelayPort(65535)).toBe(true);
    expect(isValidSshRelayPort(32767)).toBe(false);
    expect(isValidSshRelayPort(65536)).toBe(false);
    expect(isValidSshRelayPort(0)).toBe(false);
    expect(isValidSshRelayPort(62000.5)).toBe(false);
    expect(isValidSshRelayPort("62000")).toBe(false);
    expect(isValidSshRelayPort(null)).toBe(false);
  });

  it("returns null before standard Tailscale tailnet identity is known", () => {
    expect(
      deriveTailnetSshRelayPort({
        controlUrl: "",
        magicDnsSuffix: "",
        tailnetName: "",
      })
    ).toBeNull();
    expect(
      deriveTailnetSshRelayPort({
        controlUrl: "https://controlplane.tailscale.com/",
        magicDnsSuffix: "   ",
        tailnetName: "",
      })
    ).toBeNull();
  });

  it("derives a deterministic port in 61000..65535 normalized for case, dots, and slashes", () => {
    const p1 = deriveTailnetSshRelayPort({
      controlUrl: "",
      magicDnsSuffix: "tail1234.ts.net",
      tailnetName: "alice@example.com",
    });
    const p2 = deriveTailnetSshRelayPort({
      controlUrl: "https://controlplane.tailscale.com/",
      magicDnsSuffix: "TAIL1234.TS.NET.",
      tailnetName: "other-ignored-when-suffix-present",
    });
    expect(p1).not.toBeNull();
    expect(p1).toBe(p2);
    expect(p1!).toBeGreaterThanOrEqual(SSH_RELAY_AUTO_PORT_MIN);
    expect(p1!).toBeLessThanOrEqual(SSH_RELAY_AUTO_PORT_MAX);
  });

  it("falls back to tailnetName and custom Headscale controlUrl when magicDnsSuffix is empty", () => {
    const fromTailnetName = deriveTailnetSshRelayPort({
      controlUrl: "",
      magicDnsSuffix: "",
      tailnetName: "alice@example.com",
    });
    const fromHeadscale = deriveTailnetSshRelayPort({
      controlUrl: "https://headscale.example.org/",
      magicDnsSuffix: "",
      tailnetName: "",
    });
    const fromHeadscaleNoSlash = deriveTailnetSshRelayPort({
      controlUrl: "https://HEADSCALE.EXAMPLE.ORG",
      magicDnsSuffix: "",
      tailnetName: "",
    });

    expect(fromTailnetName).not.toBeNull();
    expect(fromHeadscale).not.toBeNull();
    expect(fromHeadscale).toBe(fromHeadscaleNoSlash);
    expect(fromTailnetName).not.toBe(fromHeadscale);
  });

  it("spreads distinct tailnets across different ports", () => {
    const ports = new Set(
      [
        "tail-alpha.ts.net",
        "tail-beta.ts.net",
        "tail-gamma.ts.net",
        "tail-delta.ts.net",
        "tail-epsilon.ts.net",
      ].map((magicDnsSuffix) => deriveTailnetSshRelayPort({ magicDnsSuffix }))
    );
    expect(ports.size).toBeGreaterThanOrEqual(4);
  });

  it("gates admin capabilities cleanly across legacy v0.4.4 and modern IWA statuses", () => {
    // Legacy v0.4.4 IWA status (no capabilities, no defaultPort/customPort)
    expect(
      hasAdminCapability({ sshRelayConfig: { enabled: false, port: 65020 } }, "sshRelay.portOverride")
    ).toBe(false);
    expect(
      hasAdminCapability(
        { sshRelayConfig: { enabled: false, port: 65020 } },
        "sshRelay.syncedDefaultPort"
      )
    ).toBe(false);

    // Modern IWA advertising capabilities
    expect(
      hasAdminCapability({ capabilities: [...IWA_ADMIN_CAPABILITIES] }, "sshRelay.portOverride")
    ).toBe(true);
    expect(
      hasAdminCapability({ capabilities: [...IWA_ADMIN_CAPABILITIES] }, "sshRelay.syncedDefaultPort")
    ).toBe(true);

    // Explicit empty capabilities array overrides fallback heuristic
    expect(
      hasAdminCapability(
        { capabilities: [], sshRelayConfig: { enabled: false, port: 65020, defaultPort: 65020 } },
        "sshRelay.portOverride"
      )
    ).toBe(false);

    // Readonly sanitization strips admin protocolVersion and capabilities
    const sanitized = sanitizeStatusForReadonly({
      instanceId: "inst-1",
      label: "Local",
      engineMode: "tailscale",
      backendState: "Running",
      controlUrl: "https://controlplane.tailscale.com",
      magicDnsSuffix: "tail.ts.net",
      searchDomains: [],
      derpHosts: [],
      socksPort: 41234,
      controlPort: 61234,
      selfNode: null,
      peers: [],
      acceptedSubnets: [],
      activeExitNode: null,
      prefs: defaultTailscalePrefs(),
      protocolVersion: 2,
      capabilities: [...IWA_ADMIN_CAPABILITIES],
    });
    expect(sanitized.protocolVersion).toBeUndefined();
    expect(sanitized.capabilities).toBeUndefined();
  });

  it("evaluates bidirectional admin protocol compatibility floors accurately", () => {
    expect(
      evaluateAdminProtocolCompatibility({
        iwaVersion: "0.4.5",
        extensionVersion: "0.4.5",
        iwaProtocolVersion: 2,
        minExtensionProtocolVersion: 1,
        extensionProtocolVersion: 2,
        minIwaProtocolVersion: 1,
        evaluator: "extension",
      })
    ).toBeNull();

    const needsExtUpdate = evaluateAdminProtocolCompatibility({
      iwaVersion: "2.0.0",
      extensionVersion: "0.4.5",
      iwaProtocolVersion: 3,
      minExtensionProtocolVersion: 3,
      extensionProtocolVersion: 2,
      minIwaProtocolVersion: 1,
      evaluator: "iwa",
    });
    expect(needsExtUpdate).toMatchObject({
      source: "iwa",
      action: "update_extension",
      minRequiredProtocolVersion: 3,
    });
    expect(needsExtUpdate?.reason).toContain("Update the TsProxy Chrome extension");

    const needsIwaUpdate = evaluateAdminProtocolCompatibility({
      iwaVersion: "0.4.4",
      extensionVersion: "2.0.0",
      iwaProtocolVersion: 1,
      minExtensionProtocolVersion: 1,
      extensionProtocolVersion: 3,
      minIwaProtocolVersion: 2,
      evaluator: "extension",
    });
    expect(needsIwaUpdate).toMatchObject({
      source: "extension",
      action: "update_iwa",
      minRequiredProtocolVersion: 2,
    });
    expect(needsIwaUpdate?.reason).toContain("Update the TsProxy IWA");
  });
});
