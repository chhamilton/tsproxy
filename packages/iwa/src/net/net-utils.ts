import { isLoopbackHost } from "@tsproxy/shared";

export { isLoopbackHost };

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
