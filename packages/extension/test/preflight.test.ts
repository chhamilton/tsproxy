import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MIN_IWA_CHROME_VERSION,
  RawPreflightProbe,
  evaluatePreflight,
  parseChromeMajorVersion,
  probeEnvironmentPreflight,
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

describe("probeEnvironmentPreflight", () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  afterEach(() => {
    if (originalChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      (globalThis as { chrome?: unknown }).chrome = originalChrome;
    }
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    }
  });

  function setUserAgent(ua: string) {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { userAgent: ua },
    });
  }

  it("reports unavailable when chrome.proxy.settings is missing", async () => {
    setUserAgent("Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/132.0.0.0 Safari/537.36");
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: { lastError: undefined },
    };
    const res = await probeEnvironmentPreflight();
    expect(res.proxyApiAvailable).toBe(false);
    expect(res.canControlProxy).toBe(false);
    expect(res.proxyStatus).toBe("error");
    expect(res.proxyMessage).toContain("unavailable");
  });

  it("reports missing proxy permission when permissions.contains returns false", async () => {
    setUserAgent("Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/132.0.0.0 Safari/537.36");
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: { lastError: undefined },
      proxy: { settings: { get: vi.fn() } },
      permissions: {
        contains: vi.fn((_q: unknown, cb: (ok: boolean) => void) => cb(false)),
      },
    };
    const res = await probeEnvironmentPreflight();
    expect(res.hasProxyPermission).toBe(false);
    expect(res.canControlProxy).toBe(false);
    expect(res.proxyStatus).toBe("error");
    expect(res.proxyMessage).toContain("permission");
  });

  it("handles chrome.runtime.lastError and thrown exceptions across Chrome callbacks", async () => {
    setUserAgent("Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0.0.0 Safari/537.36");
    const lastErrorChrome = {
      runtime: {
        lastError: { message: "policy error" } as chrome.runtime.LastError,
        getPlatformInfo: vi.fn((cb: (info: { os: string }) => void) => cb({ os: "linux" })),
      },
      extension: {
        isAllowedIncognitoAccess: vi.fn((cb: (allowed: boolean) => void) => cb(true)),
      },
      permissions: {
        contains: vi.fn((_q: unknown, cb: (ok: boolean) => void) => cb(true)),
      },
      proxy: {
        settings: {
          get: vi.fn((_d: unknown, cb: (r: chrome.types.ChromeSettingGetResultDetails) => void) =>
            cb({ value: { mode: "system" }, levelOfControl: "controllable_by_this_extension" })
          ),
        },
      },
    };
    (globalThis as { chrome?: unknown }).chrome = lastErrorChrome;
    const errRes = await probeEnvironmentPreflight();
    expect(errRes.hasProxyPermission).toBe(false);
    expect(errRes.incognitoAccessAllowed).toBe(false);
    expect(errRes.platformOs).toBe("unknown");
    expect(errRes.iwaPlatformStatus).toBe("flags_required");

    // Proxy settings get lastError
    const proxyErrChrome = {
      runtime: {
        lastError: undefined as chrome.runtime.LastError | undefined,
        getPlatformInfo: vi.fn(() => {
          throw new Error("platform throw");
        }),
      },
      extension: {
        isAllowedIncognitoAccess: vi.fn(() => {
          throw new Error("incognito throw");
        }),
      },
      permissions: {
        contains: vi.fn((_q: unknown, cb: (ok: boolean) => void) => cb(true)),
      },
      proxy: {
        settings: {
          get: vi.fn((_d: unknown, cb: (r: chrome.types.ChromeSettingGetResultDetails) => void) => {
            proxyErrChrome.runtime.lastError = { message: "get failed" };
            cb({ value: { mode: "system" }, levelOfControl: "controllable_by_this_extension" });
            proxyErrChrome.runtime.lastError = undefined;
          }),
        },
      },
    };
    (globalThis as { chrome?: unknown }).chrome = proxyErrChrome;
    const getErrRes = await probeEnvironmentPreflight();
    expect(getErrRes.proxyLevelOfControl).toBe("unavailable");
    expect(getErrRes.proxyError).toBe("get failed");
    expect(getErrRes.platformOs).toBe("unknown");
    expect(getErrRes.incognitoAccessAllowed).toBe(false);

    // Thrown exceptions in permissions.contains and proxy.settings.get
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: { lastError: undefined },
      permissions: {
        contains: vi.fn((q: chrome.permissions.Permissions, cb: (ok: boolean) => void) => {
          if (q.permissions?.includes("proxy")) cb(true);
          else throw new Error("contains throw");
        }),
      },
      proxy: {
        settings: {
          get: vi.fn(() => {
            throw new Error("proxy get throw");
          }),
        },
      },
    };
    const throwRes = await probeEnvironmentPreflight();
    expect(throwRes.hasLoopbackHostPermission).toBe(false);
    expect(throwRes.proxyError).toBe("proxy get throw");
  });

  it("checks incognito proxy control when incognito access is allowed", async () => {
    setUserAgent("Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/132.0.0.0 Safari/537.36");
    let incLevel = "not_controllable";
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        getPlatformInfo: vi.fn((cb: (info: { os: string }) => void) => cb({ os: "cros" })),
      },
      extension: {
        isAllowedIncognitoAccess: vi.fn((cb: (allowed: boolean) => void) => cb(true)),
      },
      permissions: {
        contains: vi.fn((_q: unknown, cb: (ok: boolean) => void) => cb(true)),
      },
      proxy: {
        settings: {
          get: vi.fn(
            (
              details: { incognito?: boolean },
              cb: (r: chrome.types.ChromeSettingGetResultDetails) => void
            ) =>
              cb({
                value: { mode: "system" },
                levelOfControl: (details.incognito
                  ? incLevel
                  : "controllable_by_this_extension") as chrome.types.LevelOfControl,
              })
          ),
        },
      },
    };

    const blocked = await probeEnvironmentPreflight();
    expect(blocked.incognitoAccessAllowed).toBe(true);
    expect(blocked.incognitoProxyBlocked).toBe(true);
    expect(blocked.proxyStatus).toBe("warn");
    expect(blocked.iwaPlatformStatus).toBe("supported");

    incLevel = "controllable_by_this_extension";
    const ok = await probeEnvironmentPreflight();
    expect(ok.incognitoProxyBlocked).toBe(false);
    expect(ok.proxyStatus).toBe("ok");
  });
});
