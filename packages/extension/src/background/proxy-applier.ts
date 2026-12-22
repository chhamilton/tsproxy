import {
  CombinedConflict,
  EngineStatus,
  ProxyMode,
  analyzeCombinedRoutes,
  generatePacScript,
  isValidPort,
} from "@tsproxy/shared";
import { EnvironmentPreflight, FailClosedAlert } from "../shared-types.js";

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

export type ActionIndicatorIcon =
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

  async apply(input: ProxyApplyInput): Promise<ProxyApplyResult> {
    const { mode, failClosedAlert, preflight, activeEngine, allEngines, runningEngines } = input;
    const force = Boolean(input.force);
    let attemptedProxySet = false;

    try {
      if (failClosedAlert?.active) {
        const pac = generatePacScript({
          mode: "fail_closed",
          failClosedTargetMode: failClosedAlert.targetMode,
          allEngines,
        });
        if (preflight.proxyApiAvailable && preflight.hasProxyPermission) {
          const proxyKey = `pac:${pac}`;
          if (force || proxyKey !== this.lastAppliedProxyKey) {
            attemptedProxySet = true;
            await proxySet({
              value: { mode: "pac_script", pacScript: { data: pac } },
              scope: "regular",
            });
            this.lastAppliedProxyKey = proxyKey;
          }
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
          const proxyKey = "default";
          if (force || proxyKey !== this.lastAppliedProxyKey) {
            await proxyClear({ scope: "regular" });
            this.lastAppliedProxyKey = proxyKey;
          }
        }
        await this.updateActionIndicator(
          "default",
          "",
          "#64748b",
          "TsProxy: Default (System)",
          force
        );
      } else if (mode === "direct") {
        this.combinedConflicts = [];
        const proxyKey = "direct";
        if (force || proxyKey !== this.lastAppliedProxyKey) {
          attemptedProxySet = true;
          await proxySet({ value: { mode: "direct" }, scope: "regular" });
          this.lastAppliedProxyKey = proxyKey;
        }
        await this.updateActionIndicator(
          "direct",
          "",
          "#0ea5e9",
          "TsProxy: Direct (No Proxy)",
          force
        );
      } else if (mode === "tailnet") {
        this.combinedConflicts = [];
        if (activeEngine && isValidPort(activeEngine.socksPort)) {
          const pac = generatePacScript({ mode: "tailnet", activeEngine });
          const proxyKey = `pac:${pac}`;
          if (force || proxyKey !== this.lastAppliedProxyKey) {
            attemptedProxySet = true;
            await proxySet({
              value: { mode: "pac_script", pacScript: { data: pac } },
              scope: "regular",
            });
            this.lastAppliedProxyKey = proxyKey;
          }
        }
        const isOffline = Boolean(activeEngine?.networkOffline);
        await this.updateActionIndicator(
          "tailnet",
          isOffline ? "OFF" : "",
          isOffline ? "#d97706" : "#16a34a",
          isOffline ? "TsProxy: Tailnet Only — Network Offline" : "TsProxy: Tailnet Only",
          force
        );
      } else if (mode === "combined") {
        const analysis = analyzeCombinedRoutes(runningEngines);
        this.combinedConflicts = analysis.conflicts;
        if (runningEngines.length > 0) {
          const pac = generatePacScript({ mode: "combined", allEngines: runningEngines });
          const proxyKey = `pac:${pac}`;
          if (force || proxyKey !== this.lastAppliedProxyKey) {
            attemptedProxySet = true;
            await proxySet({
              value: { mode: "pac_script", pacScript: { data: pac } },
              scope: "regular",
            });
            this.lastAppliedProxyKey = proxyKey;
          }
        }
        const isOffline =
          runningEngines.length > 0 && runningEngines.every((e) => Boolean(e.networkOffline));
        const baseTitle =
          analysis.conflicts.length > 0
            ? `TsProxy: Combined (${runningEngines.length} engines, ${analysis.conflicts.length} conflict(s))`
            : `TsProxy: Combined (${runningEngines.length} engines)`;
        await this.updateActionIndicator(
          analysis.conflicts.length > 0 ? "combined-conflict" : "combined",
          isOffline ? "OFF" : "",
          isOffline ? "#d97706" : "#6366f1",
          isOffline ? `${baseTitle} — Network Offline` : baseTitle,
          force
        );
      } else if (mode === "exit_node") {
        this.combinedConflicts = [];
        if (activeEngine && isValidPort(activeEngine.socksPort) && activeEngine.activeExitNode) {
          const pac = generatePacScript({ mode: "exit_node", activeEngine });
          const proxyKey = `pac:${pac}`;
          if (force || proxyKey !== this.lastAppliedProxyKey) {
            attemptedProxySet = true;
            await proxySet({
              value: { mode: "pac_script", pacScript: { data: pac } },
              scope: "regular",
            });
            this.lastAppliedProxyKey = proxyKey;
          }
        }
        const isOffline = Boolean(activeEngine?.networkOffline);
        const baseTitle = `TsProxy: Exit Node (${activeEngine?.activeExitNode?.label ?? "None"})`;
        await this.updateActionIndicator(
          "exit_node",
          isOffline ? "OFF" : "",
          isOffline ? "#d97706" : "#c026d3",
          isOffline ? `${baseTitle} — Network Offline` : baseTitle,
          force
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

  async updateActionIndicator(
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
