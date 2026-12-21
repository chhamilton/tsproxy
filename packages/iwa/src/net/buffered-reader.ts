import { withTimeout } from "./net-utils.js";

export class BufferedStreamReader {
  private pending: Uint8Array = new Uint8Array(0);
  private eof = false;

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  peek(): Uint8Array {
    return this.pending;
  }

  consume(bytes: number): void {
    if (bytes <= 0) return;
    if (bytes >= this.pending.length) {
      this.pending = new Uint8Array(0);
    } else {
      this.pending = this.pending.subarray(bytes);
    }
  }

  takeRemainder(): Uint8Array {
    const out = this.pending;
    this.pending = new Uint8Array(0);
    return out;
  }

  async fillMore(maxBufferedBytes = 64 * 1024, deadlineAtMs?: number): Promise<boolean> {
    while (true) {
      if (this.eof) return false;
      if (this.pending.length > maxBufferedBytes) {
        throw new Error(`Buffered stream exceeded ${maxBufferedBytes} bytes`);
      }
      const readPromise = this.reader.read();
      let result: ReadableStreamReadResult<Uint8Array>;
      if (deadlineAtMs !== undefined) {
        const remaining = deadlineAtMs - Date.now();
        if (remaining <= 0) {
          readPromise.catch(() => {});
          throw new Error("Handshake read timed out");
        }
        try {
          result = await withTimeout(readPromise, remaining, "Handshake read");
        } catch (err) {
          readPromise.catch(() => {});
          throw err;
        }
      } else {
        result = await readPromise;
      }
      const { value, done } = result;
      if (done || !value) {
        this.eof = true;
        return false;
      }
      if (value.length === 0) {
        continue;
      }
      if (this.pending.length + value.length > maxBufferedBytes) {
        throw new Error(`Buffered stream exceeded ${maxBufferedBytes} bytes`);
      }
      if (this.pending.length === 0) {
        this.pending = value;
      } else {
        const merged = new Uint8Array(this.pending.length + value.length);
        merged.set(this.pending, 0);
        merged.set(value, this.pending.length);
        this.pending = merged;
      }
      return true;
    }
  }

  async nextChunk(): Promise<Uint8Array | null> {
    if (this.pending.length > 0) {
      return this.takeRemainder();
    }
    if (this.eof) return null;
    const { value, done } = await this.reader.read();
    if (done || !value) {
      this.eof = true;
      return null;
    }
    return value;
  }

  release(): void {
    try {
      this.reader.releaseLock();
    } catch {
      // Ignore if already released/closed
    }
  }

  async cancelAndRelease(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      // Ignore cancel errors on already closed/aborted streams
    }
    this.release();
  }
}

export async function pumpBufferedToWritable(
  buffered: BufferedStreamReader,
  writable: WritableStream<Uint8Array>
): Promise<void> {
  const writer = writable.getWriter();
  try {
    const initial = buffered.takeRemainder();
    if (initial.length > 0) {
      await writer.write(initial);
    }
    while (true) {
      const chunk = await buffered.nextChunk();
      if (!chunk) break;
      if (chunk.length > 0) {
        await writer.write(chunk);
      }
    }
    try {
      await writer.close();
    } catch {
      // Downstream may already be closed
    }
  } catch {
    try {
      await writer.abort();
    } catch {
      // Ignore abort errors
    }
  } finally {
    try {
      writer.releaseLock();
    } catch {
      // Ignore
    }
  }
}

export async function pumpReadableToWritable(
  readable: ReadableStream<Uint8Array>,
  writable: WritableStream<Uint8Array>
): Promise<void> {
  const reader = readable.getReader();
  const writer = writable.getWriter();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      if (value.length > 0) {
        await writer.write(value);
      }
    }
    try {
      await writer.close();
    } catch {
      // Ignore
    }
  } catch {
    try {
      await writer.abort();
    } catch {
      // Ignore
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore
    }
    try {
      writer.releaseLock();
    } catch {
      // Ignore
    }
  }
}
