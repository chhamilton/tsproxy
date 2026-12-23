import { isLoopbackHost } from "@tsproxy/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BufferedStreamReader,
  pumpBufferedToWritable,
  pumpReadableToWritable,
} from "../src/net/buffered-reader.js";
import { isSelfLoopTarget, withTimeout } from "../src/net/net-utils.js";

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

  it("handles consume, nextChunk, pumpBufferedToWritable, and pumpReadableToWritable EOF/error paths", async () => {
    const src1 = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3, 4, 5]));
        c.enqueue(new Uint8Array([6, 7]));
        c.close();
      },
    });
    const b1 = new BufferedStreamReader(src1.getReader());
    expect(await b1.fillMore()).toBe(true);
    b1.consume(2);
    expect([...b1.peek()]).toEqual([3, 4, 5]);
    b1.consume(0);
    expect([...b1.peek()]).toEqual([3, 4, 5]);
    b1.consume(1);
    expect([...(await b1.nextChunk())!]).toEqual([4, 5]);
    expect([...(await b1.nextChunk())!]).toEqual([6, 7]);
    expect(await b1.nextChunk()).toBeNull();

    // Over-consume empties pending cleanly
    const src2 = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([10, 11]));
        c.enqueue(new Uint8Array([12]));
        c.close();
      },
    });
    const b2 = new BufferedStreamReader(src2.getReader());
    await b2.fillMore();
    b2.consume(99);
    expect(b2.peek().length).toBe(0);
    expect(await b2.fillMore()).toBe(true);
    const outChunks: number[] = [];
    let closed = false;
    await pumpBufferedToWritable(
      b2,
      new WritableStream<Uint8Array>({
        write(chunk) {
          outChunks.push(...chunk);
        },
        close() {
          closed = true;
        },
      })
    );
    expect(outChunks).toEqual([12]);
    expect(closed).toBe(true);

    // pumpBufferedToWritable aborts writable on reader error
    let aborted = false;
    const errStream = new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(new Error("boom"));
      },
    });
    await pumpBufferedToWritable(
      new BufferedStreamReader(errStream.getReader()),
      new WritableStream<Uint8Array>({
        abort() {
          aborted = true;
        },
      })
    );
    expect(aborted).toBe(true);

    // pumpReadableToWritable normal EOF and error abort
    const copied: number[] = [];
    let dstClosed = false;
    await pumpReadableToWritable(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array([8, 9]));
          c.close();
        },
      }),
      new WritableStream<Uint8Array>({
        write(chunk) {
          copied.push(...chunk);
        },
        close() {
          dstClosed = true;
        },
      })
    );
    expect(copied).toEqual([8, 9]);
    expect(dstClosed).toBe(true);

    let dstAborted = false;
    await pumpReadableToWritable(
      new ReadableStream<Uint8Array>({
        pull(c) {
          c.error(new Error("read-fail"));
        },
      }),
      new WritableStream<Uint8Array>({
        abort() {
          dstAborted = true;
        },
      })
    );
    expect(dstAborted).toBe(true);
  });

  it("safeCloseWriter and safeCancelReader handle close fallback, abortOnly, closeOnly, timeouts, and releaseLock errors", async () => {
    const { safeCancelReader, safeCloseWriter } = await import("../src/net/net-utils.js");

    const calls: string[] = [];
    await safeCloseWriter(
      {
        close: async () => {
          calls.push("close-fail");
          throw new Error("boom");
        },
        abort: async () => {
          calls.push("abort");
        },
        releaseLock: () => {
          calls.push("release");
        },
      },
      { timeoutMs: 200, label: "w1" }
    );
    expect(calls).toEqual(["close-fail", "abort", "release"]);

    const abortCalls: string[] = [];
    await safeCloseWriter(
      {
        close: async () => {
          abortCalls.push("close");
        },
        abort: async () => {
          abortCalls.push("abort");
        },
        releaseLock: () => {
          abortCalls.push("release");
          throw new Error("unlock-fail");
        },
      },
      { abortOnly: true }
    );
    expect(abortCalls).toEqual(["abort", "release"]);

    const closeOnlyCalls: string[] = [];
    await safeCloseWriter(
      {
        close: async () => {
          closeOnlyCalls.push("close");
          throw new Error("close-err");
        },
        abort: async () => {
          closeOnlyCalls.push("abort");
        },
        releaseLock: () => {
          closeOnlyCalls.push("release");
        },
      },
      { closeOnly: true }
    );
    expect(closeOnlyCalls).toEqual(["close", "release"]);

    const readerCalls: string[] = [];
    await safeCancelReader(
      {
        cancel: async () => {
          readerCalls.push("cancel");
          throw new Error("cancel-err");
        },
        releaseLock: () => {
          readerCalls.push("release");
          throw new Error("release-err");
        },
      },
      { timeoutMs: 200, label: "r1" }
    );
    expect(readerCalls).toEqual(["cancel", "release"]);
  });
});
