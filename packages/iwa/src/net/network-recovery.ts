export interface NetworkRefreshResult {
  changed: boolean;
  hasIP: boolean;
  resetRan: boolean;
  healthy: boolean;
}

export interface NetworkRecoveryOptions {
  refresh: (reason: string, forceReset: boolean) => Promise<NetworkRefreshResult | null>;
  isRunning: () => boolean;
  debounceMs?: number;
  settleDelaysMs?: number[];
  pollIntervalMs?: number;
}

const DEFAULT_DEBOUNCE_MS = 250;
const DEFAULT_SETTLE_DELAYS_MS = [2500, 6500, 15_000];
const DEFAULT_POLL_INTERVAL_MS = 15_000;

export class NetworkRecoveryScheduler {
  private readonly debounceMs: number;
  private readonly settleDelaysMs: number[];
  private readonly pollIntervalMs: number;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  private pendingReason: string | null = null;
  private pendingForceReset = false;
  private activeSeq = 0;
  private inFlight = false;
  private currentReason: string | null = null;
  private queued: {
    reason: string;
    forceReset: boolean;
    waiters: Array<(res: NetworkRefreshResult | null) => void>;
  } | null = null;
  private stopped = false;

  constructor(private readonly opts: NetworkRecoveryOptions) {
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.settleDelaysMs = [...(opts.settleDelaysMs ?? DEFAULT_SETTLE_DELAYS_MS)];
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  start(): void {
    this.stopped = false;
    if (this.pollTimer !== null || this.pollIntervalMs <= 0) {
      return;
    }
    this.pollTimer = setInterval(() => {
      if (this.stopped || !this.opts.isRunning()) {
        return;
      }
      if (this.debounceTimer !== null || this.settleTimer !== null || this.inFlight) {
        return;
      }
      void this.runSerialized("poll", false);
    }, this.pollIntervalMs);
  }

  stop(): void {
    this.stopped = true;
    this.clearRecoveryTimers();
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.drainQueuedWaitersNull();
  }

  notifyOffline(): void {
    if (this.stopped) return;
    this.activeSeq += 1;
    this.clearRecoveryTimers();
    void this.runSerialized("offline", false);
  }

  triggerRecovery(reason: string, forceReset = true): void {
    if (this.stopped) return;
    this.activeSeq += 1;
    this.clearSettleTimer();
    this.pendingReason = reason;
    this.pendingForceReset = this.pendingForceReset || forceReset;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const runReason = this.pendingReason ?? reason;
      const runForceReset = this.pendingForceReset;
      this.pendingReason = null;
      this.pendingForceReset = false;
      const seq = this.activeSeq;
      void this.executeRecoverySequence(seq, runReason, runForceReset);
    }, this.debounceMs);
  }

  async triggerImmediate(
    reason: string,
    forceReset = true
  ): Promise<NetworkRefreshResult | null> {
    if (this.stopped) return null;
    this.activeSeq += 1;
    const seq = this.activeSeq;
    this.clearRecoveryTimers();
    const res = await this.runSerialized(reason, forceReset);
    if (!this.stopped && seq === this.activeSeq) {
      const needsFollowUp = !res || !res.hasIP || !res.healthy;
      if (needsFollowUp) {
        this.scheduleSettleStep(seq, 0, Boolean(res?.resetRan));
      }
    }
    return res;
  }

  private clearSettleTimer(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  private clearRecoveryTimers(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingReason = null;
    this.pendingForceReset = false;
    this.clearSettleTimer();
  }

  private drainQueuedWaitersNull(): void {
    if (!this.queued) {
      return;
    }
    const pending = this.queued.waiters;
    this.queued = null;
    for (const resolve of pending) {
      resolve(null);
    }
  }

  private async runSerialized(
    reason: string,
    forceReset: boolean
  ): Promise<NetworkRefreshResult | null> {
    if (this.inFlight) {
      if (reason === "offline" && !forceReset && this.currentReason === "offline" && !this.queued) {
        return null;
      }
      return new Promise<NetworkRefreshResult | null>((resolve) => {
        if (this.queued) {
          this.queued.reason = reason;
          this.queued.forceReset = reason === "offline" ? false : forceReset || this.queued.forceReset;
          this.queued.waiters.push(resolve);
        } else {
          this.queued = {
            reason,
            forceReset,
            waiters: [resolve],
          };
        }
      });
    }

    this.inFlight = true;
    this.currentReason = reason;
    let firstResult: NetworkRefreshResult | null = null;
    try {
      firstResult = await this.opts.refresh(reason, forceReset);
      while (!this.stopped && this.queued) {
        const next = this.queued;
        this.queued = null;
        this.currentReason = next.reason;
        let nextResult: NetworkRefreshResult | null = null;
        try {
          nextResult = await this.opts.refresh(next.reason, next.forceReset);
        } catch {
          nextResult = null;
        } finally {
          for (const resolve of next.waiters) {
            resolve(nextResult);
          }
        }
      }
    } finally {
      this.inFlight = false;
      this.currentReason = null;
      this.drainQueuedWaitersNull();
    }
    return firstResult;
  }

  private async executeRecoverySequence(
    seq: number,
    reason: string,
    forceReset: boolean
  ): Promise<void> {
    const res = await this.runSerialized(reason, forceReset);
    if (this.stopped || seq !== this.activeSeq) {
      return;
    }
    if (!forceReset && res && !res.changed && res.hasIP && res.healthy) {
      return;
    }
    this.scheduleSettleStep(seq, 0, Boolean(res?.resetRan));
  }

  private scheduleSettleStep(seq: number, stepIndex: number, resetDone: boolean): void {
    if (this.stopped || seq !== this.activeSeq || stepIndex >= this.settleDelaysMs.length) {
      return;
    }
    const prevDelay = stepIndex === 0 ? 0 : this.settleDelaysMs[stepIndex - 1]!;
    const targetDelay = this.settleDelaysMs[stepIndex]!;
    const waitMs = Math.max(0, targetDelay - prevDelay);

    this.clearSettleTimer();
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (this.stopped || seq !== this.activeSeq) {
        return;
      }
      const wantForce = !resetDone;
      void this.runSerialized("settle", wantForce).then((res) => {
        if (this.stopped || seq !== this.activeSeq) {
          return;
        }
        const nowResetDone = resetDone || Boolean(res?.resetRan);
        if (res && !res.changed && res.hasIP && res.healthy && nowResetDone) {
          return;
        }
        this.scheduleSettleStep(seq, stepIndex + 1, nowResetDone);
      });
    }, waitMs);
  }
}
