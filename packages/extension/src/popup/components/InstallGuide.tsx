import { ExtensionStateSnapshot } from "../../shared-types.js";
import { sendCommand } from "../rpc.js";

interface InstallGuideProps {
  snapshot: ExtensionStateSnapshot;
  onClose: () => void;
  onNotice: (msg: string) => void;
  onError: (err: string) => void;
}

export function InstallGuide({ snapshot, onClose, onNotice, onError }: InstallGuideProps) {
  const isLaunching = snapshot.localIwaLaunchState === "launching";
  const wasNotInstalled = snapshot.localIwaLaunchState === "not_installed";

  const copyText = (val: string, desc: string) => {
    void navigator.clipboard
      .writeText(val)
      .then(() => onNotice(`Copied ${desc}`))
      .catch((err) => onError((err as Error).message));
  };

  const openOrCopyChromeUrl = async (url: string, label: string) => {
    try {
      await chrome.tabs.create({ url });
    } catch {
      copyText(url, `${label} (paste in a new tab)`);
    }
  };

  const handleOpenInternals = async () => {
    await openOrCopyChromeUrl("chrome://web-app-internals", "chrome://web-app-internals");
  };

  const handleTryLaunch = async () => {
    try {
      const res = (await sendCommand<{ ok: boolean; error?: string }>({
        type: "engine.launchLocal",
      })) as { ok: boolean; error?: string };
      if (!res?.ok && res?.error) {
        onError(res.error);
      }
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const { preflight } = snapshot;
  const updateManifestUrl =
    typeof __TSPROXY_CONFIG__ !== "undefined" ? __TSPROXY_CONFIG__.updateManifestUrl : "";

  return (
    <>
      {wasNotInstalled && (
        <div class="banner banner-warn banner-card">
          <div class="banner-title">Local IWA Not Installed</div>
          <div>
            TsProxy IWA did not respond within 4s (not installed in this profile). The empty window
            was closed automatically.
          </div>
        </div>
      )}

      {preflight.iwaPlatformStatus === "unsupported" && (
        <div class="banner banner-danger banner-card">
          <div class="banner-title">Platform Unsupported for IWAs</div>
          <div>{preflight.iwaPlatformNote}</div>
        </div>
      )}

      {preflight.iwaPlatformStatus === "flags_required" && (
        <div class="banner banner-warn banner-card">
          <div class="banner-title">Desktop Chrome Flags Required</div>
          <div>{preflight.iwaPlatformNote}</div>
          <div class="banner-actions">
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => void openOrCopyChromeUrl("chrome://flags", "chrome://flags")}
            >
              Open chrome://flags
            </button>
          </div>
        </div>
      )}

      <div class="card">
        <div class="card-title">Install TsProxy Isolated Web App</div>
        <div class="muted">
          Chrome extensions cannot query or silently install Isolated Web Apps. Follow these steps
          to host a Tailscale/Headscale engine in this profile:
        </div>
        {preflight.iwaPlatformStatus === "supported" && (
          <div class="muted" style={{ fontSize: "11px" }}>
            {preflight.iwaPlatformNote}
          </div>
        )}

        <ol class="install-steps">
          <li>
            <div>
              Open <span class="mono">chrome://web-app-internals</span> in a browser tab:
            </div>
            <div class="row" style={{ justifyContent: "flex-start", marginTop: "4px" }}>
              <button type="button" class="btn btn-sm btn-primary" onClick={() => void handleOpenInternals()}>
                Open Internals
              </button>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => copyText("chrome://web-app-internals", "chrome://web-app-internals")}
              >
                Copy URL
              </button>
            </div>
          </li>

          <li>
            {updateManifestUrl ? (
              <>
                <div>
                  Under <strong>Isolated Web Apps</strong>, choose{" "}
                  <strong>Install IWA from Update Manifest</strong> and enter:
                </div>
                <div class="row" style={{ marginTop: "4px" }}>
                  <code
                    class="input mono"
                    style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  >
                    {updateManifestUrl}
                  </code>
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => copyText(updateManifestUrl, "Update Manifest URL")}
                  >
                    Copy Manifest URL
                  </button>
                </div>
                <div class="muted" style={{ fontSize: "11px", marginTop: "4px" }}>
                  Signed <span class="mono">.swbn</span> bundles are also attached to GitHub
                  Releases for offline install.
                </div>
              </>
            ) : (
              <>
                Under <strong>Isolated Web Apps</strong>, install the signed{" "}
                <span class="mono">.swbn</span> bundle (e.g., <span class="mono">tsproxy-dev.swbn</span>{" "}
                or release bundle / Update Manifest URL).
              </>
            )}
          </li>

          <li>
            <div>Confirm the installed app matches this expected IWA origin:</div>
            <div class="row" style={{ marginTop: "4px" }}>
              <code class="input mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {snapshot.localIwaOrigin}
              </code>
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => copyText(snapshot.localIwaOrigin, "IWA Origin")}
              >
                Copy Origin
              </button>
            </div>
          </li>
        </ol>

        <div class="muted" style={{ borderTop: "1px solid var(--border)", paddingTop: "8px", fontSize: "11px" }}>
          <strong>Blocked by policy?</strong> Extensions cannot read enterprise IWA policies. Check{" "}
          <span class="mono">IsolatedWebAppUserInstallationEnabled</span> and{" "}
          <span class="mono">IsolatedWebAppsDeveloperModeAllowed</span> in{" "}
          <span
            class="mono copyable"
            onClick={() => copyText("chrome://policy", "chrome://policy")}
          >
            chrome://policy
          </span>
          .
          <div class="banner-actions" style={{ marginTop: "6px" }}>
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => void openOrCopyChromeUrl("chrome://policy", "chrome://policy")}
            >
              Open Policy
            </button>
          </div>
        </div>

        <div class="muted" style={{ borderTop: "1px solid var(--border)", paddingTop: "8px" }}>
          Secondary-only profile? You do not need a local IWA here — go to{" "}
          <strong>Clients &amp; Keys</strong> and paste a key from your host profile.
        </div>

        <div class="row" style={{ justifyContent: "space-between", marginTop: "4px" }}>
          <button type="button" class="btn" onClick={onClose}>
            Back
          </button>
          <button
            type="button"
            class="btn btn-primary"
            disabled={isLaunching}
            onClick={() => void handleTryLaunch()}
          >
            {isLaunching ? "Launching…" : "Already Installed? Launch IWA"}
          </button>
        </div>
      </div>
    </>
  );
}
