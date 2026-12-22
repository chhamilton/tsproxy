import { describe, expect, it, vi } from "vitest";
import {
  LocalNetworkPermissionMonitor,
  PermissionStatusLike,
  PermissionsLike,
  queryLocalNetworkPermissionState,
  queryLocalNetworkPermissionStatus,
  requestLocalNetworkPermissionProbe,
} from "../src/net/local-network-permission.js";

function createFakeStatus(initialState: string, withEventTarget = true) {
  let state = initialState;
  const listeners = new Set<() => void>();
  const status: PermissionStatusLike = {
    get state() {
      return state;
    },
    onchange: null,
    ...(withEventTarget
      ? {
          addEventListener(_type: "change", listener: () => void) {
            listeners.add(listener);
          },
          removeEventListener(_type: "change", listener: () => void) {
            listeners.delete(listener);
          },
        }
      : {}),
  };

  return {
    status,
    listenerCount: () => listeners.size,
    setState(next: string) {
      state = next;
      if (withEventTarget) {
        for (const l of [...listeners]) l();
      } else {
        status.onchange?.call(status, new Event("change"));
      }
    },
  };
}

describe("local-network-permission", () => {
  it("queries local-network first, falls back to local-network-access, and returns unknown on errors", async () => {
    const primary = createFakeStatus("prompt");
    const primaryApi: PermissionsLike = {
      query: vi.fn(async () => primary.status),
    };
    expect(await queryLocalNetworkPermissionStatus(primaryApi)).toBe(primary.status);
    expect(await queryLocalNetworkPermissionState(primaryApi)).toBe("prompt");
    expect(primaryApi.query).toHaveBeenCalledWith({ name: "local-network" });

    const fallback = createFakeStatus("granted");
    const fallbackApi: PermissionsLike = {
      query: vi.fn(async (desc: PermissionDescriptor) => {
        if ((desc.name as string) === "local-network") {
          throw new TypeError("unsupported");
        }
        return fallback.status;
      }),
    };
    expect(await queryLocalNetworkPermissionState(fallbackApi)).toBe("granted");
    expect(fallbackApi.query).toHaveBeenNthCalledWith(1, { name: "local-network" });
    expect(fallbackApi.query).toHaveBeenNthCalledWith(2, { name: "local-network-access" });

    const failingApi: PermissionsLike = {
      query: vi.fn(async () => {
        throw new Error("unavailable");
      }),
    };
    expect(await queryLocalNetworkPermissionStatus(failingApi)).toBeNull();
    expect(await queryLocalNetworkPermissionState(failingApi)).toBe("unknown");
  });

  it("monitors permission transitions via addEventListener, suppresses duplicates, refreshes, and cleans up", async () => {
    const st1 = createFakeStatus("prompt");
    let current = st1.status;
    const api: PermissionsLike = {
      query: vi.fn(async () => current),
    };
    const onChange = vi.fn();
    const monitor = new LocalNetworkPermissionMonitor({ permissions: api, onChange });

    expect(await monitor.start()).toBe("prompt");
    expect(monitor.getState()).toBe("prompt");
    expect(onChange).not.toHaveBeenCalled();
    expect(st1.listenerCount()).toBe(1);

    st1.setState("prompt");
    expect(onChange).not.toHaveBeenCalled();

    st1.setState("granted");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("granted", "prompt");
    expect(monitor.getState()).toBe("granted");

    // refresh() detects a replaced PermissionStatus and attaches to the new one
    const st2 = createFakeStatus("denied");
    current = st2.status;
    expect(await monitor.refresh()).toBe("denied");
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith("denied", "granted");
    expect(st1.listenerCount()).toBe(0);
    expect(st2.listenerCount()).toBe(1);

    monitor.stop();
    expect(st2.listenerCount()).toBe(0);
    st2.setState("granted");
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("falls back to onchange when addEventListener is unavailable and restores previous handler on stop", async () => {
    const prevHandler = vi.fn();
    const st = createFakeStatus("prompt", false);
    st.status.onchange = prevHandler;
    const api: PermissionsLike = {
      query: vi.fn(async () => st.status),
    };
    const onChange = vi.fn();
    const monitor = new LocalNetworkPermissionMonitor({ permissions: api, onChange });

    expect(await monitor.start()).toBe("prompt");
    st.setState("granted");
    expect(onChange).toHaveBeenCalledWith("granted", "prompt");

    monitor.stop();
    expect(st.status.onchange).toBe(prevHandler);
    st.setState("denied");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(prevHandler).toHaveBeenCalledTimes(1);
  });

  it("short-circuits granted and denied without creating a socket", async () => {
    const factory = vi.fn();
    const grantedApi: PermissionsLike = {
      query: vi.fn(async () => createFakeStatus("granted").status),
    };
    const deniedApi: PermissionsLike = {
      query: vi.fn(async () => createFakeStatus("denied").status),
    };

    expect(
      await requestLocalNetworkPermissionProbe({
        permissions: grantedApi,
        factory,
        isAvailable: () => true,
      })
    ).toBe("granted");
    expect(
      await requestLocalNetworkPermissionProbe({
        permissions: deniedApi,
        factory,
        isAvailable: () => true,
      })
    ).toBe("denied");
    expect(factory).not.toHaveBeenCalled();
  });

  it("opens and closes a 0.0.0.0 probe socket when prompting and returns granted on resolve", async () => {
    const close = vi.fn(async () => {});
    const factory = vi.fn(() => ({ opened: Promise.resolve({}), close }));
    const promptApi: PermissionsLike = {
      query: vi.fn(async () => createFakeStatus("prompt").status),
    };

    const result = await requestLocalNetworkPermissionProbe({
      permissions: promptApi,
      factory,
      isAvailable: () => true,
    });
    expect(result).toBe("granted");
    expect(factory).toHaveBeenCalledWith({ localAddress: "0.0.0.0" });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("re-queries permission state after a rejected probe socket", async () => {
    const close = vi.fn(async () => {});
    const factory = vi.fn(() => ({
      opened: Promise.reject(new DOMException("Permission denied", "NotAllowedError")),
      close,
    }));

    const deniedAfter = createFakeStatus("prompt");
    const deniedApi: PermissionsLike = {
      query: vi
        .fn()
        .mockResolvedValueOnce(deniedAfter.status)
        .mockResolvedValueOnce(createFakeStatus("denied").status),
    };
    expect(
      await requestLocalNetworkPermissionProbe({
        permissions: deniedApi,
        factory,
        isAvailable: () => true,
      })
    ).toBe("denied");
    expect(close).toHaveBeenCalledTimes(1);

    const dismissedApi: PermissionsLike = {
      query: vi.fn(async () => createFakeStatus("prompt").status),
    };
    expect(
      await requestLocalNetworkPermissionProbe({
        permissions: dismissedApi,
        factory,
        isAvailable: () => true,
      })
    ).toBe("prompt");
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("detaches previous listener on repeated start() and bounds hanging sock.close() in probe", async () => {
    const st1 = createFakeStatus("prompt");
    const st2 = createFakeStatus("prompt");
    let current = st1.status;
    const api: PermissionsLike = {
      query: vi.fn(async () => current),
    };
    const onChange = vi.fn();
    const monitor = new LocalNetworkPermissionMonitor({ permissions: api, onChange });

    await monitor.start();
    expect(st1.listenerCount()).toBe(1);
    current = st2.status;
    await monitor.start();
    expect(st1.listenerCount()).toBe(0);
    expect(st2.listenerCount()).toBe(1);
    monitor.stop();

    vi.useFakeTimers();
    try {
      const hangClose = vi.fn(() => new Promise<void>(() => {}));
      const probePromise = requestLocalNetworkPermissionProbe({
        permissions: { query: vi.fn(async () => createFakeStatus("prompt").status) },
        factory: () => ({ opened: Promise.resolve({}), close: hangClose }),
        isAvailable: () => true,
      });
      await vi.advanceTimersByTimeAsync(600);
      expect(await probePromise).toBe("granted");
      expect(hangClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
