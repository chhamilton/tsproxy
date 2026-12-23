import {
  ActiveInviteStatus,
  AdminPortInbound,
  AdminPortOutbound,
  AdminRpcRequest,
  EngineStatus,
  LocalNetworkPermissionState,
  formatCountdown,
} from "@tsproxy/shared";
import {
  queryLocalNetworkPermissionState,
  requestLocalNetworkPermissionProbe,
} from "../net/local-network-permission.js";
import { SingletonLockHandle, acquireEngineSingletonLock } from "./singleton-lock.js";

let trustedPolicy: TrustedTypePolicyLike | null = null;
const ALLOWED_WORKER_PATHS = new Set(["/workers/clock-worker.js", "/workers/engine-worker.js"]);

function assertAllowedWorkerUrl(input: string | URL): string {
  const parsed = new URL(input.toString(), self.location.origin);
  if (
    parsed.origin !== self.location.origin ||
    !ALLOWED_WORKER_PATHS.has(parsed.pathname) ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error(`Blocked untrusted worker script: ${String(input)}`);
  }
  return parsed.toString();
}

function createTrustedWorker(scriptUrl: URL): Worker {
  const urlStr = assertAllowedWorkerUrl(scriptUrl);
  const tt = (globalThis as unknown as { trustedTypes?: TrustedTypesFactoryLike }).trustedTypes;
  const WorkerCtor = globalThis.Worker as unknown as WorkerConstructor;
  if (tt) {
    if (!trustedPolicy) {
      trustedPolicy = tt.createPolicy("tsproxy-worker", {
        createScriptURL: (input: string) => assertAllowedWorkerUrl(input),
      });
    }
    return new WorkerCtor(trustedPolicy.createScriptURL(urlStr), { type: "module" });
  }
  return new WorkerCtor(urlStr, { type: "module" });
}

interface StubElements {
  card: HTMLElement;
  permCallout: HTMLElement;
  permTitle: HTMLElement;
  permBody: HTMLElement;
  permActionBtn: HTMLButtonElement;
  mainDot: HTMLElement;
  mainLabel: HTMLElement;
  sshDot: HTMLElement;
  sshLabel: HTMLElement;
  secondaryCount: HTMLElement;
  secondaryList: HTMLElement;
  keyPreview: HTMLElement;
  shareMeta: HTMLElement;
  copyBtn: HTMLButtonElement;
  newKeyBtn: HTMLButtonElement;
  copyFeedback: HTMLElement;
  engineDot: HTMLElement;
  engineState: HTMLElement;
}

function buildPassiveDom(): StubElements {
  const root = document.getElementById("app");
  if (!root) throw new Error("Missing #app container");

  const card = document.createElement("main");
  card.className = "card";

  const header = document.createElement("div");
  header.className = "header";
  const title = document.createElement("h1");
  title.textContent = "TsProxy Engine";
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.textContent = `v${__TSPROXY_CONFIG__.appVersion}`;
  header.append(title, badge);

  const note = document.createElement("p");
  note.className = "note";
  note.textContent =
    "All configuration lives in the TsProxy Chrome extension. Minimize this window — closing it stops the tunnel.";

  const permCallout = document.createElement("section");
  permCallout.className = "perm-callout";
  permCallout.hidden = true;
  const permTitle = document.createElement("div");
  permTitle.className = "perm-callout-title";
  const permBody = document.createElement("div");
  permBody.className = "perm-callout-body";
  const permActions = document.createElement("div");
  permActions.className = "perm-callout-actions";
  const permActionBtn = document.createElement("button");
  permActionBtn.type = "button";
  permActionBtn.className = "btn";
  permActionBtn.textContent = "Grant Local Network Access";
  permActions.append(permActionBtn);
  permCallout.append(permTitle, permBody, permActions);

  const sectionPresence = document.createElement("section");
  sectionPresence.className = "section";

  const rowMain = document.createElement("div");
  rowMain.className = "row";
  const mainTitle = document.createElement("span");
  mainTitle.className = "row-label";
  mainTitle.textContent = "Main Profile Extension";
  const mainRight = document.createElement("span");
  mainRight.className = "row-val";
  const mainDot = document.createElement("span");
  mainDot.className = "dot dot-warn";
  const mainLabel = document.createElement("span");
  mainLabel.textContent = "Connecting…";
  mainRight.append(mainDot, mainLabel);
  rowMain.append(mainTitle, mainRight);

  const rowEngine = document.createElement("div");
  rowEngine.className = "row";
  const engTitle = document.createElement("span");
  engTitle.className = "row-label";
  engTitle.textContent = "Engine Status";
  const engineRight = document.createElement("span");
  engineRight.className = "row-val mono";
  const engineDot = document.createElement("span");
  engineDot.className = "dot dot-warn";
  const engineState = document.createElement("span");
  engineState.textContent = "Starting…";
  engineRight.append(engineDot, engineState);
  rowEngine.append(engTitle, engineRight);

  const rowSsh = document.createElement("div");
  rowSsh.className = "row";
  rowSsh.dataset.row = "ssh-relay";
  const sshTitle = document.createElement("span");
  sshTitle.className = "row-label";
  sshTitle.textContent = "SSH Relay";
  const sshRight = document.createElement("span");
  sshRight.className = "row-val mono";
  const sshDot = document.createElement("span");
  sshDot.className = "dot dot-off";
  const sshLabel = document.createElement("span");
  sshLabel.textContent = "Disabled";
  sshRight.append(sshDot, sshLabel);
  rowSsh.append(sshTitle, sshRight);

  const rowSecondary = document.createElement("div");
  rowSecondary.className = "row";
  const secTitle = document.createElement("span");
  secTitle.className = "row-label";
  secTitle.textContent = "Secondary Profiles";
  const secondaryCount = document.createElement("span");
  secondaryCount.className = "row-val";
  secondaryCount.textContent = "0 connected";
  rowSecondary.append(secTitle, secondaryCount);

  const secondaryList = document.createElement("div");
  secondaryList.className = "chip-list";

  sectionPresence.append(rowMain, rowEngine, rowSsh, rowSecondary, secondaryList);

  const sectionShare = document.createElement("section");
  sectionShare.className = "section";
  const shareLabel = document.createElement("div");
  shareLabel.className = "share-label";
  shareLabel.textContent = "Share Key with Another Profile";

  const shareRow = document.createElement("div");
  shareRow.className = "share-row";
  const keyPreview = document.createElement("code");
  keyPreview.className = "key-preview";
  keyPreview.textContent = "Initializing…";
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "btn";
  copyBtn.disabled = true;
  copyBtn.textContent = "Generate & Copy Key";
  const newKeyBtn = document.createElement("button");
  newKeyBtn.type = "button";
  newKeyBtn.className = "btn btn-secondary";
  newKeyBtn.textContent = "New Key";
  newKeyBtn.hidden = true;
  shareRow.append(keyPreview, copyBtn, newKeyBtn);

  const shareMeta = document.createElement("div");
  shareMeta.className = "share-meta";
  shareMeta.textContent = "Single-use · expires in 5 min once generated";

  const copyFeedback = document.createElement("div");
  copyFeedback.className = "feedback";

  sectionShare.append(shareLabel, shareRow, shareMeta, copyFeedback);
  card.append(header, note, permCallout, sectionPresence, sectionShare);
  root.appendChild(card);

  return {
    card,
    permCallout,
    permTitle,
    permBody,
    permActionBtn,
    mainDot,
    mainLabel,
    sshDot,
    sshLabel,
    secondaryCount,
    secondaryList,
    keyPreview,
    shareMeta,
    copyBtn,
    newKeyBtn,
    copyFeedback,
    engineDot,
    engineState,
  };
}

const ui = buildPassiveDom();

function fitWindowToCard(card: HTMLElement): void {
  const rect = card.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  const whitespace = 48; // 24px body padding on each side
  const frameW = Math.min(40, Math.max(0, window.outerWidth - window.innerWidth));
  const frameH = Math.min(80, Math.max(32, window.outerHeight - window.innerHeight));
  const maxW = Math.max(500, (window.screen?.availWidth ?? 1280) - 40);
  const maxH = Math.max(360, (window.screen?.availHeight ?? 800) - 40);

  const targetW = Math.min(maxW, Math.max(500, Math.ceil(rect.width + whitespace + frameW)));
  const targetH = Math.min(maxH, Math.max(360, Math.ceil(rect.height + whitespace + frameH)));

  if (Math.abs(window.outerWidth - targetW) > 2 || Math.abs(window.outerHeight - targetH) > 2) {
    try {
      window.resizeTo(targetW, targetH);
    } catch {
      // Ignore environments that disallow resizeTo
    }
  }

  const w = window as Window & { setResizable?: (resizable: boolean) => void | Promise<void> };
  if (typeof w.setResizable === "function") {
    try {
      void Promise.resolve(w.setResizable(false)).catch(() => {});
    } catch {
      // Best-effort only; unsupported on Chrome versions without AWC/window-management grant.
    }
  }
}

let resizeTimer: number | null = null;
const scheduleFitWindow = () => {
  if (resizeTimer !== null) {
    clearTimeout(resizeTimer);
  }
  resizeTimer = window.setTimeout(() => {
    resizeTimer = null;
    fitWindowToCard(ui.card);
  }, 80);
};

requestAnimationFrame(() => fitWindowToCard(ui.card));
if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(scheduleFitWindow).observe(ui.card);
}

let latestStatus: EngineStatus | null = null;
let adminPort: chrome.runtime.Port | null = null;
let mainExtConnected = false;
let reconnectTimer: number | null = null;
let backoffMs = 300;
let inviteTickTimer: number | null = null;
let localRpcCounter = 0;
let permissionPromptInFlight: Promise<LocalNetworkPermissionState> | null = null;
let autoPromptedLocalNetwork = false;
const pendingWindowRpcs = new Map<
  string,
  { resolve: (result: unknown) => void; reject: (err: Error) => void }
>();

function getActiveInvite(): ActiveInviteStatus | null {
  const inv = latestStatus?.pendingInvite ?? null;
  if (!inv) return null;
  if (Date.now() > inv.expiresAt) return null;
  return inv;
}

function syncInviteTicker(active: ActiveInviteStatus | null): void {
  if (active && inviteTickTimer === null) {
    inviteTickTimer = window.setInterval(() => {
      renderInviteUi();
    }, 1000);
  } else if (!active && inviteTickTimer !== null) {
    clearInterval(inviteTickTimer);
    inviteTickTimer = null;
  }
}

function renderInviteUi(): void {
  if (!latestStatus) {
    ui.keyPreview.textContent = "Initializing…";
    ui.shareMeta.textContent = "Single-use · expires in 5 min once generated";
    ui.copyBtn.textContent = "Generate & Copy Key";
    ui.copyBtn.disabled = true;
    ui.newKeyBtn.hidden = true;
    syncInviteTicker(null);
    return;
  }

  const active = getActiveInvite();
  if (active) {
    ui.keyPreview.textContent = `${active.uri.slice(0, 26)}…${active.uri.slice(-10)}`;
    ui.shareMeta.textContent = `Single-use key #${active.seq} · expires in ${formatCountdown(active.expiresAt - Date.now())}`;
    ui.copyBtn.textContent = "Copy Key";
    ui.copyBtn.disabled = false;
    ui.newKeyBtn.hidden = false;
    ui.newKeyBtn.disabled = false;
  } else {
    ui.keyPreview.textContent = "No active key";
    ui.shareMeta.textContent = "Single-use · expires in 5 min once generated";
    ui.copyBtn.textContent = "Generate & Copy Key";
    ui.copyBtn.disabled = false;
    ui.newKeyBtn.hidden = true;
  }
  syncInviteTicker(active);
}

function renderUi(): void {
  ui.mainDot.className = mainExtConnected ? "dot dot-ok" : "dot dot-warn";
  ui.mainLabel.textContent = mainExtConnected ? "Connected" : "Waiting for extension";

  if (!latestStatus) return;

  const portPart = latestStatus.socksPort ? `SOCKS :${latestStatus.socksPort}` : "No SOCKS";
  const wsPart = latestStatus.wsDiag?.listening
    ? `WS :${latestStatus.wsDiag.port}`
    : latestStatus.wsDiag?.lastError
      ? "WS ERR"
      : "No WS";
  let stateLabel: string;
  if (latestStatus.backendState === "Running" && !latestStatus.networkOffline) {
    ui.engineDot.className = "dot dot-ok";
    stateLabel = "Running";
  } else if (latestStatus.backendState === "Running" && latestStatus.networkOffline) {
    ui.engineDot.className = "dot dot-warn";
    stateLabel = "Offline";
  } else if (
    latestStatus.backendState === "Starting" ||
    latestStatus.backendState === "NeedsLogin"
  ) {
    ui.engineDot.className = "dot dot-warn";
    stateLabel = latestStatus.backendState;
  } else {
    ui.engineDot.className = "dot dot-err";
    stateLabel = latestStatus.backendState;
  }
  ui.engineState.textContent = `${stateLabel} · ${portPart} · ${wsPart}`;
  ui.engineState.title = latestStatus.errorMessage ?? "";

  const sshDiag = latestStatus.sshRelayDiag;
  const sshEnabled = sshDiag?.enabled ?? latestStatus.sshRelayConfig?.enabled ?? false;
  if (sshDiag?.listening && sshDiag.port !== null) {
    ui.sshDot.className = "dot dot-ok";
    const sessionSuffix = sshDiag.activeSessions > 0 ? ` (${sshDiag.activeSessions} active)` : "";
    ui.sshLabel.textContent = `Listening :${sshDiag.port}${sessionSuffix}`;
    ui.sshLabel.title = sshDiag.lastRoute ?? "";
  } else if (!sshEnabled) {
    ui.sshDot.className = "dot dot-off";
    ui.sshLabel.textContent = "Disabled";
    ui.sshLabel.title = "";
  } else if (sshDiag?.lastError) {
    ui.sshDot.className = "dot dot-err";
    ui.sshLabel.textContent = "Bind error";
    ui.sshLabel.title = sshDiag.lastError;
  } else {
    ui.sshDot.className = "dot dot-warn";
    ui.sshLabel.textContent = "Starting…";
    ui.sshLabel.title = "";
  }

  const connectedClients = (latestStatus.sharedClients ?? []).filter((c) => c.connected);
  ui.secondaryCount.textContent = `${connectedClients.length} connected`;

  while (ui.secondaryList.firstChild) {
    ui.secondaryList.removeChild(ui.secondaryList.firstChild);
  }
  for (const client of connectedClients) {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = client.label;
    ui.secondaryList.appendChild(chip);
  }

  renderInviteUi();
  renderPermissionCallout();
  maybeAutoPromptLocalNetwork();
}

function renderPermissionCallout(): void {
  const udpDiag = latestStatus?.udpDiag;
  const directUdpEnabled = latestStatus?.prefs.directUdp !== false;
  if (!directUdpEnabled || !udpDiag) {
    ui.permCallout.hidden = true;
    return;
  }
  if (udpDiag.enabled) {
    autoPromptedLocalNetwork = false;
    ui.permCallout.hidden = true;
    return;
  }

  const perm = udpDiag.localNetworkPermission ?? "unknown";
  const showCallout =
    perm === "prompt" || perm === "denied" || (perm === "unknown" && udpDiag.lastError !== null);
  ui.permCallout.hidden = !showCallout;
  if (!showCallout) {
    return;
  }

  if (perm === "prompt") {
    ui.permTitle.textContent = "Local Network Permission Needed";
    ui.permBody.textContent =
      "Direct P2P UDP is currently relaying via DERP. Grant Local Network Access to enable direct connections.";
    ui.permActionBtn.textContent = permissionPromptInFlight
      ? "Waiting for approval…"
      : "Grant Local Network Access";
  } else if (perm === "denied") {
    ui.permTitle.textContent = "Local Network Permission Blocked";
    ui.permBody.textContent =
      "Direct P2P UDP is blocked (relaying via DERP). Enable Local Network Access in this window's site permissions icon in the title bar, then re-check.";
    ui.permActionBtn.textContent = permissionPromptInFlight ? "Checking…" : "Re-check";
  } else {
    ui.permTitle.textContent = "Direct UDP Unavailable";
    ui.permBody.textContent = `Direct P2P UDP could not start (${udpDiag.lastError ?? "unavailable"}). Traffic is relaying via DERP.`;
    ui.permActionBtn.textContent = permissionPromptInFlight
      ? "Waiting for approval…"
      : "Retry Direct UDP";
  }
  ui.permActionBtn.disabled = permissionPromptInFlight !== null;
}

function triggerLocalNetworkPermissionPrompt(
  explicit: boolean
): Promise<LocalNetworkPermissionState> {
  if (permissionPromptInFlight) {
    return permissionPromptInFlight;
  }
  if (!explicit) {
    autoPromptedLocalNetwork = true;
  }
  if (explicit) {
    try {
      window.focus();
    } catch {
      // Best-effort only
    }
  }
  const attempt = (async () => {
    try {
      const state = await requestLocalNetworkPermissionProbe();
      engineWorker?.postMessage({ type: "local-network-permission", state });
      return state;
    } finally {
      permissionPromptInFlight = null;
      renderPermissionCallout();
    }
  })();
  permissionPromptInFlight = attempt;
  renderPermissionCallout();
  return attempt;
}

function maybeAutoPromptLocalNetwork(): void {
  const udpDiag = latestStatus?.udpDiag;
  if (
    latestStatus?.prefs.directUdp === false ||
    !udpDiag ||
    udpDiag.enabled ||
    udpDiag.localNetworkPermission !== "prompt"
  ) {
    return;
  }
  if (
    document.visibilityState === "visible" &&
    document.hasFocus() &&
    !autoPromptedLocalNetwork &&
    !permissionPromptInFlight
  ) {
    void triggerLocalNetworkPermissionPrompt(false);
  }
}

function legacyExecCopy(text: string): boolean {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(ta);
  }
  return ok;
}

let copyFeedbackTimer: number | null = null;

function showCopyFeedback(msg: string, isError = false): void {
  ui.copyFeedback.textContent = msg;
  ui.copyFeedback.style.color = isError ? "var(--err)" : "var(--ok)";
  if (copyFeedbackTimer !== null) {
    clearTimeout(copyFeedbackTimer);
  }
  copyFeedbackTimer = window.setTimeout(() => {
    copyFeedbackTimer = null;
    if (ui.copyFeedback.textContent === msg) {
      ui.copyFeedback.textContent = "";
    }
  }, 3000);
}

function copyTextToClipboard(text: string, okMsg: string): void {
  void navigator.clipboard
    .writeText(text)
    .then(() => showCopyFeedback(okMsg))
    .catch((err) => {
      if (legacyExecCopy(text)) {
        showCopyFeedback(okMsg);
      } else {
        showCopyFeedback(`Copy failed: ${(err as Error).message}`, true);
      }
    });
}

function callWorkerRpc<T = unknown>(req: AdminRpcRequest): Promise<T> {
  if (!engineWorker) {
    return Promise.reject(new Error("Engine worker is not running"));
  }
  const worker = engineWorker;
  return new Promise<T>((resolve, reject) => {
    pendingWindowRpcs.set(req.reqId, {
      resolve: (v) => resolve(v as T),
      reject,
    });
    worker.postMessage({ type: "rpc", req, source: "window" });
  });
}

async function generateAndCopyInvite(): Promise<void> {
  ui.copyBtn.disabled = true;
  ui.newKeyBtn.disabled = true;
  try {
    localRpcCounter += 1;
    const reqId = `iwa-win-${localRpcCounter}`;
    const res = await callWorkerRpc<{ invite: ActiveInviteStatus }>({
      reqId,
      method: "engine.createInvite",
    });
    if (latestStatus) {
      latestStatus = { ...latestStatus, pendingInvite: res.invite };
    }
    renderInviteUi();
    copyTextToClipboard(res.invite.uri, "Single-use key generated and copied (expires in 5 min).");
  } catch (err) {
    showCopyFeedback(`Failed to generate key: ${(err as Error).message}`, true);
    renderInviteUi();
  }
}

ui.copyBtn.addEventListener("click", () => {
  const active = getActiveInvite();
  if (active) {
    copyTextToClipboard(active.uri, "Client key copied to clipboard.");
    return;
  }
  void generateAndCopyInvite();
});

ui.newKeyBtn.addEventListener("click", () => {
  void generateAndCopyInvite();
});

ui.permActionBtn.addEventListener("click", () => {
  const perm = latestStatus?.udpDiag?.localNetworkPermission ?? "unknown";
  if (perm === "denied") {
    if (permissionPromptInFlight) {
      return;
    }
    const attempt = (async () => {
      try {
        const state = await queryLocalNetworkPermissionState();
        engineWorker?.postMessage({ type: "local-network-permission", state });
        return state;
      } finally {
        permissionPromptInFlight = null;
        renderPermissionCallout();
      }
    })();
    permissionPromptInFlight = attempt;
    renderPermissionCallout();
    return;
  }
  void triggerLocalNetworkPermissionPrompt(true);
});

let clockSab: SharedArrayBuffer | null = null;
let clockWorker: Worker | null = null;
let engineWorker: Worker | null = null;
let singletonLock: SingletonLockHandle | null = null;
let workerFailed = false;
let heartbeatTimer: number | null = null;

function signalClockStop(): void {
  if (!clockSab) return;
  try {
    const i32 = new Int32Array(clockSab, 0, 4);
    Atomics.store(i32, 0, 1);
    Atomics.notify(i32, 0, 1);
  } catch {
    // Ignore
  }
}

function teardownEngine(errMessage: string, opts: { allowGracefulFlush: boolean }): boolean {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (inviteTickTimer !== null) {
    clearInterval(inviteTickTimer);
    inviteTickTimer = null;
  }
  const err = new Error(errMessage);
  for (const pending of pendingWindowRpcs.values()) {
    pending.reject(err);
  }
  pendingWindowRpcs.clear();
  singletonLock?.release();
  singletonLock = null;
  const port = adminPort;
  adminPort = null;
  mainExtConnected = false;
  if (port) {
    // Disconnect WITHOUT sending SHUTTING_DOWN so the extension keeps the new
    // primary's desired state or triggers crash recovery.
    try {
      port.disconnect();
    } catch {
      // Ignore already-closed port
    }
  }
  if (clockWorker) {
    signalClockStop();
    try {
      clockWorker.terminate();
    } catch {
      // Ignore
    }
    clockWorker = null;
  }
  const worker = engineWorker;
  engineWorker = null;
  if (worker) {
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.onmessage = null;
    if (opts.allowGracefulFlush) {
      try {
        worker.postMessage({ type: "shutdown" });
      } catch {
        // Ignore
      }
      window.setTimeout(() => {
        try {
          worker.terminate();
        } catch {
          // Ignore
        }
      }, 200);
    } else {
      try {
        worker.terminate();
      } catch {
        // Ignore
      }
    }
    return true;
  }
  return false;
}

function handleWorkerCrash(reason: string): void {
  if (workerFailed) return;
  workerFailed = true;
  console.error("[tsproxy-iwa] Engine worker failed:", reason);
  teardownEngine(`Engine worker crashed: ${reason}`, { allowGracefulFlush: false });
  ui.engineDot.className = "dot dot-err";
  ui.engineState.textContent = "Worker crashed — restarting…";
  ui.mainDot.className = "dot dot-off";
  ui.mainLabel.textContent = "Reconnecting…";
}

function requestCloseDuplicateWindow(): void {
  const rt = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.runtime;
  if (typeof rt?.sendMessage === "function") {
    try {
      const res = rt.sendMessage(__TSPROXY_CONFIG__.extensionId, { type: "DUPLICATE_IWA_CLOSE" });
      if (res && typeof (res as Promise<unknown>).catch === "function") {
        void (res as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Ignore if extension is unavailable
    }
  }
  try {
    window.close();
  } catch {
    // Ignore if programmatic close is blocked
  }
}

function handleSingletonTakeover(): void {
  if (workerFailed) return;
  workerFailed = true;
  const hadEngineWorker = teardownEngine("Engine singleton lock taken over by another window", {
    allowGracefulFlush: true,
  });
  ui.mainDot.className = "dot dot-warn";
  ui.mainLabel.textContent = "Replaced by another window";
  ui.engineDot.className = "dot dot-warn";
  ui.engineState.textContent = "Engine moved — closing…";
  ui.copyBtn.disabled = true;
  if (hadEngineWorker) {
    window.setTimeout(requestCloseDuplicateWindow, 200);
  } else {
    requestCloseDuplicateWindow();
  }
}

function sendToAdminPort(msg: AdminPortInbound): void {
  if (!adminPort) return;
  try {
    adminPort.postMessage(msg);
  } catch {
    // Will reconnect on onDisconnect
  }
}

function connectAdminPort(): void {
  if (workerFailed) {
    return;
  }
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const rt = (globalThis as unknown as { chrome?: typeof chrome }).chrome?.runtime;
  if (!rt?.connect) {
    mainExtConnected = false;
    renderUi();
    return;
  }

  try {
    const port = rt.connect(__TSPROXY_CONFIG__.extensionId, { name: "tsproxy-admin" });
    adminPort = port;
    mainExtConnected = true;
    backoffMs = 300;
    renderUi();

    if (latestStatus) {
      sendToAdminPort({ type: "ANNOUNCE", status: latestStatus });
    }

    port.onMessage.addListener((raw: unknown) => {
      const msg = raw as AdminPortOutbound;
      if (msg?.type === "RPC_REQUEST") {
        if (msg.req.method === "engine.requestLocalNetworkPermission") {
          void triggerLocalNetworkPermissionPrompt(true);
          sendToAdminPort({
            type: "RPC_RESPONSE",
            reqId: msg.req.reqId,
            ok: true,
            result: { triggered: true },
          });
          return;
        }
        engineWorker?.postMessage({ type: "rpc", req: msg.req, source: "admin" });
      }
    });

    port.onDisconnect.addListener(() => {
      if (adminPort === port) {
        adminPort = null;
      }
      mainExtConnected = false;
      renderUi();
      if (workerFailed) return;
      const delay = backoffMs;
      backoffMs = Math.min(5000, backoffMs * 2);
      reconnectTimer = window.setTimeout(connectAdminPort, delay);
    });
  } catch {
    mainExtConnected = false;
    renderUi();
    const delay = backoffMs;
    backoffMs = Math.min(5000, backoffMs * 2);
    reconnectTimer = window.setTimeout(connectAdminPort, delay);
  }
}

const triggerWindowReconnect = () => {
  if (workerFailed) return;
  if (!mainExtConnected) {
    backoffMs = 300;
    connectAdminPort();
  }
};

async function bootEngine(): Promise<void> {
  const lock = await acquireEngineSingletonLock({
    onDuplicatePing: () => triggerWindowReconnect(),
    onTakeover: () => handleSingletonTakeover(),
  });
  if (!lock.acquired) {
    ui.mainDot.className = "dot dot-ok";
    ui.mainLabel.textContent = "Running in another window";
    ui.engineDot.className = "dot dot-warn";
    ui.engineState.textContent = "Duplicate window — closing…";
    ui.copyBtn.disabled = true;
    requestCloseDuplicateWindow();
    return;
  }
  if (workerFailed) {
    lock.release();
    return;
  }
  singletonLock = lock;

  // Start anti-throttling Clock Worker + Engine Dedicated Worker
  clockSab =
    typeof SharedArrayBuffer !== "undefined" ? new SharedArrayBuffer(32) : null;

  if (clockSab) {
    clockWorker = createTrustedWorker(
      new URL("/workers/clock-worker.js", self.location.origin)
    );
    clockWorker.postMessage({ sab: clockSab, intervalMs: 250 });
  }

  const worker = createTrustedWorker(
    new URL("/workers/engine-worker.js", self.location.origin)
  );
  engineWorker = worker;

  worker.onerror = (ev) => {
    handleWorkerCrash(ev.message || "Unhandled worker error");
  };
  worker.onmessageerror = () => {
    handleWorkerCrash("Worker message deserialization error");
  };
  worker.onmessage = (ev: MessageEvent<AdminPortInbound & { source?: "window" | "admin" }>) => {
    const msg = ev.data;
    if (msg.type === "RPC_RESPONSE") {
      if (msg.source === "window") {
        const pending = pendingWindowRpcs.get(msg.reqId);
        if (pending) {
          pendingWindowRpcs.delete(msg.reqId);
          if (msg.ok) {
            pending.resolve(msg.result);
          } else {
            pending.reject(new Error(msg.error));
          }
        }
        return;
      }
      const outbound: AdminPortInbound = msg.ok
        ? { type: "RPC_RESPONSE", reqId: msg.reqId, ok: true, result: msg.result }
        : { type: "RPC_RESPONSE", reqId: msg.reqId, ok: false, error: msg.error };
      sendToAdminPort(outbound);
      return;
    }
    if (msg.type === "ANNOUNCE" || msg.type === "STATUS_UPDATE") {
      latestStatus = msg.status;
      renderUi();
    }
    sendToAdminPort(msg);
  };

  worker.postMessage({
    type: "init",
    clockSab,
    extensionId: __TSPROXY_CONFIG__.extensionId,
  });

  connectAdminPort();

  let lastHiddenAt: number | null = null;

  window.addEventListener("focus", () => {
    maybeAutoPromptLocalNetwork();
  });

  window.addEventListener("online", () => {
    triggerWindowReconnect();
    engineWorker?.postMessage({ type: "network-event", reason: "online" });
  });

  window.addEventListener("offline", () => {
    engineWorker?.postMessage({ type: "network-event", reason: "offline" });
  });

  window.addEventListener("resume", () => {
    triggerWindowReconnect();
    engineWorker?.postMessage({ type: "network-event", reason: "resume" });
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      lastHiddenAt = Date.now();
      return;
    }
    const hiddenMs = lastHiddenAt !== null ? Date.now() - lastHiddenAt : 0;
    lastHiddenAt = null;
    triggerWindowReconnect();
    if (hiddenMs > 30_000) {
      engineWorker?.postMessage({ type: "network-event", reason: "visible" });
    }
  });

  navigator.connection?.addEventListener("change", () => {
    triggerWindowReconnect();
    engineWorker?.postMessage({ type: "network-event", reason: "connection-change" });
  });

  // Keep MV3 Service Worker active across 30s idle limit
  heartbeatTimer = window.setInterval(() => {
    if (workerFailed) return;
    sendToAdminPort({ type: "HEARTBEAT", ts: Date.now() });
  }, 12_000);

  let shutdownNotified = false;
  const notifyShutdown = () => {
    if (shutdownNotified) return;
    shutdownNotified = true;
    signalClockStop();
    sendToAdminPort({ type: "SHUTTING_DOWN" });
    engineWorker?.postMessage({ type: "shutdown" });
    singletonLock?.release();
    singletonLock = null;
  };
  // Avoid registering beforeunload: Chromium waits for a renderer reply before closing
  // hung/frozen windows, which blocks chrome.windows.remove() during crash recovery.
  window.addEventListener("pagehide", notifyShutdown);
}

void bootEngine().catch((err) => {
  handleWorkerCrash((err as Error)?.message || String(err));
});
