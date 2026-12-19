import { TargetRouteContext, TargetRouteDecision, decideTargetRoute } from "@tsproxy/shared";
import {
  BidirectionalStream,
  SOCKS_REP_GENERAL_FAILURE,
  SOCKS_REP_NOT_ALLOWED,
  SocksDialError,
  SocksDialer,
} from "./socks5.js";

export interface ModeAwareDialerOptions {
  tailscaleDialer: SocksDialer;
  directDialer: SocksDialer;
  getRouteContext: () => TargetRouteContext;
  onRouteSelected?: (host: string, port: number, decision: TargetRouteDecision) => void;
}

/**
 * Routes TCP dial requests either through the Tailscale WASM dialer or directly
 * via Direct Sockets according to the extension's synced proxy mode.
 * Kept separate from Tailscale WASM code so upstream Tailscale updates stay isolated.
 */
export class ModeAwareDialer implements SocksDialer {
  constructor(private readonly opts: ModeAwareDialerOptions) {}

  async dial(host: string, port: number): Promise<BidirectionalStream> {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new SocksDialError(SOCKS_REP_GENERAL_FAILURE, `Invalid target port: ${port}`);
    }

    const decision = decideTargetRoute(host, this.opts.getRouteContext());
    this.opts.onRouteSelected?.(host, port, decision);

    if (decision.action === "block") {
      throw new SocksDialError(SOCKS_REP_NOT_ALLOWED, decision.reason);
    }
    if (decision.action === "direct") {
      return this.opts.directDialer.dial(host, port);
    }
    return this.opts.tailscaleDialer.dial(host, port);
  }
}
