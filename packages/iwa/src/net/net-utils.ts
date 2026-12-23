import { isLoopbackHost } from "@tsproxy/shared";

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (ms <= 0) {
    promise.catch(() => {});
    return Promise.reject(new Error(`${label} timed out`));
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export async function safeCloseWriter(
  writer: {
    close(): Promise<void>;
    abort(reason?: unknown): Promise<void>;
    releaseLock(): void;
  },
  opts?: { timeoutMs?: number; label?: string; abortOnly?: boolean; closeOnly?: boolean }
): Promise<void> {
  const timeoutMs = opts?.timeoutMs;
  const label = opts?.label ?? "writer";
  const runOp = async (op: Promise<void>, opLabel: string) => {
    if (timeoutMs !== undefined) {
      await withTimeout(op, timeoutMs, opLabel);
    } else {
      await op;
    }
  };
  try {
    if (opts?.abortOnly) {
      await runOp(writer.abort(), `${label} abort`);
    } else if (opts?.closeOnly) {
      await runOp(writer.close(), `${label} close`);
    } else {
      try {
        await runOp(writer.close(), `${label} close`);
      } catch {
        await runOp(writer.abort(), `${label} abort`);
      }
    }
  } catch {
    // Ignore close/abort errors during teardown
  }
  try {
    writer.releaseLock();
  } catch {
    // Ignore
  }
}

export async function safeCancelReader(
  reader: { cancel(reason?: unknown): Promise<void>; releaseLock(): void },
  opts?: { timeoutMs?: number; label?: string }
): Promise<void> {
  try {
    if (opts?.timeoutMs !== undefined) {
      await withTimeout(reader.cancel(), opts.timeoutMs, `${opts.label ?? "reader"} cancel`);
    } else {
      await reader.cancel();
    }
  } catch {
    // Ignore cancel errors during teardown
  }
  try {
    reader.releaseLock();
  } catch {
    // Ignore
  }
}

export function isSelfLoopTarget(host: string, port: number, selfPorts: Iterable<number>): boolean {
  if (!isLoopbackHost(host)) {
    return false;
  }
  for (const selfPort of selfPorts) {
    if (selfPort === port) {
      return true;
    }
  }
  return false;
}
