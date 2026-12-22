interface ClockInitMessage {
  sab: SharedArrayBuffer;
  intervalMs?: number;
}

self.onmessage = (ev: MessageEvent<ClockInitMessage>) => {
  const { sab, intervalMs = 250 } = ev.data;
  const i32 = new Int32Array(sab, 0, 4);
  const i64 = new BigInt64Array(sab, 16, 2);

  let prevWall = Date.now();
  Atomics.store(i64, 0, BigInt(prevWall));
  while (Atomics.load(i32, 0) === 0) {
    const startPerf = performance.now();
    Atomics.wait(i32, 0, 0, intervalMs);
    if (Atomics.load(i32, 0) !== 0) break;

    const nowWall = Date.now();
    const elapsed = performance.now() - startPerf;
    const drift = Math.max(0, Math.round(elapsed - intervalMs));
    Atomics.add(i32, 1, 1);
    const prevMax = Atomics.load(i32, 2);
    if (drift > prevMax) {
      Atomics.store(i32, 2, drift);
    }
    if (nowWall - prevWall > 15_000) {
      Atomics.add(i32, 3, 1);
      Atomics.store(i64, 1, BigInt(nowWall));
    }
    prevWall = nowWall;
    Atomics.store(i64, 0, BigInt(nowWall));
  }
};
