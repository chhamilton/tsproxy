import {
  ActiveInviteStatus,
  CONTROL_PORT_MAX,
  CONTROL_PORT_MIN,
  INVITE_TTL_MS,
  ProxyMode,
  SSH_RELAY_PORT_MAX,
  SSH_RELAY_PORT_MIN,
  SharedClientInfo,
  SshRelayConfig,
  TailscalePrefs,
  defaultSshRelayConfig,
  defaultTailscalePrefs,
  encodeRendezvousUri,
  fromBase64Url,
  isValidControlUrl,
  isValidSshRelayPort,
  normalizeControlUrlPref,
  randomBytes,
  randomIdHex,
  toBase64Url,
  verifyHandshakeMac,
  verifyPairHandshakeMac,
} from "@tsproxy/shared";

const DB_NAME = "tsproxy-iwa-v1";
const STORE_NAME = "kv";
const TS_STORE_NAME = "ts_state";
const STATE_KEY = "engine_state";

export interface StoredSharedClient {
  clientId: string;
  label: string;
  secret: string; // base64url 32-byte PSK
  createdAt: number;
  lastSeenAt: number;
}

export interface PendingInvite {
  seq: number;
  secret: string; // base64url 32-byte one-time pairing secret
  createdAt: number;
  expiresAt: number;
}

export interface PersistedEngineState {
  instanceId: string;
  label: string;
  controlPort: number;
  prefs: TailscalePrefs;
  sshRelay: SshRelayConfig;
  lastProxyMode: ProxyMode;
  clients: Record<string, StoredSharedClient>;
  nextInviteSeq: number;
  lastExpiredSeq?: number | null;
  pendingInvite: PendingInvite | null;
}

function randomControlPort(): number {
  return CONTROL_PORT_MIN + Math.floor(Math.random() * (CONTROL_PORT_MAX - CONTROL_PORT_MIN + 1));
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
      if (!db.objectStoreNames.contains(TS_STORE_NAME)) {
        db.createObjectStore(TS_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open error"));
  });
}

async function idbGet<T>(db: IDBDatabase, storeName: string, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB get error"));
  });
}

async function idbSet(
  db: IDBDatabase,
  storeName: string,
  key: string,
  value: unknown
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB put error"));
  });
}

async function idbLoadAllStrings(
  db: IDBDatabase,
  storeName: string
): Promise<Map<string, string>> {
  return new Promise((resolve, reject) => {
    const entries = new Map<string, string>();
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve(entries);
        return;
      }
      if (typeof cursor.key === "string" && typeof cursor.value === "string") {
        entries.set(cursor.key, cursor.value);
      }
      cursor.continue();
    };
    req.onerror = () => reject(req.error ?? new Error("IndexedDB cursor error"));
  });
}

export interface IwaStateStoreOptions {
  onStorageErrorChange?: (err: string | null) => void;
}

export class IwaStateStore {
  private db: IDBDatabase | null = null;
  private state: PersistedEngineState | null = null;
  private connectedClientIds = new Set<string>();
  private tsStateCache = new Map<string, string>();
  private tsWriteQueue: Promise<void> = Promise.resolve();
  private authLock: Promise<void> = Promise.resolve();
  private lastWriteError: string | null = null;
  private storagePersisted: boolean | null = null;
  private warnedNonPersistent = false;
  private readonly onStorageErrorChange?: (err: string | null) => void;

  constructor(options?: IwaStateStoreOptions) {
    this.onStorageErrorChange = options?.onStorageErrorChange;
  }

  getLastWriteError(): string | null {
    return this.lastWriteError;
  }

  isStoragePersisted(): boolean | null {
    return this.storagePersisted;
  }

  private async requestPersistentStorage(): Promise<void> {
    if (typeof navigator === "undefined" || typeof navigator.storage?.persist !== "function") {
      return;
    }
    try {
      const granted = await navigator.storage.persist();
      this.storagePersisted = Boolean(granted);
      if (!granted && !this.warnedNonPersistent) {
        this.warnedNonPersistent = true;
        console.warn(
          "[tsproxy-state] Persistent storage request was denied; IndexedDB state may be evicted under disk pressure."
        );
      }
    } catch (err) {
      this.storagePersisted = false;
      console.warn(
        "[tsproxy-state] Persistent storage request failed:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private setLastWriteError(err: string | null): void {
    if (this.lastWriteError !== err) {
      this.lastWriteError = err;
      this.onStorageErrorChange?.(err);
    }
  }

  async init(): Promise<PersistedEngineState> {
    this.db = await openDb();
    await this.requestPersistentStorage();
    this.tsStateCache = await idbLoadAllStrings(this.db, TS_STORE_NAME);
    const loaded = await idbGet<Partial<PersistedEngineState> & { pendingInvite?: unknown }>(
      this.db,
      STORE_NAME,
      STATE_KEY
    );
    if (loaded && loaded.instanceId && loaded.prefs) {
      const validPort =
        typeof loaded.controlPort === "number" &&
        loaded.controlPort >= CONTROL_PORT_MIN &&
        loaded.controlPort <= CONTROL_PORT_MAX;
      const normalizedControlUrl = normalizeControlUrlPref(loaded.prefs.controlUrl);
      const rawRelay = loaded.sshRelay;
      const validRelayPort = isValidSshRelayPort(rawRelay?.port);
      const validDefaultPort = isValidSshRelayPort(rawRelay?.defaultPort);
      const validCustomPort =
        rawRelay?.customPort === null ||
        rawRelay?.customPort === undefined ||
        isValidSshRelayPort(rawRelay?.customPort);
      const controlPort = validPort ? loaded.controlPort! : randomControlPort();
      const defaultPort = validDefaultPort
        ? rawRelay!.defaultPort!
        : validRelayPort
          ? rawRelay!.port
          : defaultSshRelayConfig(controlPort).port;
      const customPort = isValidSshRelayPort(rawRelay?.customPort) ? rawRelay!.customPort : null;
      const sshRelay: SshRelayConfig = {
        enabled: Boolean(rawRelay?.enabled),
        port: customPort ?? defaultPort,
        defaultPort,
        customPort,
      };
      const relayNormalized =
        !loaded.sshRelay ||
        !validRelayPort ||
        !validDefaultPort ||
        !validCustomPort ||
        rawRelay?.port !== sshRelay.port ||
        rawRelay?.defaultPort !== sshRelay.defaultPort ||
        rawRelay?.customPort !== sshRelay.customPort;
      const lastProxyMode: ProxyMode =
        loaded.lastProxyMode === "default" ||
        loaded.lastProxyMode === "direct" ||
        loaded.lastProxyMode === "tailnet" ||
        loaded.lastProxyMode === "combined" ||
        loaded.lastProxyMode === "exit_node"
          ? loaded.lastProxyMode
          : "default";
      const validNextInviteSeq =
        typeof loaded.nextInviteSeq === "number" &&
        Number.isSafeInteger(loaded.nextInviteSeq) &&
        loaded.nextInviteSeq >= 1;
      const nextInviteSeq = validNextInviteSeq ? loaded.nextInviteSeq! : 1;

      const rawInvite = loaded.pendingInvite as Partial<PendingInvite> | null | undefined;
      const now = Date.now();
      const isValidV2Invite =
        rawInvite !== null &&
        typeof rawInvite === "object" &&
        typeof rawInvite.seq === "number" &&
        Number.isSafeInteger(rawInvite.seq) &&
        rawInvite.seq >= 1 &&
        typeof rawInvite.secret === "string" &&
        rawInvite.secret.length > 0 &&
        typeof rawInvite.createdAt === "number" &&
        Number.isFinite(rawInvite.createdAt) &&
        typeof rawInvite.expiresAt === "number" &&
        Number.isFinite(rawInvite.expiresAt) &&
        now <= rawInvite.expiresAt;
      const pendingInvite: PendingInvite | null = isValidV2Invite
        ? {
            seq: rawInvite.seq!,
            secret: rawInvite.secret!,
            createdAt: rawInvite.createdAt!,
            expiresAt: rawInvite.expiresAt!,
          }
        : null;
      const hadRawNonNullInvite = rawInvite !== null && rawInvite !== undefined;
      const lastExpiredSeq =
        typeof loaded.lastExpiredSeq === "number" && Number.isSafeInteger(loaded.lastExpiredSeq)
          ? loaded.lastExpiredSeq
          : null;

      this.state = {
        instanceId: loaded.instanceId,
        label: typeof loaded.label === "string" && loaded.label.trim() ? loaded.label : "Personal Tailnet",
        controlPort,
        prefs: {
          ...defaultTailscalePrefs(),
          ...loaded.prefs,
          controlUrl: normalizedControlUrl,
        },
        sshRelay,
        lastProxyMode,
        clients: loaded.clients ?? {},
        nextInviteSeq,
        lastExpiredSeq,
        pendingInvite,
      };
      if (
        !validPort ||
        normalizedControlUrl !== loaded.prefs.controlUrl ||
        relayNormalized ||
        !loaded.lastProxyMode ||
        !validNextInviteSeq ||
        (hadRawNonNullInvite && !isValidV2Invite)
      ) {
        await idbSet(this.db, STORE_NAME, STATE_KEY, this.state);
      }
      return this.state;
    }

    const controlPort = randomControlPort();
    const fresh: PersistedEngineState = {
      instanceId: randomIdHex(16),
      label: "Personal Tailnet",
      controlPort,
      prefs: defaultTailscalePrefs(),
      sshRelay: defaultSshRelayConfig(controlPort),
      lastProxyMode: "default",
      clients: {},
      nextInviteSeq: 1,
      lastExpiredSeq: null,
      pendingInvite: null,
    };
    this.state = fresh;
    await idbSet(this.db, STORE_NAME, STATE_KEY, fresh);
    return fresh;
  }

  getTailscaleState(key: string): string {
    return this.tsStateCache.get(key) ?? "";
  }

  setTailscaleState(key: string, valueHex: string): void {
    this.tsStateCache.set(key, valueHex);
    const db = this.db;
    if (!db) return;
    this.tsWriteQueue = this.tsWriteQueue
      .catch(() => {})
      .then(async () => {
        try {
          await idbSet(db, TS_STORE_NAME, key, valueHex);
          this.setLastWriteError(null);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error("[tsproxy-state] IndexedDB write failed:", key, err);
          this.setLastWriteError(`IndexedDB write failed (${key}): ${msg}`);
        }
      });
  }

  async flushTailscaleState(): Promise<void> {
    await this.tsWriteQueue.catch(() => {});
  }

  getState(): PersistedEngineState {
    if (!this.state) throw new Error("State store not initialized");
    return this.state;
  }

  async save(): Promise<void> {
    if (!this.db || !this.state) return;
    await idbSet(this.db, STORE_NAME, STATE_KEY, this.state);
  }

  private saveInBackground(): void {
    void this.save().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[tsproxy-state] IndexedDB state save failed:", err);
      this.setLastWriteError(`IndexedDB write failed (${STATE_KEY}): ${msg}`);
    });
  }

  async setControlPort(port: number): Promise<void> {
    const st = this.getState();
    if (st.controlPort !== port) {
      st.controlPort = port;
      await this.save();
    }
  }

  async updatePrefs(partial: Partial<TailscalePrefs>): Promise<TailscalePrefs> {
    const st = this.getState();
    const nextPartial: Partial<TailscalePrefs> = { ...partial };
    if ("controlUrl" in nextPartial) {
      const normalized = normalizeControlUrlPref(nextPartial.controlUrl);
      if (!isValidControlUrl(normalized)) {
        throw new Error("Control server URL must be a valid https:// or http:// URL");
      }
      nextPartial.controlUrl = normalized;
    }
    st.prefs = { ...st.prefs, ...nextPartial };
    await this.save();
    return st.prefs;
  }

  async setLabel(label: string): Promise<string> {
    const st = this.getState();
    const clean = label.trim().slice(0, 64) || "TsProxy Engine";
    st.label = clean;
    await this.save();
    return clean;
  }

  async updateSshRelayConfig(partial: Partial<SshRelayConfig>): Promise<SshRelayConfig> {
    const st = this.getState();
    const curDefault = isValidSshRelayPort(st.sshRelay.defaultPort)
      ? st.sshRelay.defaultPort
      : st.sshRelay.port;
    const curCustom = isValidSshRelayPort(st.sshRelay.customPort) ? st.sshRelay.customPort : null;

    const nextEnabled =
      partial.enabled !== undefined ? Boolean(partial.enabled) : st.sshRelay.enabled;
    const nextDefaultPort =
      partial.defaultPort !== undefined ? partial.defaultPort : curDefault;
    let nextCustomPort: number | null;
    if (partial.customPort !== undefined) {
      nextCustomPort = partial.customPort;
    } else if (partial.port !== undefined) {
      nextCustomPort = partial.port;
    } else {
      nextCustomPort = curCustom;
    }

    if (!isValidSshRelayPort(nextDefaultPort)) {
      throw new Error(
        `SSH relay port must be an integer between ${SSH_RELAY_PORT_MIN} and ${SSH_RELAY_PORT_MAX}`
      );
    }
    if (nextCustomPort !== null && !isValidSshRelayPort(nextCustomPort)) {
      throw new Error(
        `SSH relay port must be an integer between ${SSH_RELAY_PORT_MIN} and ${SSH_RELAY_PORT_MAX}`
      );
    }
    const nextPort = nextCustomPort ?? nextDefaultPort;
    st.sshRelay = {
      enabled: nextEnabled,
      port: nextPort,
      defaultPort: nextDefaultPort,
      customPort: nextCustomPort,
    };
    await this.save();
    return { ...st.sshRelay };
  }

  async setLastProxyMode(mode: ProxyMode): Promise<void> {
    const st = this.getState();
    if (st.lastProxyMode !== mode) {
      st.lastProxyMode = mode;
      await this.save();
    }
  }

  private async withAuthLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.authLock;
    this.authLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  isClientAuthorized(clientId: string): boolean {
    if (!this.state) return false;
    return Object.hasOwn(this.state.clients, clientId);
  }

  private formatInviteStatus(
    st: PersistedEngineState,
    invite: NonNullable<PersistedEngineState["pendingInvite"]>
  ): ActiveInviteStatus {
    return {
      uri: encodeRendezvousUri({
        v: 2,
        id: st.instanceId,
        seq: invite.seq,
        port: st.controlPort,
        secret: invite.secret,
        exp: invite.expiresAt,
        label: st.label,
      }),
      seq: invite.seq,
      createdAt: invite.createdAt,
      expiresAt: invite.expiresAt,
    };
  }

  async createInvite(now = Date.now()): Promise<ActiveInviteStatus> {
    return this.withAuthLock(async () => {
      const st = this.getState();
      const seq = st.nextInviteSeq;
      st.nextInviteSeq += 1;
      st.lastExpiredSeq = null;
      const secret = toBase64Url(randomBytes(32));
      const expiresAt = now + INVITE_TTL_MS;
      const invite = {
        seq,
        secret,
        createdAt: now,
        expiresAt,
      };
      st.pendingInvite = invite;
      await this.save();
      return this.formatInviteStatus(st, invite);
    });
  }

  async revokeClient(clientId: string): Promise<boolean> {
    return this.withAuthLock(async () => {
      const st = this.getState();
      if (!Object.hasOwn(st.clients, clientId)) return false;
      delete st.clients[clientId];
      this.connectedClientIds.delete(clientId);
      await this.save();
      return true;
    });
  }

  async revokeAllClients(): Promise<void> {
    return this.withAuthLock(async () => {
      const st = this.getState();
      st.clients = {};
      this.connectedClientIds.clear();
      st.pendingInvite = null;
      st.lastExpiredSeq = null;
      await this.save();
    });
  }

  getPendingInviteStatus(now = Date.now()): ActiveInviteStatus | null {
    const st = this.getState();
    const invite = st.pendingInvite;
    if (!invite) return null;
    if (now > invite.expiresAt) {
      st.lastExpiredSeq = invite.seq;
      st.pendingInvite = null;
      this.saveInBackground();
      return null;
    }
    return this.formatInviteStatus(st, invite);
  }

  setClientConnected(clientId: string, connected: boolean): void {
    if (connected) {
      this.connectedClientIds.add(clientId);
      const st = this.getState();
      if (Object.hasOwn(st.clients, clientId)) {
        st.clients[clientId]!.lastSeenAt = Date.now();
        this.saveInBackground();
      }
    } else {
      this.connectedClientIds.delete(clientId);
    }
  }

  listSharedClients(): SharedClientInfo[] {
    const st = this.getState();
    return Object.values(st.clients)
      .map((c) => ({
        clientId: c.clientId,
        label: c.label,
        connected: this.connectedClientIds.has(c.clientId),
        createdAt: c.createdAt,
        lastSeenAt: c.lastSeenAt,
      }))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  async authenticateClient(params: {
    clientId: string;
    label: string;
    clientNonce: Uint8Array;
    serverNonce: Uint8Array;
    macBytes: Uint8Array;
  }): Promise<{ ok: true; secretBytes: Uint8Array } | { ok: false; reason: string }> {
    return this.withAuthLock(async () => {
      const st = this.getState();
      const now = Date.now();

      if (!Object.hasOwn(st.clients, params.clientId)) {
        return { ok: false, reason: "This client was revoked by the host profile." };
      }
      const existing = st.clients[params.clientId]!;

      const secretBytes = fromBase64Url(existing.secret);
      const valid = await verifyHandshakeMac(
        secretBytes,
        "tsproxy-v1-client-auth",
        params.clientNonce,
        params.serverNonce,
        st.instanceId,
        params.clientId,
        params.macBytes
      );
      if (!valid) {
        return { ok: false, reason: "Invalid client HMAC" };
      }
      existing.label = params.label || existing.label;
      existing.lastSeenAt = now;
      await this.save();
      return { ok: true, secretBytes };
    });
  }

  async authenticatePair(params: {
    inviteSeq: number;
    expiresAt: number;
    label: string;
    clientNonce: Uint8Array;
    serverNonce: Uint8Array;
    macBytes: Uint8Array;
    now?: number;
  }): Promise<
    | { ok: true; clientId: string; clientSecret: string; handshakeSecretBytes: Uint8Array }
    | { ok: false; reason: string }
  > {
    return this.withAuthLock(async () => {
      const st = this.getState();
      const now = params.now ?? Date.now();
      const invite = st.pendingInvite;

      if (invite && params.inviteSeq === invite.seq) {
        if (now > invite.expiresAt) {
          st.lastExpiredSeq = invite.seq;
          st.pendingInvite = null;
          await this.save();
          return {
            ok: false,
            reason: "This key has expired — generate a new key from the host profile.",
          };
        }
        if (params.expiresAt !== invite.expiresAt) {
          return { ok: false, reason: "Invalid pairing key (HMAC mismatch)." };
        }
        const handshakeSecretBytes = fromBase64Url(invite.secret);
        const valid = await verifyPairHandshakeMac(
          handshakeSecretBytes,
          "tsproxy-v2-pair-client",
          params.clientNonce,
          params.serverNonce,
          st.instanceId,
          invite.seq,
          invite.expiresAt,
          params.macBytes
        );
        if (!valid) {
          return { ok: false, reason: "Invalid pairing key (HMAC mismatch)." };
        }

        const clientId = randomIdHex(16);
        const clientSecret = toBase64Url(randomBytes(32));
        st.clients[clientId] = {
          clientId,
          label: params.label || "Secondary Profile",
          secret: clientSecret,
          createdAt: now,
          lastSeenAt: now,
        };
        st.pendingInvite = null;
        await this.save();
        return { ok: true, clientId, clientSecret, handshakeSecretBytes };
      }

      if (params.inviteSeq === st.lastExpiredSeq) {
        return {
          ok: false,
          reason: "This key has expired — generate a new key from the host profile.",
        };
      }
      if (params.inviteSeq < st.nextInviteSeq) {
        return {
          ok: false,
          reason: "This key is no longer valid — generate a new key from the host profile.",
        };
      }
      return { ok: false, reason: "Invalid pairing key." };
    });
  }
}
