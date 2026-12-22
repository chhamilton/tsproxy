export interface AutoRestartPolicyOptions {
  maxAttempts?: number;
  windowMs?: number;
  backoffMs?: number[];
  stableResetMs?: number;
}

export interface AutoRestartDecision {
  allowed: boolean;
  delayMs: number;
  attemptNumber: number;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_BACKOFF_MS = [1500, 4000, 10_000];
const DEFAULT_STABLE_RESET_MS = 60_000;

export class AutoRestartPolicy {
  readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly backoffMs: number[];
  readonly stableResetMs: number;
  private attempts: number[] = [];

  constructor(opts?: AutoRestartPolicyOptions) {
    this.maxAttempts = opts?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.windowMs = opts?.windowMs ?? DEFAULT_WINDOW_MS;
    this.backoffMs = opts?.backoffMs ? [...opts.backoffMs] : [...DEFAULT_BACKOFF_MS];
    this.stableResetMs = opts?.stableResetMs ?? DEFAULT_STABLE_RESET_MS;
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    this.attempts = this.attempts.filter((ts) => ts > cutoff);
  }

  canAttempt(nowMs = Date.now()): AutoRestartDecision {
    this.prune(nowMs);
    if (this.attempts.length >= this.maxAttempts) {
      return {
        allowed: false,
        delayMs: 0,
        attemptNumber: this.attempts.length,
      };
    }
    const idx = Math.min(this.attempts.length, Math.max(0, this.backoffMs.length - 1));
    return {
      allowed: true,
      delayMs: this.backoffMs[idx] ?? 1500,
      attemptNumber: this.attempts.length + 1,
    };
  }

  recordAttempt(nowMs = Date.now()): void {
    this.prune(nowMs);
    this.attempts.push(nowMs);
  }

  reset(): void {
    this.attempts = [];
  }

  loadAttempts(raw: unknown, nowMs = Date.now()): void {
    if (!Array.isArray(raw)) {
      return;
    }
    this.attempts = raw.filter(
      (ts): ts is number => typeof ts === "number" && Number.isFinite(ts) && ts > 0
    );
    this.prune(nowMs);
  }

  exportAttempts(nowMs = Date.now()): number[] {
    this.prune(nowMs);
    return [...this.attempts];
  }

  getRecentAttemptCount(nowMs = Date.now()): number {
    this.prune(nowMs);
    return this.attempts.length;
  }
}
