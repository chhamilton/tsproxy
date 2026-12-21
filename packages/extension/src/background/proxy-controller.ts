import {
  CombinedConflict,
  EngineStatus,
  FailSafeMode,
  ProxyMode,
  analyzeCombinedRoutes,
  decodeRendezvousUri,
  generatePacScript,
  isAllowedBrowseUrl,
} from "@tsproxy/shared";
import {
  EnvironmentPreflight,
  ExtensionStateSnapshot,
  FailClosedAlert,
  ImportedEngineRecord,
  ManagedEngineView,
  PopupCommand,
  ThemePreference,
} from "../shared-types.js";
import { AutoRestartPolicy } from "./auto-restart.js";
import { LocalPortTransport } from "./local-port-transport.js";
import { createInitialPreflight, probeEnvironmentPreflight } from "./preflight.js";
import { RemoteWsTransport } from "./remote-ws-transport.js";

const FAIL_CLOSED_NOTIF_ID = "tsproxy-fail-closed";
const FAIL_OPEN_NOTIF_ID = "tsproxy-fail-open";
export const KEEPALIVE_ALARM_NAME = "tsproxy-health-check";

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

interface PersistedExtensionConfig {
  proxyMode: ProxyMode;
  failSafeMode: FailSafeMode;
  theme: ThemePreference;
  activeEngineId: string | null;
  localEngineId: string | null;
  localEngineLabel: string;
  localEngineDesiredRunning: boolean;
  profileLabel: string;
  remoteEngines: Record<string, ImportedEngineRecord>;
}

const DEFAULT_CONFIG: PersistedExtensionConfig = {
  proxyMode: "default",
  failSafeMode: "fail_closed",
  theme: "system",
  activeEngineId: null,
  localEngineId: null,
  localEngineLabel: "Local Engine",
  localEngineDesiredRunning: false,
  profileLabel: "Secondary Profile",
  remoteEngines: {},
};

export class ProxyController {
  private config: PersistedExtensionConfig = { ...DEFAULT_CONFIG, remoteEngines: {} };
  private failClosedAlert: FailClosedAlert | null = null;
  private preflight: EnvironmentPreflight = createInitialPreflight();
  private combinedConflicts: CombinedConflict[] = [];
  private lastError: string | null = null;
  private pendingTailnetAutoSwitch = false;
  private pendingOpenLoginUrl = false;
  private lastOpenedBrowseUrl: string | null = null;
  private lastSyncedModeKey: string | null = null;
  private lastAppliedProxyKey: string | null = null;
  private lastIndicatorKey: string | null = null;
  private popupPorts = new Set<chrome.runtime.Port>();

  private readonly autoRestartPolicy = new AutoRestartPolicy();
  private autoRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private healthyStabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingMinimizeOnAutoRestart = false;

  private readonly localTransport: LocalPortTransport;
  private readonly remoteTransports = new Map<string, RemoteWsTransport>();
  private readonly readyPromise: Promise<void>;

  constructor() {
    this.localTransport = new LocalPortTransport(__TSPROXY_CONFIG__.iwaOrigin, {
      onAnnounce: (status) => {
        void this.handleLocalAnnounce(status);
      },
      onStatusUpdate: (status) => {
        void this.handleLocalStatusUpdate(status);
      },
      onDisconnected: (reason, intentional) => {
        void this.handleLocalDisconnected(reason, intentional);
      },
      onWakeDetected: () => {
        void this.handleLocalWakeDetected();
      },
      onLaunchStateChange: () => {
        this.broadcastState();
      },
      onLaunchNotInstalled: () => {
        void this.handleLocalLaunchNotInstalled();
      },
    });

    this.readyPromise = this.init();
  }

  private async init(): Promise<void> {
    const [localData, sessionData] = await Promise.all([
      chrome.storage.local.get(["tsproxyConfig"]),
      chrome.storage.session.get(["failClosedAlert"]),
    ]);

    if (localData.tsproxyConfig) {
      this.config = {
        ...DEFAULT_CONFIG,
        ...(localData.tsproxyConfig as Partial<PersistedExtensionConfig>),
        remoteEngines: {
          ...((localData.tsproxyConfig as PersistedExtensionConfig).remoteEngines ?? {}),
        },
      };
    }

    if (sessionData.failClosedAlert) {
      this.failClosedAlert = sessionData.failClosedAlert as FailClosedAlert;
    }

    for (const rec of Object.values(this.config.remoteEngines)) {
      this.startRemoteTransport(rec);
    }

    await this.refreshPreflight();

    // After browser restart / SW wakeup, if user left proxyMode in tunnel mode, evaluate fail-safe cleanly.
    if (
      this.config.proxyMode !== "default" &&
      this.config.proxyMode !== "direct" &&
      !this.failClosedAlert?.active
    ) {
      if (!this.hasReadyRouteForCurrentMode()) {
        // Give local/remote engines a brief window on fresh SW wake before asserting fail-closed
        setTimeout(() => {
          void this.readyPromise.then(() => {
            if (
              this.config.proxyMode !== "default" &&
              this.config.proxyMode !== "direct" &&
              !this.hasReadyRouteForCurrentMode() &&
              !this.failClosedAlert?.active
            ) {
              void this.triggerFailSafe("Engine offline after browser/worker restart");
            }
          });
        }, 3000);
      } else {
        await this.applyEffectiveProxy(true);
      }
    } else {
      await this.applyEffectiveProxy(true);
    }

    if (
      this.config.localEngineDesiredRunning &&
      this.hasLocalEngineEntry() &&
      !this.localTransport.isConnected()
    ) {
      setTimeout(() => {
        void this.readyPromise.then(() => {
          if (
            this.config.localEngineDesiredRunning &&
            this.hasLocalEngineEntry() &&
            !this.localTransport.isConnected()
          ) {
            this.scheduleLocalAutoRestart("Engine offline after browser/worker restart");
          }
        });
      }, 4000);
    }

    await this.syncHealthAlarm();

    const onEnvChange = () => {
      void this.refreshPreflight()
        .then(() => {
          if (
            this.config.proxyMode !== "default" &&
            this.preflight.proxyLevelOfControl !== "controlled_by_this_extension"
          ) {
            this.lastAppliedProxyKey = null;
          }
          return this.syncBlockedIndicator();
        })
        .then(() => this.broadcastState());
    };
    if (chrome.proxy?.settings?.onChange) {
      chrome.proxy.settings.onChange.addListener(onEnvChange);
    }
    if (chrome.permissions?.onAdded) {
      chrome.permissions.onAdded.addListener(onEnvChange);
    }
    if (chrome.permissions?.onRemoved) {
      chrome.permissions.onRemoved.addListener(onEnvChange);
    }

    chrome.notifications.onButtonClicked.addListener((notifId, btnIdx) => {
      if (notifId !== FAIL_CLOSED_NOTIF_ID) return;
      void this.handleNotificationButton(btnIdx);
    });
  }

  attachPopupPort(port: chrome.runtime.Port): void {
    this.popupPorts.add(port);
    port.onDisconnect.addListener(() => {
      this.popupPorts.delete(port);
    });
    void this.readyPromise.then(async () => {
      await this.refreshPreflight();
      await this.syncBlockedIndicator();
      await this.localTransport.checkLivenessIfStale();
      try {
        port.postMessage({ type: "STATE_SNAPSHOT", state: this.getSnapshot() });
      } catch {
        // Ignore closed popup
      }
    });
  }

  async handleCommand(cmd: PopupCommand): Promise<unknown> {
    await this.readyPromise;
    this.lastError = null;

    switch (cmd.type) {
      case "popup.getState": {
        await this.refreshPreflight();
        await this.syncBlockedIndicator();
        await this.localTransport.checkLivenessIfStale();
        return this.getSnapshot();
      }
      case "ui.setTheme": {
        this.config.theme = cmd.theme;
        await this.saveConfig();
        this.broadcastState();
        return this.getSnapshot();
      }
      case "preflight.recheck": {
        await this.refreshPreflight();
        await this.syncBlockedIndicator();
        this.broadcastState();
        return this.getSnapshot();
      }
      case "proxy.setMode": {
        await this.setProxyMode(cmd.mode);
        return this.getSnapshot();
      }
      case "proxy.setFailSafeMode": {
        this.config.failSafeMode = cmd.mode;
        await this.saveConfig();
        this.broadcastState();
        return this.getSnapshot();
      }
      case "engine.selectActive": {
        this.config.activeEngineId = cmd.engineId;
        await this.saveConfig();
        await this.reconcileActiveProxy();
        this.broadcastState();
        return this.getSnapshot();
      }
      case "engine.launchLocal": {
        this.cancelAutoRestart();
        this.autoRestartPolicy.reset();
        this.pendingMinimizeOnAutoRestart = false;
        const res = await this.localTransport.launchOrFocusIwa();
        if (!res.ok) {
          this.lastError = res.error ?? "Failed to launch IWA";
        }
        this.broadcastState();
        return res;
      }
      case "engine.clearLaunchState": {
        this.localTransport.clearLaunchState();
        return this.getSnapshot();
      }
      case "engine.minimizeLocal": {
        const ok = await this.localTransport.minimizeIwa();
        this.broadcastState();
        return { ok };
      }
      case "engine.importRemote": {
        const payload = decodeRendezvousUri(cmd.uri);
        if (payload.id === this.config.localEngineId) {
          throw new Error(
            "This key belongs to your same-profile IWA, which is already connected automatically as Admin."
          );
        }
        const rec: ImportedEngineRecord = {
          id: payload.id,
          clientId: "",
          port: payload.port,
          secret: payload.secret,
          label: cmd.customLabel?.trim() || payload.label,
          addedAt: Date.now(),
          pendingInviteSeq: payload.seq,
          pendingInviteExpiresAt: payload.exp,
        };
        const existing = this.remoteTransports.get(rec.id);
        existing?.stop();
        this.config.remoteEngines[rec.id] = rec;
        if (!this.config.activeEngineId) {
          this.config.activeEngineId = rec.id;
        }
        await this.saveConfig();
        this.startRemoteTransport(rec);
        void this.syncHealthAlarm();
        this.broadcastState();
        return this.getSnapshot();
      }
      case "engine.removeRemote": {
        const t = this.remoteTransports.get(cmd.engineId);
        t?.stop();
        this.remoteTransports.delete(cmd.engineId);
        delete this.config.remoteEngines[cmd.engineId];
        if (this.config.activeEngineId === cmd.engineId) {
          this.config.activeEngineId = this.config.localEngineId ?? Object.keys(this.config.remoteEngines)[0] ?? null;
        }
        await this.saveConfig();
        void this.syncHealthAlarm();
        await this.reconcileActiveProxy();
        this.broadcastState();
        return this.getSnapshot();
      }
      case "engine.setProfileLabel": {
        this.config.profileLabel = cmd.label.trim().slice(0, 64) || "Secondary Profile";
        await this.saveConfig();
        for (const transport of this.remoteTransports.values()) {
          transport.reconnectForLabelUpdate();
        }
        this.broadcastState();
        return this.getSnapshot();
      }
      case "engine.adminRpc": {
        if (cmd.req.method === "engine.minimize") {
          const ok = await this.localTransport.minimizeIwa();
          this.broadcastState();
          return { ok };
        }
        if (cmd.req.method === "engine.login" && !cmd.req.params?.authKey) {
          const localStatus = this.localTransport.getStatus();
          const curUrl = localStatus?.browseToUrl;
          if (curUrl) {
            if (!isAllowedBrowseUrl(curUrl, localStatus?.controlUrl)) {
              this.pendingOpenLoginUrl = false;
              throw new Error("Refusing to open login URL with disallowed scheme");
            }
            this.lastOpenedBrowseUrl = curUrl;
            this.pendingOpenLoginUrl = false;
            void chrome.tabs.create({ url: curUrl });
            return { ok: true, browseToUrl: curUrl };
          }
          this.pendingOpenLoginUrl = true;
        }
        const res = await this.localTransport.sendRpc(cmd.req);
        if (cmd.req.method === "engine.setLabel") {
          this.config.localEngineLabel = cmd.req.params.label;
          await this.saveConfig();
        }
        return res;
      }
      case "failClosed.recover": {
        if (cmd.action === "relaunch") {
          this.cancelAutoRestart();
          this.autoRestartPolicy.reset();
          this.pendingMinimizeOnAutoRestart = false;
          const res = await this.localTransport.launchOrFocusIwa();
          if (!res.ok) {
            this.lastError = res.error ?? "Failed to relaunch IWA";
          }
          this.broadcastState();
          return res;
        }
        if (cmd.action === "default") {
          await this.setProxyMode("default");
        } else {
          await this.setProxyMode("direct");
        }
        return this.getSnapshot();
      }
    }
  }

  private async handleNotificationButton(btnIdx: number): Promise<void> {
    await this.readyPromise;
    const hasLocal = this.hasLocalEngineEntry();
    if (hasLocal) {
      if (btnIdx === 0) {
        await this.localTransport.launchOrFocusIwa();
      } else {
        await this.setProxyMode("default");
      }
    } else {
      if (btnIdx === 0) {
        await this.setProxyMode("default");
      } else {
        await this.setProxyMode("direct");
      }
    }
  }

  private hasLocalEngineEntry(): boolean {
    return this.localTransport.isConnected() || this.config.localEngineId !== null;
  }

  private startRemoteTransport(rec: ImportedEngineRecord): void {
    const transport = new RemoteWsTransport(rec, {
      getProfileLabel: () => this.config.profileLabel,
      onPairCredentials: async (engineId, clientId, clientSecret) => {
        rec.clientId = clientId;
        rec.secret = clientSecret;
        delete rec.pendingInviteSeq;
        delete rec.pendingInviteExpiresAt;
        const stored = this.config.remoteEngines[engineId];
        if (stored && stored !== rec) {
          stored.clientId = clientId;
          stored.secret = clientSecret;
          delete stored.pendingInviteSeq;
          delete stored.pendingInviteExpiresAt;
        }
        await this.saveConfig();
        this.broadcastState();
      },
      onStatusUpdate: (engineId, status) => {
        void this.handleRemoteStatusUpdate(engineId, status);
      },
      onAuthError: (engineId, error) => {
        this.broadcastState();
        void this.handleEngineLoss(engineId, `Auth error: ${error}`);
      },
      onDisconnected: (engineId, reason) => {
        void this.handleEngineLoss(engineId, reason);
      },
      onStateChange: () => {
        this.broadcastState();
      },
    });
    this.remoteTransports.set(rec.id, transport);
    transport.start();
  }

  async handleStartup(): Promise<void> {
    await this.readyPromise;
    await this.refreshPreflight();
    await this.syncHealthAlarm();
    for (const remote of this.remoteTransports.values()) {
      remote.ensureConnected();
    }
    if (
      this.config.localEngineDesiredRunning &&
      this.hasLocalEngineEntry() &&
      !this.localTransport.isConnected()
    ) {
      this.scheduleLocalAutoRestart("Engine offline on browser startup");
    }
  }

  async handleHealthAlarm(): Promise<void> {
    await this.readyPromise;
    if (this.localTransport.isConnected()) {
      await this.localTransport.checkLivenessIfStale(15_000);
    } else if (this.config.localEngineDesiredRunning && this.hasLocalEngineEntry()) {
      this.scheduleLocalAutoRestart("Engine offline on health check");
    }
    for (const remote of this.remoteTransports.values()) {
      remote.ensureConnected();
    }
    await this.syncHealthAlarm();
  }

  private async syncHealthAlarm(): Promise<void> {
    if (
      typeof chrome.alarms?.create !== "function" ||
      typeof chrome.alarms?.clear !== "function"
    ) {
      return;
    }
    const needed =
      this.config.localEngineDesiredRunning || Object.keys(this.config.remoteEngines).length > 0;
    try {
      if (needed) {
        await chrome.alarms.create(KEEPALIVE_ALARM_NAME, { periodInMinutes: 1 });
      } else {
        await chrome.alarms.clear(KEEPALIVE_ALARM_NAME);
      }
    } catch {
      // Ignore alarm errors in restricted/mock environments
    }
  }

  private cancelAutoRestart(): void {
    if (this.autoRestartTimer !== null) {
      clearTimeout(this.autoRestartTimer);
      this.autoRestartTimer = null;
    }
  }

  private clearStabilityTimer(): void {
    if (this.healthyStabilityTimer !== null) {
      clearTimeout(this.healthyStabilityTimer);
      this.healthyStabilityTimer = null;
    }
  }

  private async handleLocalWakeDetected(): Promise<void> {
    await this.readyPromise;
    if (!this.localTransport.isConnected()) return;
    void this.localTransport
      .sendRpc({
        method: "engine.refreshNetwork",
        params: { reason: "extension-wake", forceReset: true },
      })
      .catch(() => {
        // Ignore transient wake RPC errors
      });
  }

  private async handleLocalDisconnected(reason: string, intentional: boolean): Promise<void> {
    await this.readyPromise;
    this.clearStabilityTimer();
    const localId = this.config.localEngineId ?? "__local__";
    if (intentional) {
      this.cancelAutoRestart();
      this.pendingMinimizeOnAutoRestart = false;
      this.config.localEngineDesiredRunning = false;
      await this.saveConfig();
      void this.syncHealthAlarm();
      await this.handleEngineLoss(localId, reason);
      return;
    }
    await this.handleEngineLoss(localId, reason);
    this.scheduleLocalAutoRestart(reason);
  }

  private scheduleLocalAutoRestart(reason: string): void {
    if (
      !this.config.localEngineDesiredRunning ||
      !this.hasLocalEngineEntry() ||
      this.localTransport.isConnected() ||
      this.autoRestartTimer !== null
    ) {
      return;
    }
    const decision = this.autoRestartPolicy.canAttempt();
    if (!decision.allowed) {
      this.lastError =
        "Local IWA stopped unexpectedly multiple times; click Launch IWA to retry.";
      this.broadcastState();
      return;
    }
    this.autoRestartTimer = setTimeout(() => {
      this.autoRestartTimer = null;
      if (!this.config.localEngineDesiredRunning || this.localTransport.isConnected()) {
        return;
      }
      this.autoRestartPolicy.recordAttempt();
      this.pendingMinimizeOnAutoRestart = this.localTransport.wasLastWindowMinimized();
      void this.localTransport.relaunchCrashedIwa().then((res) => {
        if (!res.ok) {
          this.lastError = res.error ?? `Auto-restart failed (${reason})`;
        }
        this.broadcastState();
      });
    }, decision.delayMs);
  }

  private async handleLocalLaunchNotInstalled(): Promise<void> {
    await this.readyPromise;
    this.cancelAutoRestart();
    this.clearStabilityTimer();
    this.pendingMinimizeOnAutoRestart = false;
    this.pendingTailnetAutoSwitch = false;
    this.config.localEngineDesiredRunning = false;
    if (this.config.localEngineId !== null) {
      const oldId = this.config.localEngineId;
      this.config.localEngineId = null;
      if (this.config.activeEngineId === oldId) {
        this.config.activeEngineId = Object.keys(this.config.remoteEngines)[0] ?? null;
      }
    }
    await this.saveConfig();
    void this.syncHealthAlarm();
    this.broadcastState();
  }

  private async handleLocalAnnounce(status: EngineStatus): Promise<void> {
    await this.readyPromise;
    this.cancelAutoRestart();
    this.clearStabilityTimer();
    this.config.localEngineId = status.instanceId;
    this.config.localEngineLabel = status.label;
    this.config.localEngineDesiredRunning = true;
    if (!this.config.activeEngineId) {
      this.config.activeEngineId = status.instanceId;
    }
    if (this.pendingTailnetAutoSwitch) {
      this.pendingTailnetAutoSwitch = false;
      this.config.proxyMode = "tailnet";
    }
    if (this.pendingMinimizeOnAutoRestart) {
      this.pendingMinimizeOnAutoRestart = false;
      void this.localTransport.minimizeIwa();
    }
    this.healthyStabilityTimer = setTimeout(() => {
      this.healthyStabilityTimer = null;
      if (this.localTransport.isConnected()) {
        this.autoRestartPolicy.reset();
      }
    }, this.autoRestartPolicy.stableResetMs);
    await this.saveConfig();
    void this.syncHealthAlarm();

    if (this.failClosedAlert?.active && this.hasReadyRouteForCurrentMode()) {
      await this.clearFailClosedAlert();
    }

    await this.reconcileActiveProxy();
    this.syncModeToLocalIwa(true);
    this.broadcastState();
  }

  private async handleLocalStatusUpdate(status: EngineStatus): Promise<void> {
    await this.readyPromise;
    if (status.label !== this.config.localEngineLabel) {
      this.config.localEngineLabel = status.label;
      await this.saveConfig();
    }

    if (
      status.browseToUrl &&
      status.backendState === "NeedsLogin" &&
      this.pendingOpenLoginUrl &&
      status.browseToUrl !== this.lastOpenedBrowseUrl
    ) {
      this.pendingOpenLoginUrl = false;
      if (isAllowedBrowseUrl(status.browseToUrl, status.controlUrl)) {
        this.lastOpenedBrowseUrl = status.browseToUrl;
        void chrome.tabs.create({ url: status.browseToUrl });
      } else {
        this.lastError = "Refusing to open login URL with disallowed scheme";
      }
    }
    if (status.backendState === "Running") {
      this.pendingOpenLoginUrl = false;
      this.lastOpenedBrowseUrl = null;
    }

    if (this.failClosedAlert?.active && this.hasReadyRouteForCurrentMode()) {
      await this.clearFailClosedAlert();
    }

    await this.reconcileActiveProxy();
    this.broadcastState();
  }

  private async handleRemoteStatusUpdate(_engineId: string, _status: EngineStatus): Promise<void> {
    await this.readyPromise;
    if (this.failClosedAlert?.active && this.hasReadyRouteForCurrentMode()) {
      await this.clearFailClosedAlert();
    }
    await this.reconcileActiveProxy();
    this.broadcastState();
  }

  private async handleEngineLoss(engineId: string, reason: string): Promise<void> {
    await this.readyPromise;
    const mode = this.config.proxyMode;
    if (mode === "default" || mode === "direct") {
      this.broadcastState();
      return;
    }

    if (mode === "combined") {
      if (!this.hasReadyRouteForCurrentMode()) {
        await this.triggerFailSafe(`All combined tailnet engines unavailable (${reason})`);
      } else {
        await this.applyEffectiveProxy();
      }
      this.broadcastState();
      return;
    }

    if (this.config.activeEngineId === engineId || !this.getActiveEngineStatus()) {
      await this.triggerFailSafe(reason);
    }
    this.broadcastState();
  }

  private async setProxyMode(mode: ProxyMode): Promise<void> {
    if (mode === "default") {
      this.pendingTailnetAutoSwitch = false;
      this.config.proxyMode = mode;
      await this.saveConfig();
      await this.clearFailClosedAlert();
      await this.applyEffectiveProxy(true);
      this.broadcastState();
      return;
    }

    await this.refreshPreflight();
    if (!this.preflight.canControlProxy) {
      this.lastError = this.preflight.proxyMessage;
      await this.syncBlockedIndicator();
      this.broadcastState();
      return;
    }

    if (mode === "direct") {
      this.pendingTailnetAutoSwitch = false;
      this.config.proxyMode = mode;
      await this.saveConfig();
      await this.clearFailClosedAlert();
      await this.applyEffectiveProxy(true);
      this.broadcastState();
      return;
    }

    // If user chooses tunnel mode while local IWA isn't running yet, auto-launch it if local engine is selected
    const targetingLocal =
      !this.config.activeEngineId ||
      this.config.activeEngineId === "__local__" ||
      this.config.activeEngineId === this.config.localEngineId;

    if (mode === "tailnet" && !this.localTransport.isConnected() && targetingLocal) {
      if (!this.hasLocalEngineEntry()) {
        this.lastError =
          "Local IWA is not installed in this profile. Click 'Install IWA' or select a shared remote engine.";
        this.broadcastState();
        return;
      }
      this.pendingTailnetAutoSwitch = true;
      const launch = await this.localTransport.launchOrFocusIwa();
      if (!launch.ok) {
        this.pendingTailnetAutoSwitch = false;
        this.lastError = launch.error ?? "Engine must be running first";
        this.broadcastState();
        return;
      }
      this.broadcastState();
      return;
    }

    if (mode === "exit_node") {
      const eng = this.getActiveEngineStatus();
      if (!eng || !eng.activeExitNode) {
        this.lastError = "Select an active Exit Node on the engine before enabling Exit Node mode.";
        this.broadcastState();
        return;
      }
    }

    if (mode === "combined" && this.getAllRunningEngines().length === 0) {
      this.lastError = "At least one running engine is required for Combined Tailnet mode.";
      this.broadcastState();
      return;
    }

    this.config.proxyMode = mode;
    await this.saveConfig();
    await this.clearFailClosedAlert();
    await this.applyEffectiveProxy(true);
    this.broadcastState();
  }

  private async reconcileActiveProxy(): Promise<void> {
    const mode = this.config.proxyMode;
    if (mode === "default" || mode === "direct" || this.failClosedAlert?.active) {
      return;
    }

    if (mode === "exit_node") {
      const eng = this.getActiveEngineStatus();
      if (!eng || eng.backendState !== "Running" || !eng.socksPort) {
        await this.triggerFailSafe("Active engine stopped");
        return;
      }
      if (!eng.activeExitNode) {
        await this.triggerFailSafe("Active Exit Node was cleared on host engine");
        return;
      }
    } else if (mode === "tailnet") {
      const eng = this.getActiveEngineStatus();
      if (!eng || eng.backendState !== "Running" || !eng.socksPort) {
        await this.triggerFailSafe("Active engine stopped");
        return;
      }
    } else if (mode === "combined") {
      if (this.getAllRunningEngines().length === 0) {
        await this.triggerFailSafe("No running engines available for Combined mode");
        return;
      }
    }

    await this.applyEffectiveProxy();
  }

  private hasReadyRouteForCurrentMode(): boolean {
    const mode = this.config.proxyMode;
    if (mode === "default" || mode === "direct") return true;
    if (mode === "combined") return this.getAllRunningEngines().length > 0;
    const eng = this.getActiveEngineStatus();
    if (!eng || eng.backendState !== "Running" || !eng.socksPort) return false;
    if (mode === "exit_node" && !eng.activeExitNode) return false;
    return true;
  }

  private async triggerFailSafe(reason: string): Promise<void> {
    const targetMode = this.config.proxyMode;
    if (this.config.failSafeMode === "fail_open") {
      this.config.proxyMode = "default";
      await this.saveConfig();
      await this.clearFailClosedAlert();
      await this.applyEffectiveProxy(true);
      chrome.notifications.create(FAIL_OPEN_NOTIF_ID, {
        type: "basic",
        iconUrl: "icons/icon-128.png",
        title: "TsProxy: Reverted to Default Proxy",
        message: `${reason}. Fail-open policy restored default browser proxy.`,
      });
      return;
    }

    this.failClosedAlert = {
      active: true,
      reason,
      targetMode,
      at: Date.now(),
    };
    await chrome.storage.session.set({ failClosedAlert: this.failClosedAlert });
    await this.applyEffectiveProxy(true);

    const hasLocal = this.hasLocalEngineEntry();
    chrome.notifications.create(FAIL_CLOSED_NOTIF_ID, {
      type: "basic",
      iconUrl: "icons/icon-128.png",
      title: "TsProxy: Tunnel Disconnected (Fail-Closed)",
      message: `${reason}. Targeted traffic is blocked until you relaunch or switch proxy mode.`,
      requireInteraction: true,
      buttons: hasLocal
        ? [{ title: "Relaunch Engine" }, { title: "Switch to Default" }]
        : [{ title: "Switch to Default" }, { title: "Switch to Direct" }],
    });
  }

  private async clearFailClosedAlert(): Promise<void> {
    if (this.failClosedAlert) {
      this.failClosedAlert = null;
      await chrome.storage.session.remove(["failClosedAlert"]);
      try {
        chrome.notifications.clear(FAIL_CLOSED_NOTIF_ID);
      } catch {
        // Ignore
      }
    }
  }

  private async applyEffectiveProxy(force = false): Promise<void> {
    const allEngines = this.getAllStatuses();
    let attemptedProxySet = false;

    try {
      if (this.failClosedAlert?.active) {
        const pac = generatePacScript({
          mode: "fail_closed",
          failClosedTargetMode: this.failClosedAlert.targetMode,
          allEngines,
        });
        if (this.preflight.proxyApiAvailable && this.preflight.hasProxyPermission) {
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
          `FAIL-CLOSED: ${this.failClosedAlert.reason}`,
          force
        );
      } else {
        const mode = this.config.proxyMode;
        if (mode === "default") {
          this.combinedConflicts = [];
          if (this.preflight.proxyApiAvailable && this.preflight.hasProxyPermission) {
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
          const eng = this.getActiveEngineStatus();
          if (eng && eng.socksPort) {
            const pac = generatePacScript({ mode: "tailnet", activeEngine: eng });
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
          await this.updateActionIndicator("tailnet", "", "#16a34a", "TsProxy: Tailnet Only", force);
        } else if (mode === "combined") {
          const running = this.getAllRunningEngines();
          const analysis = analyzeCombinedRoutes(running);
          this.combinedConflicts = analysis.conflicts;
          if (running.length > 0) {
            const pac = generatePacScript({ mode: "combined", allEngines: running });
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
            analysis.conflicts.length > 0 ? "combined-conflict" : "combined",
            "",
            "#6366f1",
            analysis.conflicts.length > 0
              ? `TsProxy: Combined (${running.length} engines, ${analysis.conflicts.length} conflict(s))`
              : `TsProxy: Combined (${running.length} engines)`,
            force
          );
        } else if (mode === "exit_node") {
          this.combinedConflicts = [];
          const eng = this.getActiveEngineStatus();
          if (eng && eng.socksPort && eng.activeExitNode) {
            const pac = generatePacScript({ mode: "exit_node", activeEngine: eng });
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
            "exit_node",
            "",
            "#c026d3",
            `TsProxy: Exit Node (${eng?.activeExitNode?.label ?? "None"})`,
            force
          );
        }
      }
    } catch (err) {
      this.lastAppliedProxyKey = null;
      this.lastIndicatorKey = null;
      this.lastError = err instanceof Error ? err.message : String(err);
      await this.refreshPreflight();
      await this.syncBlockedIndicator();
      return;
    }

    if (attemptedProxySet || force) {
      await this.refreshPreflight();
      if (
        attemptedProxySet &&
        this.preflight.proxyLevelOfControl !== "controlled_by_this_extension"
      ) {
        this.lastError = this.preflight.proxyMessage;
      }
      await this.syncBlockedIndicator();
    }
    this.syncModeToLocalIwa();
  }

  private syncModeToLocalIwa(force = false): void {
    if (!this.localTransport.isConnected()) return;
    const mode = this.config.proxyMode;
    const failClosed = Boolean(this.failClosedAlert?.active);
    const key = `${mode}|${failClosed}`;
    if (!force && this.lastSyncedModeKey === key) return;
    this.lastSyncedModeKey = key;
    void this.localTransport
      .sendRpc({
        method: "proxy.syncMode",
        params: { mode, failClosed },
      })
      .catch(() => {
        if (this.lastSyncedModeKey === key) {
          this.lastSyncedModeKey = null;
        }
      });
  }

  private async syncBlockedIndicator(): Promise<void> {
    if (this.preflight.canControlProxy) {
      return;
    }
    if (this.preflight.proxyStatus === "error") {
      await this.updateActionIndicator(
        "alert",
        "LOCK",
        "#dc2626",
        `TsProxy: Proxy Blocked — ${this.preflight.proxyMessage}`
      );
    } else if (this.preflight.proxyLevelOfControl === "controlled_by_other_extensions") {
      await this.updateActionIndicator(
        "alert",
        "OVR",
        "#d97706",
        `TsProxy: Proxy Overridden — ${this.preflight.proxyMessage}`
      );
    }
  }

  private async updateActionIndicator(
    iconKey:
      | "default"
      | "direct"
      | "tailnet"
      | "combined"
      | "combined-conflict"
      | "exit_node"
      | "alert",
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

  private async refreshPreflight(): Promise<EnvironmentPreflight> {
    this.preflight = await probeEnvironmentPreflight();
    return this.preflight;
  }

  private getAllStatuses(): EngineStatus[] {
    const out: EngineStatus[] = [];
    const localSt = this.localTransport.getStatus();
    if (localSt) out.push(localSt);
    for (const remote of this.remoteTransports.values()) {
      const st = remote.getStatus();
      if (st) out.push(st);
    }
    return out;
  }

  private getAllRunningEngines(): EngineStatus[] {
    return this.getAllStatuses().filter(
      (s) => s.backendState === "Running" && typeof s.socksPort === "number" && s.socksPort > 0
    );
  }

  private getActiveEngineStatus(): EngineStatus | null {
    const activeId = this.config.activeEngineId;
    const localSt = this.localTransport.getStatus();
    if (!activeId) return localSt;
    if (localSt && localSt.instanceId === activeId) return localSt;
    return this.remoteTransports.get(activeId)?.getStatus() ?? null;
  }

  private buildEngineViews(): ManagedEngineView[] {
    const views: ManagedEngineView[] = [];
    const localStatus = this.localTransport.getStatus();
    const localId = localStatus?.instanceId ?? this.config.localEngineId ?? "__local__";
    views.push({
      id: localId,
      label: localStatus?.label ?? this.config.localEngineLabel,
      role: "admin",
      connected: this.localTransport.isConnected(),
      authError: null,
      status: localStatus,
    });

    for (const rec of Object.values(this.config.remoteEngines)) {
      const tr = this.remoteTransports.get(rec.id);
      const st = tr?.getStatus() ?? null;
      views.push({
        id: rec.id,
        label: rec.label,
        role: "readonly",
        connected: tr?.isConnected() ?? false,
        authError: tr?.getAuthError() ?? null,
        lastConnectError: tr?.getLastConnectError() ?? null,
        status: st,
        port: rec.port,
        clientId: rec.clientId,
      });
    }
    return views;
  }

  getSnapshot(): ExtensionStateSnapshot {
    return {
      proxyMode: this.config.proxyMode,
      failSafeMode: this.config.failSafeMode,
      activeEngineId: this.config.activeEngineId ?? this.config.localEngineId ?? "__local__",
      profileLabel: this.config.profileLabel,
      localIwaOrigin: __TSPROXY_CONFIG__.iwaOrigin,
      localIwaWindowOpen: this.localTransport.getWindowId() !== null,
      localIwaKnownInstalled: this.hasLocalEngineEntry(),
      localIwaLaunchState: this.localTransport.getLaunchState(),
      levelOfControl: this.preflight.proxyLevelOfControl,
      preflight: this.preflight,
      theme: this.config.theme,
      combinedConflicts: this.combinedConflicts,
      failClosedAlert: this.failClosedAlert,
      engines: this.buildEngineViews(),
      lastError: this.lastError,
    };
  }

  private broadcastState(): void {
    const snapshot = this.getSnapshot();
    for (const port of this.popupPorts) {
      try {
        port.postMessage({ type: "STATE_SNAPSHOT", state: snapshot });
      } catch {
        this.popupPorts.delete(port);
      }
    }
  }

  private async saveConfig(): Promise<void> {
    await chrome.storage.local.set({ tsproxyConfig: this.config });
  }
}
