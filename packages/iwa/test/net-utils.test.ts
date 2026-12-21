import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BufferedStreamReader } from "../src/net/buffered-reader.js";
import { isLoopbackHost, isSelfLoopTarget, withTimeout } from "../src/net/net-utils.js";

describe("net-utils", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("withTimeout resolves before timeout, rejects immediately when ms <= 0, and rejects on expiry", async () => {
    await expect(withTimeout(Promise.resolve("ok"), 100, "fast")).resolves.toBe("ok");

    await expect(withTimeout(Promise.resolve("late"), 0, "zero")).rejects.toThrow(
      "zero timed out"
    );

    const never = new Promise<string>(() => {});
    const p = withTimeout(never, 250, "slow-op");
    const assertion = expect(p).rejects.toThrow("slow-op timed out");
    await vi.advanceTimersByTimeAsync(250);
    await assertion;
  });

  it("isLoopbackHost normalizes brackets, trailing dots, case, and IPv4-mapped IPv6", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("LOCALHOST.")).toBe(true);
    expect(isLoopbackHost("sub.localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.42.1.9")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("::")).toBe(true);
    expect(isLoopbackHost("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isLoopbackHost("0:0:0:0:0:0:0:0")).toBe(true);
    expect(isLoopbackHost("::1%lo")).toBe(true);
    expect(isLoopbackHost("[::1%lo]")).toBe(true);
    expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::ffff:7f00:1")).toBe(true);
    expect(isLoopbackHost("::ffff:0:0")).toBe(true);
    expect(isLoopbackHost("[::FFFF:127.0.0.2]")).toBe(true);

    expect(isLoopbackHost("")).toBe(false);
    expect(isLoopbackHost("example.com")).toBe(false);
    expect(isLoopbackHost("127.example.com")).toBe(false);
    expect(isLoopbackHost("127.999.0.1")).toBe(false);
    expect(isLoopbackHost("100.64.0.1")).toBe(false);
    expect(isLoopbackHost("192.168.1.1")).toBe(false);
    expect(isLoopbackHost("::ffff:198.51.100.1")).toBe(false);
  });

  it("isSelfLoopTarget matches only loopback hosts on forbidden ports", () => {
    const ports = new Set([61234, 65022]);
    expect(isSelfLoopTarget("127.0.0.1", 65022, ports)).toBe(true);
    expect(isSelfLoopTarget("localhost", 61234, ports)).toBe(true);
    expect(isSelfLoopTarget("[::1]", 65022, ports)).toBe(true);
    expect(isSelfLoopTarget("127.0.0.1", 22, ports)).toBe(false);
    expect(isSelfLoopTarget("100.64.0.1", 65022, ports)).toBe(false);
    expect(isSelfLoopTarget("public.example", 61234, ports)).toBe(false);
  });
});

describe("BufferedStreamReader deadlines and cancelAndRelease", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects fillMore when deadline is exceeded and releases cleanly via cancelAndRelease", async () => {
    const cancelSpy = vi.fn(async () => {});
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // Never emits data
      },
      cancel: cancelSpy,
    });
    const buffered = new BufferedStreamReader(stream.getReader());
    const deadline = Date.now() + 200;

    const fillPromise = buffered.fillMore(64 * 1024, deadline);
    const assertion = expect(fillPromise).rejects.toThrow("Handshake read timed out");
    await vi.advanceTimersByTimeAsync(200);
    await assertion;

    await buffered.cancelAndRelease();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects immediately when deadline has already passed", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start() {},
    });
    const buffered = new BufferedStreamReader(stream.getReader());
    await expect(buffered.fillMore(64 * 1024, Date.now() - 1)).rejects.toThrow(
      "Handshake read timed out"
    );
    await buffered.cancelAndRelease();
  });

  it("enforces maxBufferedBytes on a single oversized chunk and skips zero-length chunks iteratively", async () => {
    let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
      },
    });
    const buffered = new BufferedStreamReader(stream.getReader());
    ctrl!.enqueue(new Uint8Array(0));
    ctrl!.enqueue(new Uint8Array(0));
    ctrl!.enqueue(new Uint8Array(10));
    expect(await buffered.fillMore(16)).toBe(true);
    expect(buffered.peek().length).toBe(10);

    ctrl!.enqueue(new Uint8Array(7));
    await expect(buffered.fillMore(16)).rejects.toThrow("Buffered stream exceeded 16 bytes");
    await buffered.cancelAndRelease();
  });
});
