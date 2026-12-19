import {
  BidirectionalStream,
  SOCKS_REP_CONNECTION_REFUSED,
  SOCKS_REP_HOST_UNREACHABLE,
  SOCKS_REP_NOT_ALLOWED,
  SocksDialError,
  SocksDialer,
} from "./socks5.js";

const DEFAULT_READ_CHUNK_BYTES = 32 * 1024;

export interface WasmConnBridge {
  dial(host: string, port: number): Promise<number>;
  connRead(connId: number, maxBytes?: number): Promise<Uint8Array | null>;
  connWrite(connId: number, data: Uint8Array): Promise<number>;
  connCloseWrite(connId: number): void;
  connClose(connId: number): void;
}

function classifyDialError(err: unknown): number {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes("refused")) {
    return SOCKS_REP_CONNECTION_REFUSED;
  }
  if (
    msg.includes("not allowed") ||
    msg.includes("access") ||
    msg.includes("policy") ||
    msg.includes("loopback")
  ) {
    return SOCKS_REP_NOT_ALLOWED;
  }
  return SOCKS_REP_HOST_UNREACHABLE;
}

/**
 * Bridges SOCKS5 dial requests to the Go/WASM Tailscale userspace network stack.
 */
export class WasmTailscaleDialer implements SocksDialer {
  constructor(private readonly getBridge: () => WasmConnBridge | null) {}

  async dial(host: string, port: number): Promise<BidirectionalStream> {
    if (port <= 0 || port > 65535) {
      throw new SocksDialError(SOCKS_REP_NOT_ALLOWED, `Invalid target port: ${port}`);
    }
    const bridge = this.getBridge();
    if (!bridge) {
      throw new SocksDialError(SOCKS_REP_NOT_ALLOWED, "Tailscale WASM engine is not initialized");
    }

    let connId: number;
    try {
      connId = await bridge.dial(host, port);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new SocksDialError(classifyDialError(err), msg);
    }

    let closed = false;
    const closeConn = () => {
      if (closed) return;
      closed = true;
      try {
        bridge.connClose(connId);
      } catch {
        // Ignore teardown errors
      }
    };

    const readable = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (closed) {
            controller.close();
            return;
          }
          try {
            const chunk = await bridge.connRead(connId, DEFAULT_READ_CHUNK_BYTES);
            if (!chunk || chunk.length === 0) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
          } catch (err) {
            closeConn();
            controller.error(err);
          }
        },
        cancel() {
          closeConn();
        },
      },
      { highWaterMark: 4 }
    );

    const writable = new WritableStream<Uint8Array>({
      async write(chunk) {
        if (chunk.length === 0) return;
        await bridge.connWrite(connId, chunk);
      },
      close() {
        try {
          bridge.connCloseWrite(connId);
        } catch {
          // Ignore
        }
      },
      abort() {
        closeConn();
      },
    });

    return {
      readable,
      writable,
      close: async () => {
        closeConn();
      },
    };
  }
}
