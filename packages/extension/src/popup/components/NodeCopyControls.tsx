import { PeerInfo } from "@tsproxy/shared";
import { summarizeNodeAddresses } from "../node-addresses.js";

interface NodeCopyControlsProps {
  nodeKey: string;
  nodeName: string;
  node: Pick<PeerInfo, "hostName" | "dnsName" | "tailscaleIps">;
  expanded: boolean;
  onToggleExpand: () => void;
  copiedId: string | null;
  onCopy: (copyId: string, value: string, label: string) => void;
}

function CopyIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
    </svg>
  );
}

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      class={open ? "copy-chevron open" : "copy-chevron"}
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="m4 6 4 4 4-4" />
    </svg>
  );
}

export function NodeCopyControls({
  nodeKey,
  nodeName,
  node,
  expanded,
  onToggleExpand,
  copiedId,
  onCopy,
}: NodeCopyControlsProps) {
  const summary = summarizeNodeAddresses(node);
  if (summary.all.length === 0) {
    return null;
  }

  const { primaryIp, primaryHost, hasExtraAddresses } = summary;
  const ipCopyId = primaryIp ? `${nodeKey}:inline:${primaryIp.kind}:${primaryIp.value}` : "";
  const hostCopyId = primaryHost
    ? `${nodeKey}:inline:${primaryHost.kind}:${primaryHost.value}`
    : "";

  return (
    <div class="node-copy-wrap">
      <div class="node-copy-bar">
        {primaryIp && (
          <button
            type="button"
            class={`copy-btn mono ${primaryIp.kind === "ipv6" ? "copy-btn-ip6" : "copy-btn-ip"}${
              copiedId === ipCopyId ? " copied" : ""
            }`}
            title={`Copy ${primaryIp.label}: ${primaryIp.value}`}
            aria-label={`Copy ${primaryIp.label} ${primaryIp.value}`}
            onClick={() => onCopy(ipCopyId, primaryIp.value, primaryIp.value)}
          >
            {copiedId === ipCopyId ? <CheckIcon /> : <CopyIcon />}
            <span class="copy-btn-text">{primaryIp.value}</span>
          </button>
        )}

        {primaryHost && (
          <button
            type="button"
            class={`copy-btn copy-btn-host mono${copiedId === hostCopyId ? " copied" : ""}`}
            title={`Copy ${primaryHost.label}: ${primaryHost.value}`}
            aria-label={`Copy ${primaryHost.label} ${primaryHost.value}`}
            onClick={() => onCopy(hostCopyId, primaryHost.value, primaryHost.value)}
          >
            {copiedId === hostCopyId ? <CheckIcon /> : <CopyIcon />}
            <span class="copy-btn-text">{primaryHost.value}</span>
          </button>
        )}

        {hasExtraAddresses && (
          <button
            type="button"
            class={expanded ? "copy-btn copy-more-btn active" : "copy-btn copy-more-btn"}
            aria-expanded={expanded}
            aria-label={`More addresses for ${nodeName}`}
            title={expanded ? "Hide addresses" : "Show all addresses"}
            onClick={onToggleExpand}
          >
            <ChevronIcon open={expanded} />
          </button>
        )}
      </div>

      {expanded && hasExtraAddresses && (
        <div class="copy-menu">
          {summary.all.map((addr) => {
            const menuCopyId = `${nodeKey}:menu:${addr.kind}:${addr.value}`;
            const isCopied = copiedId === menuCopyId;
            return (
              <button
                key={`${addr.kind}-${addr.value}`}
                type="button"
                class={isCopied ? "copy-menu-row copied" : "copy-menu-row"}
                title={`Copy ${addr.label}: ${addr.value}`}
                aria-label={`Copy ${addr.label} ${addr.value}`}
                onClick={() => onCopy(menuCopyId, addr.value, addr.value)}
              >
                <span class="copy-menu-badge">{addr.label}</span>
                <span class="copy-menu-value mono">{addr.value}</span>
                <span class="copy-menu-status">
                  {isCopied ? (
                    <>
                      <CheckIcon />
                      <span>Copied</span>
                    </>
                  ) : (
                    <CopyIcon />
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
