import { EnvironmentPreflight } from "../../shared-types.js";
import { sendCommand } from "../rpc.js";
import { openOrCopyChromeUrl } from "../utils.js";

interface PreflightCardProps {
  preflight: EnvironmentPreflight;
  onNotice: (msg: string) => void;
  onError: (err: string) => void;
}

export function PreflightCard({ preflight, onNotice, onError }: PreflightCardProps) {
  const handleRecheck = async () => {
    try {
      await sendCommand({ type: "preflight.recheck" });
      onNotice("Rechecked proxy permissions and environment.");
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const proxyDot =
    preflight.proxyStatus === "ok"
      ? "dot dot-ok"
      : preflight.proxyStatus === "warn"
        ? "dot dot-warn"
        : "dot dot-err";
  const iwaDot =
    preflight.iwaPlatformStatus === "supported"
      ? "dot dot-ok"
      : preflight.iwaPlatformStatus === "flags_required"
        ? "dot dot-warn"
        : "dot dot-err";
  const iwaStatusLabel =
    preflight.iwaPlatformStatus === "supported"
      ? "ChromeOS"
      : preflight.iwaPlatformStatus === "flags_required"
        ? "Flags required"
        : "Unsupported";

  return (
    <div class="card">
      <div class="card-title">
        <span>Permissions &amp; Environment</span>
        <button type="button" class="btn btn-sm" onClick={() => void handleRecheck()}>
          Re-check
        </button>
      </div>
      <div class="preflight-list">
        <div class="preflight-row">
          <div>
            <div class="preflight-label">
              <span class={proxyDot} />
              <span>Proxy Control</span>
            </div>
            <div class="preflight-detail">{preflight.proxyMessage}</div>
          </div>
        </div>
        <div class="preflight-row">
          <div class="preflight-label">
            <span class={preflight.hasLoopbackHostPermission ? "dot dot-ok" : "dot dot-warn"} />
            <span>Loopback (127.0.0.1)</span>
          </div>
          <span class="muted mono">
            {preflight.hasLoopbackHostPermission ? "Granted" : "Missing"}
          </span>
        </div>
        {preflight.incognitoAccessAllowed && (
          <div class="preflight-row">
            <div class="preflight-label">
              <span class={preflight.incognitoProxyBlocked ? "dot dot-warn" : "dot dot-ok"} />
              <span>Incognito Proxy</span>
            </div>
            <span class="muted mono">
              {preflight.incognitoProxyBlocked ? "Blocked or overridden" : "Controllable"}
            </span>
          </div>
        )}
        <div class="preflight-row">
          <div>
            <div class="preflight-label">
              <span class={iwaDot} />
              <span>IWA Eligibility</span>
            </div>
            <div class="preflight-detail">
              {preflight.platformOs} · Chrome {preflight.chromeMajorVersion ?? "?"} · {iwaStatusLabel}.{" "}
              Extensions cannot query enterprise IWA policy — verify in{" "}
              <span class="mono">
                <button
                  type="button"
                  class="mono copyable inline-link-btn"
                  onClick={() =>
                    void openOrCopyChromeUrl("chrome://policy", "chrome://policy", onNotice, onError)
                  }
                >
                  chrome://policy
                </button>
              </span>
              .
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
