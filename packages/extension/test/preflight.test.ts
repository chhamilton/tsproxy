import { describe, expect, it } from "vitest";
import {
  MIN_IWA_CHROME_VERSION,
  RawPreflightProbe,
  evaluatePreflight,
  parseChromeMajorVersion,
} from "../src/background/preflight.js";

function baseProbe(overrides: Partial<RawPreflightProbe> = {}): RawPreflightProbe {
  return {
    checkedAt: 1_700_000_000_000,
    proxyApiAvailable: true,
    hasProxyPermission: true,
    hasLoopbackHostPermission: true,
    proxyLevelOfControl: "controllable_by_this_extension",
    proxyError: null,
    incognitoAccessAllowed: false,
    incognitoLevelOfControl: null,
    platformOs: "cros",
    chromeMajorVersion: 132,
    ...overrides,
  };
}

describe("parseChromeMajorVersion", () => {
  it("parses Chrome and Chromium user agents", () => {
    expect(
      parseChromeMajorVersion(
        "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/132.0.6834.110 Safari/537.36"
      )
    ).toBe(132);
    expect(
      parseChromeMajorVersion(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chromium/128.1.2.3 Safari/537.36"
      )
    ).toBe(128);
  });

  it("returns null when no Chrome/Chromium token is present", () => {
    expect(parseChromeMajorVersion("Mozilla/5.0 Firefox/130.0")).toBeNull();
    expect(parseChromeMajorVersion("")).toBeNull();
  });
});

describe("evaluatePreflight", () => {
  it("reports ok when controllable on ChromeOS with loopback permission", () => {
    const res = evaluatePreflight(baseProbe());
    expect(res.canControlProxy).toBe(true);
    expect(res.proxyStatus).toBe("ok");
    expect(res.proxyMessage).toBe("Ready (controllable by TsProxy)");
    expect(res.iwaPlatformStatus).toBe("supported");
    expect(res.incognitoProxyBlocked).toBe(false);
  });

  it("reports active ok message when already controlled by this extension", () => {
    const res = evaluatePreflight(
      baseProbe({ proxyLevelOfControl: "controlled_by_this_extension" })
    );
    expect(res.canControlProxy).toBe(true);
    expect(res.proxyStatus).toBe("ok");
    expect(res.proxyMessage).toBe("Active (controlled by TsProxy)");
  });

  it("blocks proxy control with error on not_controllable enterprise policy lock", () => {
    const res = evaluatePreflight(baseProbe({ proxyLevelOfControl: "not_controllable" }));
    expect(res.canControlProxy).toBe(false);
    expect(res.proxyStatus).toBe("error");
    expect(res.proxyMessage).toContain("enterprise policy");
  });

  it("blocks proxy control with warn when overridden by another extension", () => {
    const res = evaluatePreflight(
      baseProbe({ proxyLevelOfControl: "controlled_by_other_extensions" })
    );
    expect(res.canControlProxy).toBe(false);
    expect(res.proxyStatus).toBe("warn");
    expect(res.proxyMessage).toContain("another proxy extension");
  });

  it("fails closed with error when proxy API or permission is missing or unavailable", () => {
    const missingApi = evaluatePreflight(
      baseProbe({
        proxyApiAvailable: false,
        proxyError: "chrome.proxy.settings API is unavailable in this browser.",
      })
    );
    expect(missingApi.canControlProxy).toBe(false);
    expect(missingApi.proxyStatus).toBe("error");
    expect(missingApi.proxyMessage).toContain("unavailable");

    const missingPerm = evaluatePreflight(
      baseProbe({ hasProxyPermission: false, proxyError: null })
    );
    expect(missingPerm.canControlProxy).toBe(false);
    expect(missingPerm.proxyStatus).toBe("error");
    expect(missingPerm.proxyMessage).toContain("permission");

    const unavailableLevel = evaluatePreflight(
      baseProbe({ proxyLevelOfControl: "unavailable", proxyError: "boom" })
    );
    expect(unavailableLevel.canControlProxy).toBe(false);
    expect(unavailableLevel.proxyStatus).toBe("error");
    expect(unavailableLevel.proxyMessage).toBe("boom");
  });

  it("warns when loopback host permission is missing while keeping proxy control enabled", () => {
    const res = evaluatePreflight(baseProbe({ hasLoopbackHostPermission: false }));
    expect(res.canControlProxy).toBe(true);
    expect(res.proxyStatus).toBe("warn");
    expect(res.proxyMessage).toContain("127.0.0.1");
  });

  it("warns when incognito access is enabled and incognito proxy is blocked or overridden", () => {
    for (const incognitoLevelOfControl of [
      "not_controllable",
      "controlled_by_other_extensions",
      "unavailable",
    ] as const) {
      const res = evaluatePreflight(
        baseProbe({
          incognitoAccessAllowed: true,
          incognitoLevelOfControl,
        })
      );
      expect(res.canControlProxy).toBe(true);
      expect(res.incognitoProxyBlocked).toBe(true);
      expect(res.proxyStatus).toBe("warn");
      expect(res.proxyMessage).toContain("Incognito");
    }

    const okIncognito = evaluatePreflight(
      baseProbe({
        incognitoAccessAllowed: true,
        incognitoLevelOfControl: "controllable_by_this_extension",
      })
    );
    expect(okIncognito.incognitoProxyBlocked).toBe(false);
    expect(okIncognito.proxyStatus).toBe("ok");
  });

  it("classifies IWA platform eligibility across OSes and Chrome versions", () => {
    expect(evaluatePreflight(baseProbe({ platformOs: "cros" })).iwaPlatformStatus).toBe("supported");
    expect(evaluatePreflight(baseProbe({ platformOs: "cros" })).iwaPlatformNote).toContain(
      "chrome://iwa-dev"
    );
    for (const os of ["linux", "mac", "win"]) {
      const res = evaluatePreflight(baseProbe({ platformOs: os }));
      expect(res.iwaPlatformStatus).toBe("flags_required");
      expect(res.iwaPlatformNote).toContain("chrome://flags");
      expect(res.iwaPlatformNote).toContain("chrome://policy");
    }
    expect(evaluatePreflight(baseProbe({ platformOs: "android" })).iwaPlatformStatus).toBe(
      "unsupported"
    );
    const oldChrome = evaluatePreflight(
      baseProbe({ chromeMajorVersion: MIN_IWA_CHROME_VERSION - 1 })
    );
    expect(oldChrome.iwaPlatformStatus).toBe("unsupported");
    expect(oldChrome.iwaPlatformNote).toContain(String(MIN_IWA_CHROME_VERSION));
  });
});
