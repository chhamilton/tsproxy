import {
  EngineStatus,
  LocalNetworkPermissionState,
  ProtocolIncompatibility,
  ProxyMode,
  decodeRendezvousUri,
  deriveTailnetSshRelayPort,
  hasAdminCapability,
  isAllowedBrowseUrl,
  isValidPort,
  isValidSshRelayPort,
} from "@tsproxy/shared";
import {
  EnvironmentPreflight,
  ExtensionStateSnapshot,
  FailClosedAlert,
  ImportedEngineRecord,
  LocalAutoRestartState,
  ManagedEngineView,
  PopupCommand,
  VersionSkewInfo,
} from "../shared-types.js";
import { AutoRestartPolicy } from "./auto-restart.js";
import {
  DEFAULT_CONFIG,
  PersistedExtensionConfig,
  RESERVED_ENGINE_KEYS,
  VALID_FAIL_SAFE_MODES,
  VALID_PROXY_MODES,
  VALID_RECOVER_ACTIONS,
  VALID_THEMES,
  hasOwn,
  persistSessionKey,
  sanitizePersistedConfig,
} from "./config-store.js";
import {
  FAIL_CLOSED_NOTIF_ID,
  FailClosedManager,
} from "./fail-closed-manager.js";
import {
  FAIL_CLOSED_NOTIFIER_STORAGE_KEY,
  FailClosedNotifier,
  deriveFailClosedNotification,
} from "./fail-closed-notifier.js";
import { LocalPortTransport } from "./local-port-transport.js";
import { createInitialPreflight, probeEnvironmentPreflight } from "./preflight.js";
import { ProxyApplier } from "./proxy-applier.js";
import { RemoteWsTransport } from "./remote-ws-transport.js";

export const KEEPALIVE_ALARM_NAME = "tsproxy-health-check";
export const SSH_RELAY_SYNC_STORAGE_KEY = "tsproxySshRelaySync";

const AUTO_RESTART_ATTEMPTS_STORAGE_KEY = "autoRestartAttempts";
const STARTUP_DEFERRED_STORAGE_KEY = "startupDeferredReason";
const LOCAL_BOOT_GRACE_MS = 5000;
const PREFLIGHT_COALESCE_MS = 250;

function parseSyncedSshRelayDefaultPort(raw: unknown): number | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate = (raw as { defaultPort?: unknown }).defaultPort;
  return isValidSshRelayPort(candidate) ? candidate : null;
}

export class ProxyController {
  private config: PersistedExtensionConfig = { ...DEFAULT_CONFIG, remoteEngines: {} };
  private readonly failClosed = new FailClosedManager();
  private readonly failClosedNotifier = new FailClosedNotifier();
  private readonly proxyApplier = new ProxyApplier();
  private preflight: EnvironmentPreflight = createInitialPreflight();
  private preflightInFlight: Promise<EnvironmentPreflight> | null = null;
  private lastError: string | null = null;
  private pendingTailnetAutoSwitch = false;
  private pendingOpenLoginUrl = false;
  private lastOpenedBrowseUrl: string | null = null;
  private lastSyncedModeKey: string | null = null;
  private syncedSshRelayDefaultPort: number | null = null;
  private lastPushedSyncedSshRelayPort: number | null = null;
  private proxyApplyInFlight: Promise<void> | null = null;
  private proxyApplyQueued = false;
  private proxyApplyQueuedForce = false;
  private popupPorts = new Set<chrome.runtime.Port>();

  private readonly autoRestartPolicy = new AutoRestartPolicy();
  private autoRestartTimer: ReturnType<typeof setTimeout> | null = null;
  private healthyStabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingMinimizeOnAutoRestart = false;
  private localAutoRestartState: LocalAutoRestartState | null = null;
  private lastKnownLocalNetPerm: LocalNetworkPermissionState | null = null;
  private pendingStartupDeferredReason: string | null = null;
  private startupRecoveryPending = false;
  private startupRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private localEngineBooting = false;
  private localEngineBootingTimer: ReturnType<typeof setTimeout> | null = null;
  private localIncompatibility: ProtocolIncompatibility | null = null;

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
      onIncompatible: (incompatibility) => {
        void this.handleLocalIncompatible(incompatibility);
      },
      onWakeDetected: () => {
        void this.handleLocalWakeDetected();
      },
      onLaunchStateChange: (state) => {
        if (
          state === "idle" &&
          !this.localTransport.isConnected() &&
          this.localAutoRestartState?.status === "relaunching"
        ) {
          this.localAutoRestartState = null;
        }
        this.broadcastState();
      },
      onLaunchNotInstalled: () => {
        void this.handleLocalLaunchNotInstalled();
      },
    });

    const onEnvChange = () => {
      void this.readyPromise
        .then(async () => {
          const prevCanControl = this.preflight.canControlProxy;
          await this.refreshPreflight(true);
          if (this.preflight.canControlProxy) {
            if (
              !prevCanControl ||
              (this.config.proxyMode !== "default" &&
                this.preflight.proxyLevelOfControl !== "controlled_by_this_extension")
            ) {
              await this.applyEffectiveProxy(true);
            }
          } else {
            if (
              this.config.proxyMode !== "default" &&
              this.preflight.proxyLevelOfControl !== "controlled_by_this_extension"
            ) {
              this.proxyApplier.invalidateProxyCache();
            }
            await this.proxyApplier.syncBlockedIndicator(this.preflight);
          }
          this.broadcastState();
        })
        .catch(() => {});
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
    if (chrome.windows?.onCreated?.addListener) {
      chrome.windows.onCreated.addListener(() => {
        void this.handleWindowCreated();
      });
    }
    if (chrome.notifications?.onButtonClicked) {
      chrome.notifications.onButtonClicked.addListener((notifId, btnIdx) => {
        if (notifId !== FAIL_CLOSED_NOTIF_ID) return;
        void this.readyPromise.then(() => this.handleNotificationButton(btnIdx)).catch(() => {});
      });
    }

    this.readyPromise = this.init();
  }

  private persistAutoRestartAttempts(): void {
    const attempts = this.autoRestartPolicy.exportAttempts();
    persistSessionKey(AUTO_RESTART_ATTEMPTS_STORAGE_KEY, attempts.length > 0 ? attempts : null);
  }

  private clearLocalBootingTimer(): void {
    if (this.localEngineBootingTimer !== null) {
      clearTimeout(this.localEngineBootingTimer);
      this.localEngineBootingTimer = null;
    }
  }

  private setLocalEngineBooting(booting: boolean, withStoppedGrace = false): void {
    this.clearLocalBootingTimer();
    this.localEngineBooting = booting;
    if (booting && withStoppedGrace) {
      this.localEngineBootingTimer = setTimeout(() => {
        this.localEngineBootingTimer = null;
        if (this.localEngineBooting) {
          this.localEngineBooting = false;
          this.syncFailClosedNotification();
        }
      }, LOCAL_BOOT_GRACE_MS);
    }
  }

  private async init(): Promise<void> {
    const syncGetPromise = (() => {
      try {
        const syncArea = chrome.storage?.sync;
        if (!syncArea || typeof syncArea.get !== "function") {
          return Promise.resolve({} as Record<string, unknown>);
        }
        return Promise.resolve(syncArea.get([SSH_RELAY_SYNC_STORAGE_KEY])).catch(
          () => ({}) as Record<string, unknown>
        );
      } catch {
        return Promise.resolve({} as Record<string, unknown>);
      }
    })();

    const [localData, sessionData, syncData] = await Promise.all([
      chrome.storage.local.get(["tsproxyConfig"]),
      chrome.storage.session.get([
        "failClosedAlert",
        FAIL_CLOSED_NOTIFIER_STORAGE_KEY,
        AUTO_RESTART_ATTEMPTS_STORAGE_KEY,
        STARTUP_DEFERRED_STORAGE_KEY,
      ]),
      syncGetPromise,
      this.localTransport.loadPersistedWindowId(),
    ]);

    this.syncedSshRelayDefaultPort = parseSyncedSshRelayDefaultPort(
      (syncData as Record<string, unknown> | undefined)?.[SSH_RELAY_SYNC_STORAGE_KEY]
    );

    if (localData.tsproxyConfig) {
      this.config = sanitizePersistedConfig(localData.tsproxyConfig);
    }

    if (sessionData.failClosedAlert) {
      this.failClosed.load(sessionData.failClosedAlert as FailClosedAlert);
    }
    this.autoRestartPolicy.loadAttempts(sessionData[AUTO_RESTART_ATTEMPTS_STORAGE_KEY]);
    this.failClosedNotifier.loadPersistedState(sessionData[FAIL_CLOSED_NOTIFIER_STORAGE_KEY]);

    const storedDeferred = sessionData[STARTUP_DEFERRED_STORAGE_KEY];
    if (
      typeof storedDeferred === "string" &&
      storedDeferred.length > 0 &&
      this.shouldAutoStartLocalEngine()
    ) {
      this.pendingStartupDeferredReason = storedDeferred;
    } else if (storedDeferred !== undefined) {
      persistSessionKey(STARTUP_DEFERRED_STORAGE_KEY, null);
    }

    for (const rec of Object.values(this.config.remoteEngines)) {
      this.startRemoteTransport(rec);
    }

    await this.refreshPreflight();

    const localNeedsStartupRecovery =
      this.pendingStartupDeferredReason === null && this.shouldAutoStartLocalEngine();
    if (localNeedsStartupRecovery) {
      this.startupRecoveryPending = true;
    }

    // After browser restart / SW wakeup, if user left proxyMode in tunnel mode, evaluate fail-safe cleanly.
    if (
      this.config.proxyMode !== "default" &&
      this.config.proxyMode !== "direct" &&
      !this.failClosed.isActive()
    ) {
      if (!this.hasReadyRouteForCurrentMode()) {
        // Give local/remote engines a brief window on fresh SW wake before asserting fail-closed
        setTimeout(() => {
          void this.readyPromise.then(() => {
            if (
              this.config.proxyMode !== "default" &&
              this.config.proxyMode !== "direct" &&
              !this.hasReadyRouteForCurrentMode() &&
              !this.failClosed.isActive()
            ) {
              void this.triggerFailSafe("Engine offline after browser/worker restart").then(() => {
                this.broadcastState();
              });
            }
          });
        }, 3000);
      } else {
        await this.applyEffectiveProxy(true);
      }
    } else {
      await this.applyEffectiveProxy(true);
    }

    if (localNeedsStartupRecovery) {
      this.startupRecoveryTimer = setTimeout(() => {
        this.startupRecoveryTimer = null;
        void this.readyPromise.then(() => {
          this.startupRecoveryPending = false;
          if (this.shouldAutoStartLocalEngine()) {
            void this.scheduleLocalAutoRestartWhenWindowReady(
              "Engine offline after browser/worker restart"
            );
          } else {
            this.syncFailClosedNotification();
          }
        });
      }, 4000);
    }

    if (this.failClosed.isActive()) {
      this.syncFailClosedNotification();
    }

    await this.syncHealthAlarm();
  }

  attachPopupPort(port: chrome.runtime.Port): void {
    this.popupPorts.add(port);
    port.onDisconnect.addListener(() => {
      this.popupPorts.delete(port);
    });
    void this.readyPromise.then(async () => {
      await this.refreshPreflight();
      await this.proxyApplier.syncBlockedIndicator(this.preflight);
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
    if (cmd.type !== "popup.getState") {
      this.lastError = null;
    }

    switch (cmd.type) {
      case "popup.getState": {
        await this.refreshPreflight();
        await this.proxyApplier.syncBlockedIndicator(this.preflight);
        await this.localTransport.checkLivenessIfStale();
        return this.getSnapshot();
      }
      case "ui.setTheme": {
        if (!VALID_THEMES.has(cmd.theme)) {
          throw new Error(`Invalid theme preference: ${String(cmd.theme)}`);
        }
        this.config.theme = cmd.theme;
        await this.saveConfig();
        this.broadcastState();
        return this.getSnapshot();
      }
      case "ui.clearError": {
        this.lastError = null;
        this.broadcastState();
        return this.getSnapshot();
      }
      case "preflight.recheck": {
        await this.refreshPreflight(true);
        await this.proxyApplier.syncBlockedIndicator(this.preflight);
        this.broadcastState();
        return this.getSnapshot();
      }
      case "proxy.setMode": {
        if (!VALID_PROXY_MODES.has(cmd.mode)) {
          throw new Error(`Invalid proxy mode: ${String(cmd.mode)}`);
        }
        await this.setProxyMode(cmd.mode);
        return this.getSnapshot();
      }
      case "proxy.setFailSafeMode": {
        if (!VALID_FAIL_SAFE_MODES.has(cmd.mode)) {
          throw new Error(`Invalid fail-safe mode: ${String(cmd.mode)}`);
        }
        this.config.failSafeMode = cmd.mode;
        await this.saveConfig();
        this.broadcastState();
        return this.getSnapshot();
      }
      case "engine.selectActive": {
        if (typeof cmd.engineId !== "string" || cmd.engineId.trim().length === 0) {
          throw new Error("Invalid engineId");
        }
        this.config.activeEngineId = cmd.engineId;
        await this.saveConfig();
        await this.reconcileActiveProxy();
        this.broadcastState();
        return this.getSnapshot();
      }
      case "engine.launchLocal": {
        const res = await this.relaunchLocalIwa("Failed to launch IWA");
        this.broadcastState();
        return res;
      }
      case "engine.focusLocal": {
        this.pendingMinimizeOnAutoRestart = false;
        const res = await this.localTransport.launchOrFocusIwa();
        if (!res.ok) {
          this.lastError = res.error ?? "Failed to focus IWA";
        }
        if (res.ok && cmd.requestLocalNetworkPermission && this.localTransport.isConnected()) {
          void this.localTransport
            .sendRpc({ method: "engine.requestLocalNetworkPermission" })
            .catch(() => {});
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
        if (typeof cmd.uri !== "string") {
          throw new Error("Invalid rendezvous URI");
        }
        if (cmd.customLabel !== undefined && typeof cmd.customLabel !== "string") {
          throw new Error("Invalid custom label");
        }
        const payload = decodeRendezvousUri(cmd.uri);
        if (RESERVED_ENGINE_KEYS.has(payload.id)) {
          throw new Error("Invalid rendezvous instance id");
        }
        if (payload.id === this.config.localEngineId) {
          throw new Error(
            "This key belongs to your same-profile IWA, which is already connected automatically as Admin."
          );
        }
        const safeLabel = (cmd.customLabel ?? "").trim().slice(0, 64) || payload.label;
        const rec: ImportedEngineRecord = {
          id: payload.id,
          clientId: "",
          port: payload.port,
          secret: payload.secret,
          label: safeLabel,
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
        if (typeof cmd.engineId !== "string" || cmd.engineId.trim().length === 0) {
          throw new Error("Invalid engineId");
        }
        const t = this.remoteTransports.get(cmd.engineId);
        t?.stop();
        this.remoteTransports.delete(cmd.engineId);
        if (hasOwn(this.config.remoteEngines, cmd.engineId)) {
          delete this.config.remoteEngines[cmd.engineId];
        }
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
        if (typeof cmd.label !== "string") {
          throw new Error("Invalid profile label");
        }
        this.config.profileLabel = cmd.label.trim().slice(0, 64) || "Secondary Profile";
        await this.saveConfig();
        for (const transport of this.remoteTransports.values()) {
          transport.reconnectForLabelUpdate();
        }
        this.broadcastState();
        return this.getSnapshot();
      }
      case "engine.adminRpc": {
        if (
          !cmd.req ||
          typeof cmd.req !== "object" ||
          Array.isArray(cmd.req) ||
          typeof cmd.req.method !== "string"
        ) {
          throw new Error("Invalid admin RPC request");
        }
        if (cmd.req.method === "engine.down") {
          this.setLocalEngineBooting(false);
        }
        if (cmd.req.method === "engine.login" && !cmd.req.params?.authKey) {
          const localStatus = this.localTransport.getStatus();
          const curUrl = localStatus?.browseToUrl;
          if (curUrl) {
            if (!isAllowedBrowseUrl(curUrl, localStatus?.controlUrl)) {
              this.pendingOpenLoginUrl = false;
              throw new Error("Refusing to open login URL with disallowed scheme");
            }
            const trimmedUrl = curUrl.trim();
            this.lastOpenedBrowseUrl = trimmedUrl;
            this.pendingOpenLoginUrl = false;
            void Promise.resolve(chrome.tabs.create({ url: trimmedUrl })).catch(() => {});
            return { ok: true, browseToUrl: trimmedUrl };
          }
          this.pendingOpenLoginUrl = true;
        }
        let res: unknown;
        try {
          res = await this.localTransport.sendRpc(cmd.req);
        } catch (err) {
          if (cmd.req.method === "engine.login") {
            this.pendingOpenLoginUrl = false;
          }
          throw err;
        }
        if (cmd.req.method === "engine.setLabel") {
          this.config.localEngineLabel = cmd.req.params.label;
          await this.saveConfig();
        }
        return res;
      }
      case "failClosed.recover": {
        if (!VALID_RECOVER_ACTIONS.has(cmd.action)) {
          throw new Error(`Invalid recovery action: ${String(cmd.action)}`);
        }
        if (cmd.action === "start") {
          this.clearLocalRecoveryState();
          await this.localTransport.sendRpc({ method: "engine.up" });
          this.broadcastState();
          return this.getSnapshot();
        }
        if (cmd.action === "relaunch") {
          const res = await this.relaunchLocalIwa("Failed to relaunch IWA");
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
      default:
        throw new Error(`Unknown popup command: ${String((cmd as { type?: unknown }).type)}`);
    }
  }

  private async relaunchLocalIwa(
    fallbackError: string
  ): Promise<{ ok: boolean; error?: string }> {
    this.clearLocalRecoveryState();
    this.autoRestartPolicy.reset();
    this.persistAutoRestartAttempts();
    this.pendingMinimizeOnAutoRestart = false;
    const res = this.localTransport.isConnected()
      ? await this.localTransport.launchOrFocusIwa()
      : await this.localTransport.relaunchCrashedIwa();
    if (!res.ok) {
      this.lastError = res.error ?? fallbackError;
    }
    return res;
  }

  private isLocalEnginePaused(): boolean {
    return (
      this.localTransport.isConnected() &&
      this.localTransport.getStatus()?.backendState === "Stopped"
    );
  }

  private async handleNotificationButton(btnIdx: number): Promise<void> {
    await this.readyPromise;
    const action = this.failClosedNotifier.resolveNotificationAction(
      btnIdx,
      this.hasLocalEngineEntry()
    );
    if (action === "start" || (action === "relaunch" && this.isLocalEnginePaused())) {
      this.clearLocalRecoveryState();
      try {
        await this.localTransport.sendRpc({ method: "engine.up" });
      } catch (err) {
        this.lastError = (err as Error).message || "Failed to start engine";
      }
      this.broadcastState();
    } else if (action === "relaunch") {
      const res = await this.relaunchLocalIwa("Failed to relaunch IWA");
      if (!res.ok) {
        this.broadcastState();
      }
    } else {
      try {
        await this.setProxyMode(action);
      } catch (err) {
        this.lastError = (err as Error).message || "Failed to switch proxy mode";
        this.broadcastState();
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
        if (!hasOwn(this.config.remoteEngines, engineId) || this.config.remoteEngines[engineId] !== rec) {
          return;
        }
        rec.clientId = clientId;
        rec.secret = clientSecret;
        delete rec.pendingInviteSeq;
        delete rec.pendingInviteExpiresAt;
        await this.saveConfig();
        this.broadcastState();
      },
      onStatusUpdate: (engineId, status) => {
        void this.handleRemoteStatusUpdate(engineId, status);
      },
      onAuthError: (engineId, error) => {
        if (hasOwn(this.config.remoteEngines, engineId)) {
          const stored = this.config.remoteEngines[engineId]!;
          if (
            stored.secret !== "" ||
            stored.authError !== error ||
            stored.pendingInviteSeq !== undefined ||
            stored.pendingInviteExpiresAt !== undefined
          ) {
            stored.secret = "";
            stored.authError = error;
            delete stored.pendingInviteSeq;
            delete stored.pendingInviteExpiresAt;
            void this.saveConfig();
          }
        }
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
    if (this.shouldAutoStartLocalEngine()) {
      this.clearStartupRecoveryTimer();
      await this.scheduleLocalAutoRestartWhenWindowReady("Engine offline on browser startup");
    }
  }

  async handleHealthAlarm(): Promise<void> {
    await this.readyPromise;
    if (this.localTransport.isConnected()) {
      await this.localTransport.checkLivenessIfStale(15_000);
    } else if (this.shouldAutoStartLocalEngine()) {
      await this.scheduleLocalAutoRestartWhenWindowReady("Engine offline on health check");
    }
    for (const remote of this.remoteTransports.values()) {
      remote.ensureConnected();
    }
    this.syncFailClosedNotification();
    await this.syncHealthAlarm();
  }

  async handleStorageChanged(
    changes: Record<string, { newValue?: unknown }>,
    areaName: string
  ): Promise<void> {
    if (areaName !== "sync" || !hasOwn(changes, SSH_RELAY_SYNC_STORAGE_KEY)) {
      return;
    }
    await this.readyPromise;
    const nextPort = parseSyncedSshRelayDefaultPort(changes[SSH_RELAY_SYNC_STORAGE_KEY]?.newValue);
    if (nextPort === null || nextPort === this.syncedSshRelayDefaultPort) {
      return;
    }
    this.syncedSshRelayDefaultPort = nextPort;
    const localStatus = this.localTransport.getStatus();
    if (localStatus && this.localTransport.isConnected()) {
      this.reconcileSshRelaySyncedDefault(localStatus);
    }
  }

  private persistSyncedSshRelayDefaultPort(port: number): void {
    try {
      const syncArea = chrome.storage?.sync;
      if (!syncArea || typeof syncArea.set !== "function") {
        return;
      }
      void Promise.resolve(
        syncArea.set({
          [SSH_RELAY_SYNC_STORAGE_KEY]: {
            defaultPort: port,
            updatedAt: Date.now(),
          },
        })
      ).catch(() => {});
    } catch {
      // Ignore sync storage errors in restricted environments
    }
  }

  private reconcileSshRelaySyncedDefault(status: EngineStatus): void {
    const derivedPort = deriveTailnetSshRelayPort({
      controlUrl: status.controlUrl,
      magicDnsSuffix: status.magicDnsSuffix,
      tailnetName: status.tailnetName,
    });
    if (derivedPort !== null) {
      this.lastPushedSyncedSshRelayPort = null;
      if (this.syncedSshRelayDefaultPort !== derivedPort) {
        this.syncedSshRelayDefaultPort = derivedPort;
        this.persistSyncedSshRelayDefaultPort(derivedPort);
      }
      return;
    }

    if (
      this.syncedSshRelayDefaultPort === null ||
      !this.localTransport.isConnected() ||
      !hasAdminCapability(status, "sshRelay.syncedDefaultPort")
    ) {
      return;
    }
    const curDefault = status.sshRelayConfig?.defaultPort ?? status.sshRelayConfig?.port ?? null;
    if (
      curDefault === this.syncedSshRelayDefaultPort ||
      this.lastPushedSyncedSshRelayPort === this.syncedSshRelayDefaultPort
    ) {
      return;
    }
    const portToPush = this.syncedSshRelayDefaultPort;
    this.lastPushedSyncedSshRelayPort = portToPush;
    void this.localTransport
      .sendRpc({
        method: "sshRelay.setConfig",
        params: { syncedDefaultPort: portToPush },
      })
      .catch(() => {
        if (this.lastPushedSyncedSshRelayPort === portToPush) {
          this.lastPushedSyncedSshRelayPort = null;
        }
      });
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

  private clearStartupRecoveryTimer(): void {
    if (this.startupRecoveryTimer !== null) {
      clearTimeout(this.startupRecoveryTimer);
      this.startupRecoveryTimer = null;
    }
  }

  private clearDeferredStartupWindow(): void {
    if (this.pendingStartupDeferredReason !== null) {
      this.pendingStartupDeferredReason = null;
      persistSessionKey(STARTUP_DEFERRED_STORAGE_KEY, null);
    }
  }

  private clearLocalRecoveryState(): void {
    this.startupRecoveryPending = false;
    this.clearStartupRecoveryTimer();
    this.cancelAutoRestart();
    this.clearDeferredStartupWindow();
  }

  private shouldAutoStartLocalEngine(): boolean {
    return (
      this.config.localEngineDesiredRunning &&
      this.hasLocalEngineEntry() &&
      this.localIncompatibility === null &&
      !this.localTransport.isConnected()
    );
  }

  private isEngineReady(eng: EngineStatus | null): boolean {
    return Boolean(eng && eng.backendState === "Running" && isValidPort(eng.socksPort));
  }

  private isLocalEngineSelected(): boolean {
    const activeId = this.config.activeEngineId;
    return !activeId || activeId === "__local__" || activeId === this.config.localEngineId;
  }

  private canScheduleLocalAutoRestart(): boolean {
    return (
      this.shouldAutoStartLocalEngine() &&
      !this.isLocalRestartInFlight() &&
      this.autoRestartTimer === null
    );
  }

  private async handleWindowCreated(): Promise<void> {
    await this.readyPromise;
    const reason = this.pendingStartupDeferredReason;
    if (reason === null) {
      return;
    }
    this.clearDeferredStartupWindow();
    if (this.shouldAutoStartLocalEngine()) {
      this.scheduleLocalAutoRestart(reason, { delayOverrideMs: 2500 });
    } else {
      this.syncFailClosedNotification();
    }
  }

  private async hasAnyOpenWindow(): Promise<boolean> {
    if (typeof chrome.windows?.getAll !== "function") {
      return true;
    }
    try {
      const wins = await chrome.windows.getAll();
      return wins.length > 0;
    } catch {
      return true;
    }
  }

  private isLocalRestartInFlight(): boolean {
    return (
      this.localTransport.getLaunchState() === "launching" ||
      this.localAutoRestartState?.status === "relaunching"
    );
  }

  private async scheduleLocalAutoRestartWhenWindowReady(reason: string): Promise<void> {
    this.startupRecoveryPending = false;
    if (!this.canScheduleLocalAutoRestart() || this.pendingStartupDeferredReason !== null) {
      this.syncFailClosedNotification();
      return;
    }
    if (typeof chrome.windows?.getAll !== "function") {
      this.scheduleLocalAutoRestart(reason);
      return;
    }
    const hasWindow = await this.hasAnyOpenWindow();
    if (hasWindow) {
      this.scheduleLocalAutoRestart(reason);
      return;
    }
    if (!this.canScheduleLocalAutoRestart() || this.pendingStartupDeferredReason !== null) {
      this.syncFailClosedNotification();
      return;
    }
    if (typeof chrome.windows?.onCreated?.addListener === "function") {
      this.pendingStartupDeferredReason = reason;
      persistSessionKey(STARTUP_DEFERRED_STORAGE_KEY, reason);
      this.syncFailClosedNotification();
    }
  }

  private cancelAutoRestart(): void {
    if (this.autoRestartTimer !== null) {
      clearTimeout(this.autoRestartTimer);
      this.autoRestartTimer = null;
    }
    this.localAutoRestartState = null;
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
      .sendRpc(
        {
          method: "engine.refreshNetwork",
          params: { reason: "extension-wake", forceReset: true },
        },
        15_000
      )
      .catch(() => {
        // Ignore transient wake RPC errors
      });
  }

  private async handleLocalIncompatible(incompatibility: ProtocolIncompatibility): Promise<void> {
    await this.readyPromise;
    this.clearLocalRecoveryState();
    this.setLocalEngineBooting(false);
    this.clearStabilityTimer();
    this.pendingTailnetAutoSwitch = false;
    this.pendingMinimizeOnAutoRestart = false;
    this.lastPushedSyncedSshRelayPort = null;
    this.localIncompatibility = incompatibility;

    const localId = this.config.localEngineId ?? "__local__";
    const mode = this.config.proxyMode;
    if (mode === "default" || mode === "direct") {
      await this.applyEffectiveProxy(true);
      this.broadcastState();
      return;
    }
    await this.handleEngineLoss(localId, incompatibility.reason);
    await this.applyEffectiveProxy(true);
    this.broadcastState();
  }

  private async handleLocalDisconnected(reason: string, intentional: boolean): Promise<void> {
    await this.readyPromise;
    this.lastPushedSyncedSshRelayPort = null;
    this.setLocalEngineBooting(false);
    this.clearStabilityTimer();
    const localId = this.config.localEngineId ?? "__local__";
    if (intentional) {
      this.localIncompatibility = null;
      this.clearLocalRecoveryState();
      this.pendingMinimizeOnAutoRestart = false;
      this.pendingTailnetAutoSwitch = false;
      this.config.localEngineDesiredRunning = false;
      await this.saveConfig();
      void this.syncHealthAlarm();
      await this.handleEngineLoss(localId, reason);
      return;
    }
    this.scheduleLocalAutoRestart(reason);
    await this.handleEngineLoss(localId, reason);
  }

  private scheduleLocalAutoRestart(reason: string, opts?: { delayOverrideMs?: number }): void {
    if (!this.canScheduleLocalAutoRestart()) {
      return;
    }
    this.startupRecoveryPending = false;
    this.clearStartupRecoveryTimer();
    const decision = this.autoRestartPolicy.canAttempt();
    const maxAttempts = this.autoRestartPolicy.maxAttempts;
    if (!decision.allowed) {
      this.localAutoRestartState = {
        status: "exhausted",
        attempt: maxAttempts,
        maxAttempts,
        retryAt: null,
      };
      this.lastError =
        "Local IWA stopped unexpectedly multiple times; click Launch IWA to retry.";
      this.broadcastState();
      return;
    }
    const delayMs = opts?.delayOverrideMs ?? decision.delayMs;
    this.localAutoRestartState = {
      status: "scheduled",
      attempt: decision.attemptNumber,
      maxAttempts,
      retryAt: Date.now() + delayMs,
    };
    this.broadcastState();
    this.autoRestartTimer = setTimeout(() => {
      this.autoRestartTimer = null;
      if (!this.config.localEngineDesiredRunning || this.localTransport.isConnected()) {
        this.localAutoRestartState = null;
        this.broadcastState();
        return;
      }
      this.autoRestartPolicy.recordAttempt();
      this.persistAutoRestartAttempts();
      this.localAutoRestartState = {
        status: "relaunching",
        attempt: decision.attemptNumber,
        maxAttempts,
        retryAt: null,
      };
      this.pendingMinimizeOnAutoRestart = true;
      this.broadcastState();
      void this.localTransport
        .relaunchCrashedIwa({ background: this.lastKnownLocalNetPerm !== "prompt" })
        .then((res) => {
          if (!res.ok) {
            this.localAutoRestartState = null;
            this.lastError = res.error ?? `Auto-restart failed (${reason})`;
          }
          this.broadcastState();
        });
    }, delayMs);
  }

  private async handleLocalLaunchNotInstalled(): Promise<void> {
    await this.readyPromise;
    this.clearLocalRecoveryState();
    this.setLocalEngineBooting(false);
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
    this.localIncompatibility = null;
    this.clearLocalRecoveryState();
    if (status.backendState === "Stopped") {
      this.setLocalEngineBooting(true, true);
    } else if (status.backendState === "Starting") {
      this.setLocalEngineBooting(true, false);
    } else {
      this.setLocalEngineBooting(false);
    }
    this.clearStabilityTimer();
    if (status.udpDiag?.localNetworkPermission) {
      this.lastKnownLocalNetPerm = status.udpDiag.localNetworkPermission;
    }
    this.config.localEngineId = status.instanceId;
    this.config.localEngineLabel = status.label;
    this.config.localEngineDesiredRunning = true;
    if (!this.config.activeEngineId || this.config.activeEngineId === "__local__") {
      this.config.activeEngineId = status.instanceId;
    }
    if (this.pendingTailnetAutoSwitch) {
      if (this.isEngineReady(status)) {
        this.pendingTailnetAutoSwitch = false;
        this.config.proxyMode = "tailnet";
      } else if (status.backendState === "Error") {
        this.pendingTailnetAutoSwitch = false;
      }
    }
    if (this.pendingMinimizeOnAutoRestart) {
      this.pendingMinimizeOnAutoRestart = false;
      const awaitingLocalNetPerm =
        status.prefs.directUdp !== false &&
        status.udpDiag?.localNetworkPermission === "prompt";
      if (awaitingLocalNetPerm) {
        if (this.localTransport.wasLastWindowMinimized()) {
          void this.localTransport.launchOrFocusIwa();
        }
      } else {
        void this.localTransport.minimizeIwa();
      }
    }
    this.healthyStabilityTimer = setTimeout(() => {
      this.healthyStabilityTimer = null;
      if (this.localTransport.isConnected()) {
        this.autoRestartPolicy.reset();
        this.persistAutoRestartAttempts();
      }
    }, this.autoRestartPolicy.stableResetMs);
    await this.saveConfig();
    void this.syncHealthAlarm();

    this.lastSyncedModeKey = null;
    await this.reconcileActiveProxy();
    this.lastPushedSyncedSshRelayPort = null;
    this.reconcileSshRelaySyncedDefault(status);
    this.syncModeToLocalIwa();
    this.broadcastState();
  }

  private async handleLocalStatusUpdate(status: EngineStatus): Promise<void> {
    await this.readyPromise;
    if (status.backendState === "Starting") {
      this.setLocalEngineBooting(true, false);
    } else if (status.backendState === "Stopped") {
      if (this.localEngineBooting && this.localEngineBootingTimer === null) {
        this.setLocalEngineBooting(true, true);
      }
    } else {
      this.setLocalEngineBooting(false);
    }
    if (status.udpDiag?.localNetworkPermission) {
      this.lastKnownLocalNetPerm = status.udpDiag.localNetworkPermission;
    }
    let configDirty = false;
    if (status.label !== this.config.localEngineLabel) {
      this.config.localEngineLabel = status.label;
      configDirty = true;
    }
    if (this.pendingTailnetAutoSwitch) {
      if (this.isEngineReady(status)) {
        this.pendingTailnetAutoSwitch = false;
        this.config.proxyMode = "tailnet";
        configDirty = true;
      } else if (status.backendState === "Error") {
        this.pendingTailnetAutoSwitch = false;
      }
    }
    if (configDirty) {
      await this.saveConfig();
    }

    if (
      status.browseToUrl &&
      status.backendState === "NeedsLogin" &&
      this.pendingOpenLoginUrl &&
      status.browseToUrl.trim() !== this.lastOpenedBrowseUrl
    ) {
      this.pendingOpenLoginUrl = false;
      if (isAllowedBrowseUrl(status.browseToUrl, status.controlUrl)) {
        const trimmedUrl = status.browseToUrl.trim();
        this.lastOpenedBrowseUrl = trimmedUrl;
        void Promise.resolve(chrome.tabs.create({ url: trimmedUrl })).catch(() => {});
      } else {
        this.lastError = "Refusing to open login URL with disallowed scheme";
      }
    }
    if (status.backendState === "Running") {
      this.pendingOpenLoginUrl = false;
      this.lastOpenedBrowseUrl = null;
    }

    await this.reconcileActiveProxy();
    this.reconcileSshRelaySyncedDefault(status);
    this.broadcastState();
  }

  private async handleRemoteStatusUpdate(_engineId: string, _status: EngineStatus): Promise<void> {
    await this.readyPromise;
    await this.reconcileActiveProxy();
    this.broadcastState();
  }

  private async handleEngineLoss(engineId: string, reason: string): Promise<void> {
    await this.readyPromise;
    const mode = this.config.proxyMode;
    if (mode === "default" || mode === "direct") {
      await this.applyEffectiveProxy();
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

  private async commitProxyMode(mode: ProxyMode): Promise<void> {
    this.pendingTailnetAutoSwitch = false;
    this.config.proxyMode = mode;
    await this.saveConfig();
    await this.clearFailClosedAlert();
    await this.applyEffectiveProxy(true);
    this.broadcastState();
  }

  private async setProxyMode(mode: ProxyMode): Promise<void> {
    if (mode === "default") {
      await this.commitProxyMode(mode);
      return;
    }

    await this.refreshPreflight(true);
    if (!this.preflight.canControlProxy) {
      this.lastError = this.preflight.proxyMessage;
      await this.proxyApplier.syncBlockedIndicator(this.preflight);
      this.broadcastState();
      return;
    }

    if (mode === "direct") {
      await this.commitProxyMode(mode);
      return;
    }

    // If user chooses tunnel mode while local IWA isn't running yet, auto-launch it if local engine is selected
    const targetingLocal = this.isLocalEngineSelected();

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

    if (mode === "tailnet") {
      if (!this.isEngineReady(this.getActiveEngineStatus())) {
        this.lastError = "Active engine must be running before enabling Tailnet mode.";
        this.broadcastState();
        return;
      }
    }

    if (mode === "exit_node") {
      const eng = this.getActiveEngineStatus();
      if (!eng || !this.isEngineReady(eng)) {
        this.lastError = "Active engine must be running before enabling Exit Node mode.";
        this.broadcastState();
        return;
      }
      if (!eng.activeExitNode) {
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

    await this.commitProxyMode(mode);
  }

  private describeUnavailableActiveEngine(eng: EngineStatus | null): string {
    if (eng?.backendState === "Starting") {
      return "Active engine restarting";
    }
    if (
      eng?.backendState === "Stopped" &&
      this.localTransport.isConnected() &&
      eng.instanceId === this.config.localEngineId
    ) {
      return "Active engine paused";
    }
    return "Active engine stopped";
  }

  private async reconcileActiveProxy(): Promise<void> {
    if (this.failClosed.isActive() && this.hasReadyRouteForCurrentMode()) {
      await this.clearFailClosedAlert();
    }
    const mode = this.config.proxyMode;
    if (mode === "default" || mode === "direct") {
      await this.applyEffectiveProxy();
      return;
    }
    if (this.failClosed.isActive()) {
      return;
    }

    if (mode === "exit_node" || mode === "tailnet") {
      const eng = this.getActiveEngineStatus();
      if (!eng || !this.isEngineReady(eng)) {
        await this.triggerFailSafe(this.describeUnavailableActiveEngine(eng));
        return;
      }
      if (mode === "exit_node" && !eng.activeExitNode) {
        await this.triggerFailSafe("Active Exit Node was cleared on host engine");
        return;
      }
    } else if (mode === "combined") {
      if (this.getAllRunningEngines().length === 0) {
        const reason = this.getAllStatuses().some((s) => s.backendState === "Starting")
          ? "Active engines restarting"
          : this.isLocalEnginePaused()
            ? "Active engine paused"
            : "No running engines available for Combined mode";
        await this.triggerFailSafe(reason);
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
    if (!eng || !this.isEngineReady(eng)) return false;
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
      this.failClosed.notifyFailOpen(reason);
      return;
    }

    await this.failClosed.activate(reason, targetMode, () => this.applyEffectiveProxy(true));
    this.syncFailClosedNotification();
  }

  private async clearFailClosedAlert(): Promise<void> {
    await this.failClosed.clear();
    this.syncFailClosedNotification();
  }

  private applyEffectiveProxy(force = false): Promise<void> {
    if (this.proxyApplyInFlight) {
      this.proxyApplyQueued = true;
      this.proxyApplyQueuedForce = this.proxyApplyQueuedForce || force;
      return this.proxyApplyInFlight;
    }

    this.proxyApplyInFlight = (async () => {
      let nextForce = force;
      try {
        while (true) {
          this.proxyApplyQueued = false;
          this.proxyApplyQueuedForce = false;
          await this.applyEffectiveProxyOnce(nextForce);
          if (!this.proxyApplyQueued) {
            break;
          }
          nextForce = this.proxyApplyQueuedForce;
        }
      } finally {
        this.proxyApplyInFlight = null;
      }
    })();

    return this.proxyApplyInFlight;
  }

  private getVersionSkew(): VersionSkewInfo | null {
    if (this.localIncompatibility !== null || !this.localTransport.isConnected()) {
      return null;
    }
    const iwaVersion = this.localTransport.getStatus()?.appVersion?.trim();
    const extVersion =
      typeof __TSPROXY_CONFIG__ !== "undefined" ? __TSPROXY_CONFIG__.appVersion?.trim() : "";
    if (!iwaVersion || !extVersion || iwaVersion === extVersion) {
      return null;
    }
    return { extensionVersion: extVersion, iwaVersion };
  }

  private async applyEffectiveProxyOnce(force: boolean): Promise<void> {
    const res = await this.proxyApplier.apply({
      mode: this.config.proxyMode,
      failClosedAlert: this.failClosed.getAlert(),
      preflight: this.preflight,
      activeEngine: this.getActiveEngineStatus(),
      allEngines: this.getAllStatuses(),
      runningEngines: this.getAllRunningEngines(),
      localIncompatibility: this.localIncompatibility,
      versionSkew: this.getVersionSkew(),
      force,
    });
    if (res.error !== null) {
      this.lastError = res.error;
      await this.refreshPreflight(true);
      await this.proxyApplier.syncBlockedIndicator(this.preflight);
      return;
    }

    if (res.attemptedProxySet || force) {
      await this.refreshPreflight(true);
      if (
        res.attemptedProxySet &&
        this.preflight.proxyLevelOfControl !== "controlled_by_this_extension"
      ) {
        this.lastError = this.preflight.proxyMessage;
      }
      await this.proxyApplier.syncBlockedIndicator(this.preflight);
    }
    this.syncModeToLocalIwa();
  }

  private syncModeToLocalIwa(force = false): void {
    if (!this.localTransport.isConnected()) return;
    const mode = this.config.proxyMode;
    const failClosed = this.failClosed.isActive();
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

  private async refreshPreflight(force = false): Promise<EnvironmentPreflight> {
    if (!force) {
      if (this.preflightInFlight) {
        return this.preflightInFlight;
      }
      if (
        this.preflight.checkedAt > 0 &&
        Date.now() - this.preflight.checkedAt < PREFLIGHT_COALESCE_MS
      ) {
        return this.preflight;
      }
    }
    const probe = probeEnvironmentPreflight()
      .then((res) => {
        if (this.preflightInFlight === probe) {
          this.preflight = res;
        }
        return res;
      })
      .finally(() => {
        if (this.preflightInFlight === probe) {
          this.preflightInFlight = null;
        }
      });
    this.preflightInFlight = probe;
    return probe;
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
    return this.getAllStatuses().filter((s) => this.isEngineReady(s));
  }

  private getActiveEngineStatus(): EngineStatus | null {
    const activeId = this.config.activeEngineId;
    const localSt = this.localTransport.getStatus();
    if (!activeId || activeId === "__local__") return localSt;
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
      localIwaKnownInstalled: this.hasLocalEngineEntry(),
      localIwaLaunchState: this.localTransport.getLaunchState(),
      preflight: this.preflight,
      theme: this.config.theme,
      combinedConflicts: this.proxyApplier.getCombinedConflicts(),
      failClosedAlert: this.failClosed.getAlert(),
      localAutoRestart: this.localAutoRestartState,
      localProtocolIncompatibility: this.localIncompatibility,
      versionSkew: this.getVersionSkew(),
      engines: this.buildEngineViews(),
      lastError: this.lastError,
    };
  }

  private syncFailClosedNotification(): void {
    const mode = this.config.proxyMode;
    const anyEngineStarting =
      this.localEngineBooting ||
      (mode === "combined"
        ? this.getAllStatuses().some((s) => s.backendState === "Starting")
        : this.getActiveEngineStatus()?.backendState === "Starting");
    const activeRemote = this.config.activeEngineId
      ? this.remoteTransports.get(this.config.activeEngineId)
      : undefined;
    const remoteReconnecting =
      mode === "combined"
        ? this.remoteTransports.size > 0 &&
          Array.from(this.remoteTransports.values()).some(
            (r) => !r.isConnected() && !r.getAuthError()
          )
        : Boolean(activeRemote && !activeRemote.isConnected() && !activeRemote.getAuthError());
    const localEnginePaused =
      !this.localEngineBooting &&
      this.isLocalEnginePaused() &&
      (mode === "combined" || this.isLocalEngineSelected());

    this.failClosedNotifier.sync(
      deriveFailClosedNotification({
        alert: this.failClosed.getAlert(),
        hasLocalEngine: this.hasLocalEngineEntry(),
        localEnginePaused,
        anyEngineStarting,
        startupDeferred: this.pendingStartupDeferredReason !== null,
        startupRecoveryPending: this.startupRecoveryPending,
        autoRestart: this.localAutoRestartState,
        remoteReconnecting,
      })
    );
  }

  private broadcastState(): void {
    this.syncFailClosedNotification();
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
