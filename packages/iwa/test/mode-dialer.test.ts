import { EngineStatus, TargetRouteContext, defaultTailscalePrefs } from "@tsproxy/shared";
import { describe, expect, it, vi } from "vitest";
import { ModeAwareDialer } from "../src/net/mode-dialer.js";
import {
  BidirectionalStream,
  SOCKS_REP_GENERAL_FAILURE,
  SOCKS_REP_NOT_ALLOWED,
  SocksDialError,
} from "../src/net/socks5.js";

function makeStream(label: string): BidirectionalStream {
  return {
    readable: new ReadableStream<Uint8Array>(),
    writable: new WritableStream<Uint8Array>(),
    close: async () => {
      void label;
    },
  };
}

function makeEngine(overrides: Partial<EngineStatus> = {}): TargetRouteContext["engine"] {
  return {
    backendState: "Running",
    magicDnsSuffix: "tail-test.ts.net",
    searchDomains: [],
    splitDnsDomains: [],
    acceptedSubnets: ["10.200.0.0/16"],
    selfNode: null,
    peers: [],
    activeExitNode: null,
    prefs: defaultTailscalePrefs(),
    ...overrides,
  };
}

describe("ModeAwareDialer", () => {
  it("rejects invalid ports with SOCKS_REP_GENERAL_FAILURE without calling dialers", async () => {
    const tailscaleDial = vi.fn(async () => makeStream("ts"));
    const directDial = vi.fn(async () => makeStream("direct"));
    const dialer = new ModeAwareDialer({
      tailscaleDialer: { dial: tailscaleDial },
      directDialer: { dial: directDial },
      getRouteContext: () => ({ proxyMode: "tailnet", failClosed: false, engine: makeEngine() }),
    });

    for (const badPort of [0, -1, 65536, 1.5, Number.NaN]) {
      const err = await dialer.dial("nas.tail-test.ts.net", badPort).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SocksDialError);
      expect((err as SocksDialError).replyCode).toBe(SOCKS_REP_GENERAL_FAILURE);
    }
    expect(tailscaleDial).not.toHaveBeenCalled();
    expect(directDial).not.toHaveBeenCalled();
  });

  it("blocks loopback and fail-closed tailnet targets with SOCKS_REP_NOT_ALLOWED", async () => {
    const tailscaleDial = vi.fn(async () => makeStream("ts"));
    const directDial = vi.fn(async () => makeStream("direct"));
    let failClosed = false;
    const dialer = new ModeAwareDialer({
      tailscaleDialer: { dial: tailscaleDial },
      directDialer: { dial: directDial },
      getRouteContext: () => ({ proxyMode: "tailnet", failClosed, engine: makeEngine() }),
    });

    await expect(dialer.dial("127.0.0.1", 22)).rejects.toMatchObject({
      replyCode: SOCKS_REP_NOT_ALLOWED,
    });

    failClosed = true;
    await expect(dialer.dial("nas.tail-test.ts.net", 22)).rejects.toMatchObject({
      replyCode: SOCKS_REP_NOT_ALLOWED,
    });
    expect(tailscaleDial).not.toHaveBeenCalled();
    expect(directDial).not.toHaveBeenCalled();
  });

  it("routes tailnet targets to tailscaleDialer and public targets to directDialer with onRouteSelected", async () => {
    const tsStream = makeStream("ts");
    const directStream = makeStream("direct");
    const tailscaleDial = vi.fn(async () => tsStream);
    const directDial = vi.fn(async () => directStream);
    const onRouteSelected = vi.fn();
    const dialer = new ModeAwareDialer({
      tailscaleDialer: { dial: tailscaleDial },
      directDialer: { dial: directDial },
      getRouteContext: () => ({ proxyMode: "tailnet", failClosed: false, engine: makeEngine() }),
      onRouteSelected,
    });

    expect(await dialer.dial("100.64.0.20", 22)).toBe(tsStream);
    expect(tailscaleDial).toHaveBeenCalledWith("100.64.0.20", 22);
    expect(onRouteSelected).toHaveBeenLastCalledWith(
      "100.64.0.20",
      22,
      expect.objectContaining({ action: "tailscale" })
    );

    expect(await dialer.dial("public.example.com", 22)).toBe(directStream);
    expect(directDial).toHaveBeenCalledWith("public.example.com", 22);
    expect(onRouteSelected).toHaveBeenLastCalledWith(
      "public.example.com",
      22,
      expect.objectContaining({ action: "direct" })
    );
  });
});
