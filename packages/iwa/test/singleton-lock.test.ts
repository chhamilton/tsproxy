import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LockManagerLike,
  SingletonChannelLike,
  acquireEngineSingletonLock,
} from "../src/window/singleton-lock.js";

class FakeLockManager implements LockManagerLike {
  private holder: {
    name: string;
    releaseResolve: () => void;
    abortReject: (err: Error) => void;
  } | null = null;

  request<T = unknown>(
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => Promise<T> | T
  ): Promise<T> {
    if (options.steal) {
      const prev = this.holder;
      this.holder = null;
      if (prev && prev.name === name) {
        prev.abortReject(new Error("AbortError: Lock broken by another request with the 'steal' option"));
      }
    }

    if (options.ifAvailable && this.holder && this.holder.name === name) {
      return Promise.resolve(callback(null));
    }

    return new Promise<T>((resolve, reject) => {
      const releaseResolve = () => {
        if (this.holder && this.holder.name === name) {
          this.holder = null;
        }
      };
      this.holder = { name, releaseResolve, abortReject: reject };
      Promise.resolve(callback({ name, mode: options.mode ?? "exclusive" } as Lock)).then(
        (res) => {
          if (this.holder?.releaseResolve === releaseResolve) {
            this.holder = null;
          }
          resolve(res);
        },
        (err) => {
          if (this.holder?.releaseResolve === releaseResolve) {
            this.holder = null;
          }
          reject(err);
        }
      );
    });
  }
}

class FakeChannelBus {
  private endpoints = new Set<FakeChannel>();
  dropPings = false;

  create = (): SingletonChannelLike => {
    const ch = new FakeChannel(this);
    this.endpoints.add(ch);
    return ch;
  };

  dispatch(sender: FakeChannel, data: unknown): void {
    const msg = data as { type?: string } | null;
    if (this.dropPings && msg?.type === "PING") {
      return;
    }
    for (const ep of this.endpoints) {
      if (ep !== sender && !ep.closed) {
        ep.emit(data);
      }
    }
  }

  remove(ch: FakeChannel): void {
    this.endpoints.delete(ch);
  }
}

class FakeChannel implements SingletonChannelLike {
  closed = false;
  private listeners = new Set<(ev: { data: unknown }) => void>();

  constructor(private readonly bus: FakeChannelBus) {}

  postMessage(message: unknown): void {
    if (this.closed) return;
    queueMicrotask(() => {
      if (!this.closed) {
        this.bus.dispatch(this, message);
      }
    });
  }

  addEventListener(_type: "message", listener: (ev: { data: unknown }) => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: "message", listener: (ev: { data: unknown }) => void): void {
    this.listeners.delete(listener);
  }

  emit(data: unknown): void {
    for (const fn of [...this.listeners]) {
      fn({ data });
    }
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
    this.bus.remove(this);
  }
}

describe("acquireEngineSingletonLock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("grants first lock, denies duplicate while primary replies PONG, and pings primary to reconnect", async () => {
    const locks = new FakeLockManager();
    const bus = new FakeChannelBus();
    const onDuplicatePing = vi.fn();

    const first = await acquireEngineSingletonLock({
      locks,
      createChannel: bus.create,
      instanceId: "win-1",
      pingTimeoutMs: 500,
      onDuplicatePing,
    });
    expect(first.acquired).toBe(true);
    expect(first.stolen).toBe(false);

    const second = await acquireEngineSingletonLock({
      locks,
      createChannel: bus.create,
      instanceId: "win-2",
      pingTimeoutMs: 500,
    });
    expect(second.acquired).toBe(false);
    expect(onDuplicatePing).toHaveBeenCalledTimes(1);

    first.release();
  });

  it("allows clean acquisition after primary releases the lock", async () => {
    const locks = new FakeLockManager();
    const bus = new FakeChannelBus();

    const first = await acquireEngineSingletonLock({
      locks,
      createChannel: bus.create,
      instanceId: "win-1",
    });
    expect(first.acquired).toBe(true);
    first.release();
    // Allow FakeLockManager's hold-promise microtask to clear the lock
    await Promise.resolve();
    await Promise.resolve();

    const second = await acquireEngineSingletonLock({
      locks,
      createChannel: bus.create,
      instanceId: "win-2",
    });
    expect(second.acquired).toBe(true);
    expect(second.stolen).toBe(false);
    second.release();
  });

  it("steals lock from a frozen primary after PING timeout and invokes onTakeover once", async () => {
    const locks = new FakeLockManager();
    const bus = new FakeChannelBus();
    const onTakeover = vi.fn();

    const first = await acquireEngineSingletonLock({
      locks,
      createChannel: bus.create,
      instanceId: "win-1",
      pingTimeoutMs: 500,
      onTakeover,
    });
    expect(first.acquired).toBe(true);

    // Simulate frozen primary ignoring PING messages
    bus.dropPings = true;
    const secondPromise = acquireEngineSingletonLock({
      locks,
      createChannel: bus.create,
      instanceId: "win-2",
      pingTimeoutMs: 500,
    });
    await vi.advanceTimersByTimeAsync(500);
    const second = await secondPromise;
    await Promise.resolve();

    expect(second.acquired).toBe(true);
    expect(second.stolen).toBe(true);
    expect(onTakeover).toHaveBeenCalledTimes(1);

    second.release();
  });

  it("acquires cleanly without stealing if primary releases during the PING wait window", async () => {
    const locks = new FakeLockManager();
    const bus = new FakeChannelBus();

    const first = await acquireEngineSingletonLock({
      locks,
      createChannel: bus.create,
      instanceId: "win-1",
      pingTimeoutMs: 500,
    });
    expect(first.acquired).toBe(true);

    bus.dropPings = true;
    const secondPromise = acquireEngineSingletonLock({
      locks,
      createChannel: bus.create,
      instanceId: "win-2",
      pingTimeoutMs: 500,
    });
    await vi.advanceTimersByTimeAsync(200);
    first.release();
    await vi.advanceTimersByTimeAsync(300);

    const second = await secondPromise;
    expect(second.acquired).toBe(true);
    expect(second.stolen).toBe(false);
    second.release();
  });

  it("falls back to acquired when navigator.locks is unavailable", async () => {
    const handle = await acquireEngineSingletonLock({ locks: null });
    expect(handle.acquired).toBe(true);
    expect(() => handle.release()).not.toThrow();
  });

  it("yields when another window acquires and broadcasts PRIMARY_READY during waitForPong", async () => {
    const locks = new FakeLockManager();
    const bus = new FakeChannelBus();

    const first = await acquireEngineSingletonLock({
      locks,
      createChannel: bus.create,
      instanceId: "win-1",
      pingTimeoutMs: 500,
    });
    expect(first.acquired).toBe(true);

    // Primary drops PINGs while B probes, then releases and C acquires cleanly broadcasting PRIMARY_READY
    bus.dropPings = true;
    const secondPromise = acquireEngineSingletonLock({
      locks,
      createChannel: bus.create,
      instanceId: "win-2",
      pingTimeoutMs: 500,
    });
    await vi.advanceTimersByTimeAsync(150);
    first.release();
    await Promise.resolve();
    await Promise.resolve();

    const third = await acquireEngineSingletonLock({
      locks,
      createChannel: bus.create,
      instanceId: "win-3",
      pingTimeoutMs: 500,
    });
    expect(third.acquired).toBe(true);
    expect(third.stolen).toBe(false);

    await vi.advanceTimersByTimeAsync(50);
    const second = await secondPromise;
    expect(second.acquired).toBe(false);
    third.release();
  });

  it("handles synchronous throws from locks.request without rejecting", async () => {
    const throwingLocks: LockManagerLike = {
      request() {
        throw new Error("SecurityError: locks blocked");
      },
    };
    const handlePromise = acquireEngineSingletonLock({
      locks: throwingLocks,
      createChannel: () => null,
      pingTimeoutMs: 50,
    });
    await vi.advanceTimersByTimeAsync(50);
    const handle = await handlePromise;
    expect(handle.acquired).toBe(false);
  });
});
