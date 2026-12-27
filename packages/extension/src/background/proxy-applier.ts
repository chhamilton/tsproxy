import {
  CombinedConflict,
  EngineStatus,
  ProtocolIncompatibility,
  ProxyMode,
  analyzeCombinedRoutes,
  generatePacScript,
  isValidPort,
} from "@tsproxy/shared";
import { EnvironmentPreflight, FailClosedAlert, VersionSkewInfo } from "../shared-types.js";

function proxySet(details: chrome.types.ChromeSettingSetDetails): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.proxy.settings.set(details, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

function proxyClear(details: chrome.types.ChromeSettingClearDetails): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.proxy.settings.clear(details, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

type ActionIndicatorIcon =
  | "default"
  | "direct"
  | "tailnet"
  | "combined"
  | "combined-conflict"
  | "exit_node"
  | "alert";

export interface ProxyApplyInput {
  mode: ProxyMode;
  failClosedAlert: FailClosedAlert | null;
  preflight: EnvironmentPreflight;
  activeEngine: EngineStatus | null;
  allEngines: EngineStatus[];
  runningEngines: EngineStatus[];
  localIncompatibility?: ProtocolIncompatibility | null;
  versionSkew?: VersionSkewInfo | null;
  force?: boolean;
}

export interface ProxyApplyResult {
  attemptedProxySet: boolean;
  error: string | null;
}

export class ProxyApplier {
  private combinedConflicts: CombinedConflict[] = [];
  private lastAppliedProxyKey: string | null = null;
  private lastIndicatorKey: string | null = null;

  getCombinedConflicts(): CombinedConflict[] {
    return this.combinedConflicts;
  }

  invalidateProxyCache(): void {
    this.lastAppliedProxyKey = null;
  }

  private async applyProxyIfChanged(
    proxyKey: string,
    force: boolean,
    applyFn: () => Promise<void>,
    onAttempt?: () => void
  ): Promise<void> {
    if (!force && proxyKey === this.lastAppliedProxyKey) {
      return;
    }
    onAttempt?.();
    await applyFn();
    this.lastAppliedProxyKey = proxyKey;
  }

  private applyPac(pac: string, force: boolean, onAttempt: () => void): Promise<void> {
    return this.applyProxyIfChanged(
      `pac:${pac}`,
      force,
      () =>
        proxySet({
          value: { mode: "pac_script", pacScript: { data: pac } },
          scope: "regular",
        }),
      onAttempt
    );
  }

  async apply(input: ProxyApplyInput): Promise<ProxyApplyResult> {
    const {
      mode,
      failClosedAlert,
      preflight,
      activeEngine,
      allEngines,
      runningEngines,
      localIncompatibility,
      versionSkew,
    } = input;
    const force = Boolean(input.force);
    let attemptedProxySet = false;
    const markAttempt = () => {
      attemptedProxySet = true;
    };

    const setModeIndicator = async (
      iconKey: ActionIndicatorIcon,
      text: string,
      color: string,
      title: string
    ) => {
      if (localIncompatibility) {
        await this.updateActionIndicator(
          "alert",
          "UPD",
          "#dc2626",
          `TsProxy: Update Required — ${localIncompatibility.reason}`,
          force
        );
        return;
      }
      if (versionSkew) {
        const skewSuffix = ` — Version mismatch (Ext v${versionSkew.extensionVersion} / IWA v${versionSkew.iwaVersion})`;
        await this.updateActionIndicator(
          iconKey,
          text || "UPD",
          text ? color : "#d97706",
          `${title}${skewSuffix}`,
          force
        );
        return;
      }
      await this.updateActionIndicator(iconKey, text, color, title, force);
    };

    try {
      if (failClosedAlert?.active) {
        const pac = generatePacScript({
          mode: "fail_closed",
          failClosedTargetMode: failClosedAlert.targetMode,
          allEngines,
        });
        if (preflight.proxyApiAvailable && preflight.hasProxyPermission) {
          await this.applyPac(pac, force, markAttempt);
        }
        await this.updateActionIndicator(
          "alert",
          "!",
          "#dc2626",
          `FAIL-CLOSED: ${failClosedAlert.reason}`,
          force
        );
      } else if (mode === "default") {
        this.combinedConflicts = [];
        if (preflight.proxyApiAvailable && preflight.hasProxyPermission) {
          await this.applyProxyIfChanged("default", force, () => proxyClear({ scope: "regular" }));
        }
        await setModeIndicator("default", "", "#64748b", "TsProxy: Default (System)");
      } else if (mode === "direct") {
        this.combinedConflicts = [];
        await this.applyProxyIfChanged(
          "direct",
          force,
          () => proxySet({ value: { mode: "direct" }, scope: "regular" }),
          markAttempt
        );
        await setModeIndicator("direct", "", "#0ea5e9", "TsProxy: Direct (No Proxy)");
      } else if (mode === "tailnet") {
        this.combinedConflicts = [];
        if (activeEngine && isValidPort(activeEngine.socksPort)) {
          const pac = generatePacScript({ mode: "tailnet", activeEngine });
          await this.applyPac(pac, force, markAttempt);
        }
        const isOffline = Boolean(activeEngine?.networkOffline);
        await setModeIndicator(
          "tailnet",
          isOffline ? "OFF" : "",
          isOffline ? "#d97706" : "#16a34a",
          isOffline ? "TsProxy: Tailnet Only — Network Offline" : "TsProxy: Tailnet Only"
        );
      } else if (mode === "combined") {
        const analysis = analyzeCombinedRoutes(runningEngines);
        this.combinedConflicts = analysis.conflicts;
        if (runningEngines.length > 0) {
          const pac = generatePacScript({ mode: "combined", allEngines: runningEngines });
          await this.applyPac(pac, force, markAttempt);
        }
        const isOffline =
          runningEngines.length > 0 && runningEngines.every((e) => Boolean(e.networkOffline));
        const baseTitle =
          analysis.conflicts.length > 0
            ? `TsProxy: Combined (${runningEngines.length} engines, ${analysis.conflicts.length} conflict(s))`
            : `TsProxy: Combined (${runningEngines.length} engines)`;
        await setModeIndicator(
          analysis.conflicts.length > 0 ? "combined-conflict" : "combined",
          isOffline ? "OFF" : "",
          isOffline ? "#d97706" : "#6366f1",
          isOffline ? `${baseTitle} — Network Offline` : baseTitle
        );
      } else if (mode === "exit_node") {
        this.combinedConflicts = [];
        if (activeEngine && isValidPort(activeEngine.socksPort) && activeEngine.activeExitNode) {
          const pac = generatePacScript({ mode: "exit_node", activeEngine });
          await this.applyPac(pac, force, markAttempt);
        }
        const isOffline = Boolean(activeEngine?.networkOffline);
        const baseTitle = `TsProxy: Exit Node (${activeEngine?.activeExitNode?.label ?? "None"})`;
        await setModeIndicator(
          "exit_node",
          isOffline ? "OFF" : "",
          isOffline ? "#d97706" : "#c026d3",
          isOffline ? `${baseTitle} — Network Offline` : baseTitle
        );
      }
      return { attemptedProxySet, error: null };
    } catch (err) {
      this.lastAppliedProxyKey = null;
      this.lastIndicatorKey = null;
      return {
        attemptedProxySet,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async syncBlockedIndicator(preflight: EnvironmentPreflight): Promise<void> {
    if (preflight.canControlProxy) {
      return;
    }
    if (preflight.proxyStatus === "error") {
      await this.updateActionIndicator(
        "alert",
        "LOCK",
        "#dc2626",
        `TsProxy: Proxy Blocked — ${preflight.proxyMessage}`
      );
    } else if (preflight.proxyLevelOfControl === "controlled_by_other_extensions") {
      await this.updateActionIndicator(
        "alert",
        "OVR",
        "#d97706",
        `TsProxy: Proxy Overridden — ${preflight.proxyMessage}`
      );
    }
  }

  private async updateActionIndicator(
    iconKey: ActionIndicatorIcon,
    text: string,
    color: string,
    title: string,
    force = false
  ): Promise<void> {
    const key = `${iconKey}|${text}|${color}|${title}`;
    if (!force && key === this.lastIndicatorKey) {
      return;
    }
    this.lastIndicatorKey = key;
    const tasks: Promise<unknown>[] = [
      chrome.action.setIcon({
        path: {
          16: `icons/modes/${iconKey}-16.png`,
          32: `icons/modes/${iconKey}-32.png`,
        },
      }),
      chrome.action.setBadgeText({ text }),
      chrome.action.setTitle({ title }),
    ];
    if (text !== "") {
      tasks.push(
        chrome.action.setBadgeBackgroundColor({ color }),
        chrome.action.setBadgeTextColor({ color: "#ffffff" })
      );
    }
    await Promise.allSettled(tasks);
  }
}
