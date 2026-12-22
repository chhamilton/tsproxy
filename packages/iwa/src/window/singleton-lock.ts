export const SINGLETON_LOCK_NAME = "tsproxy-engine-singleton";
export const SINGLETON_CHANNEL_NAME = "tsproxy-engine-singleton";
export const DEFAULT_PING_TIMEOUT_MS = 1000;

export type SingletonChannelMessage =
  | { type: "PING"; senderId: string }
  | { type: "PONG"; senderId: string; replyTo: string }
  | { type: "PRIMARY_READY"; senderId: string }
  | { type: "TAKEOVER"; senderId: string };

export interface SingletonChannelLike {
  postMessage(message: SingletonChannelMessage): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  close(): void;
}

export interface LockManagerLike {
  request<T = unknown>(
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => Promise<T> | T
  ): Promise<T>;
}

export interface SingletonLockHandle {
  acquired: boolean;
  stolen?: boolean;
  release: () => void;
}

export interface AcquireSingletonLockOptions {
  locks?: LockManagerLike | null;
  createChannel?: (name: string) => SingletonChannelLike | null;
  lockName?: string;
  channelName?: string;
  pingTimeoutMs?: number;
  instanceId?: string;
  onDuplicatePing?: () => void;
  onTakeover?: () => void;
}

function defaultCreateChannel(name: string): SingletonChannelLike | null {
  if (typeof BroadcastChannel !== "function") {
    return null;
  }
  try {
    return new BroadcastChannel(name);
  } catch {
    return null;
  }
}

function makeInstanceId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

interface HoldResult {
  granted: boolean;
  release: () => void;
}

function requestHold(
  locks: LockManagerLike,
  lockName: string,
  opts: LockOptions,
  onBroken?: () => void
): Promise<HoldResult> {
  return new Promise<HoldResult>((resolveGrant) => {
    let settled = false;
    let releasedByUs = false;
    let granted = false;
    let releaseFn: () => void = () => {};

    let reqPromise: Promise<unknown>;
    try {
      reqPromise = locks.request(lockName, opts, (lock) => {
        if (!lock) {
          if (!settled) {
            settled = true;
            resolveGrant({ granted: false, release: () => {} });
          }
          return;
        }
        granted = true;
        return new Promise<void>((resolveHold) => {
          releaseFn = () => {
            if (releasedByUs) return;
            releasedByUs = true;
            resolveHold();
          };
          if (!settled) {
            settled = true;
            resolveGrant({ granted: true, release: releaseFn });
          }
        });
      });
    } catch {
      if (!settled) {
        settled = true;
        resolveGrant({ granted: false, release: () => {} });
      }
      return;
    }

    reqPromise.catch(() => {
      if (!settled) {
        settled = true;
        resolveGrant({ granted: false, release: () => {} });
        return;
      }
      if (granted && !releasedByUs) {
        releasedByUs = true;
        onBroken?.();
      }
    });
  });
}

function waitForPong(
  channel: SingletonChannelLike,
  myId: string,
  timeoutMs: number
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = false;
    let confirmTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (gotPong: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (confirmTimer !== null) {
        clearTimeout(confirmTimer);
        confirmTimer = null;
      }
      channel.removeEventListener("message", onMessage);
      resolve(gotPong);
    };
    const onMessage = (ev: { data: unknown }) => {
      const msg = ev.data as Partial<SingletonChannelMessage> | null;
      if (!msg || typeof msg.senderId !== "string" || msg.senderId === myId) {
        return;
      }
      if (
        (msg.type === "PONG" && msg.replyTo === myId) ||
        msg.type === "PRIMARY_READY" ||
        msg.type === "TAKEOVER"
      ) {
        finish(true);
      }
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (timeoutMs >= 100) {
      confirmTimer = setTimeout(() => {
        confirmTimer = null;
        if (done) return;
        try {
          channel.postMessage({ type: "PING", senderId: myId });
        } catch {
          // Ignore closed channel
        }
      }, Math.floor(timeoutMs * 0.7));
    }
    channel.addEventListener("message", onMessage);
    try {
      channel.postMessage({ type: "PING", senderId: myId });
    } catch {
      finish(false);
    }
  });
}

function attachPrimaryChannel(
  channel: SingletonChannelLike | null,
  myId: string,
  releaseAndClose: () => void,
  onDuplicatePing: (() => void) | undefined,
  triggerTakeover: () => void
): void {
  if (!channel) return;
  const onMessage = (ev: { data: unknown }) => {
    const msg = ev.data as Partial<SingletonChannelMessage> | null;
    if (!msg || msg.senderId === myId) {
      return;
    }
    if (msg.type === "PING" && typeof msg.senderId === "string") {
      try {
        channel.postMessage({ type: "PONG", senderId: myId, replyTo: msg.senderId });
      } catch {
        // Ignore closed channel
      }
      onDuplicatePing?.();
    } else if (
      msg.type === "TAKEOVER" &&
      typeof msg.senderId === "string" &&
      msg.senderId.length > 0
    ) {
      releaseAndClose();
      triggerTakeover();
    }
  };
  channel.addEventListener("message", onMessage);
}

export async function acquireEngineSingletonLock(
  options?: AcquireSingletonLockOptions
): Promise<SingletonLockHandle> {
  const locks =
    options?.locks !== undefined
      ? options.locks
      : typeof navigator !== "undefined"
        ? (navigator.locks as LockManagerLike | undefined) ?? null
        : null;
  if (!locks?.request) {
    return { acquired: true, release: () => {} };
  }

  const lockName = options?.lockName ?? SINGLETON_LOCK_NAME;
  const channelName = options?.channelName ?? SINGLETON_CHANNEL_NAME;
  const pingTimeoutMs = options?.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
  const createChannel = options?.createChannel ?? defaultCreateChannel;
  const myId = options?.instanceId ?? makeInstanceId();

  let activeChannel: SingletonChannelLike | null = null;
  let takeoverFired = false;
  let released = false;
  let rawRelease: () => void = () => {};

  const releaseAndClose = () => {
    if (released) return;
    released = true;
    try {
      rawRelease();
    } catch {
      // Ignore
    }
    if (activeChannel) {
      try {
        activeChannel.close();
      } catch {
        // Ignore
      }
      activeChannel = null;
    }
  };

  const triggerTakeover = () => {
    if (takeoverFired) return;
    takeoverFired = true;
    releaseAndClose();
    options?.onTakeover?.();
  };

  const finalizeAcquired = (
    hold: HoldResult,
    stolen: boolean,
    existingChannel: SingletonChannelLike | null
  ): SingletonLockHandle => {
    rawRelease = hold.release;
    activeChannel = existingChannel ?? createChannel(channelName);
    attachPrimaryChannel(
      activeChannel,
      myId,
      releaseAndClose,
      options?.onDuplicatePing,
      triggerTakeover
    );
    if (activeChannel) {
      try {
        activeChannel.postMessage({
          type: stolen ? "TAKEOVER" : "PRIMARY_READY",
          senderId: myId,
        });
      } catch {
        // Ignore
      }
    }
    return {
      acquired: true,
      stolen,
      release: releaseAndClose,
    };
  };

  // Step A: fast-path exclusive lock acquisition.
  const firstHold = await requestHold(
    locks,
    lockName,
    { mode: "exclusive", ifAvailable: true },
    triggerTakeover
  );
  if (firstHold.granted) {
    return finalizeAcquired(firstHold, false, null);
  }

  // Step B: lock is currently held — ping existing primary to verify liveness.
  const probeChannel = createChannel(channelName);
  if (probeChannel) {
    const gotPong = await waitForPong(probeChannel, myId, pingTimeoutMs);
    if (gotPong) {
      try {
        probeChannel.close();
      } catch {
        // Ignore
      }
      return { acquired: false, release: () => {} };
    }
  } else {
    await new Promise((r) => setTimeout(r, pingTimeoutMs));
    const retryWithoutChannel = await requestHold(
      locks,
      lockName,
      { mode: "exclusive", ifAvailable: true },
      triggerTakeover
    );
    if (retryWithoutChannel.granted) {
      return finalizeAcquired(retryWithoutChannel, false, null);
    }
    return { acquired: false, release: () => {} };
  }

  // Step C: PING timed out — retry cleanly before stealing from a frozen holder.
  const retryHold = await requestHold(
    locks,
    lockName,
    { mode: "exclusive", ifAvailable: true },
    triggerTakeover
  );
  if (retryHold.granted) {
    return finalizeAcquired(retryHold, false, probeChannel);
  }

  const stolenHold = await requestHold(
    locks,
    lockName,
    { mode: "exclusive", steal: true },
    triggerTakeover
  );
  if (stolenHold.granted) {
    return finalizeAcquired(stolenHold, true, probeChannel);
  }

  try {
    probeChannel.close();
  } catch {
    // Ignore
  }
  return { acquired: false, release: () => {} };
}
