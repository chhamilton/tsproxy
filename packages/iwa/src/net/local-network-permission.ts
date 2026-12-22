import { LocalNetworkPermissionState } from "@tsproxy/shared";
import { withTimeout } from "./net-utils.js";

export interface PermissionStatusLike {
  readonly state: string;
  onchange?: ((this: unknown, ev: Event) => unknown) | null;
  addEventListener?(type: "change", listener: () => void): void;
  removeEventListener?(type: "change", listener: () => void): void;
}

export interface PermissionsLike {
  query(descriptor: PermissionDescriptor): Promise<PermissionStatusLike>;
}

const LOCAL_NETWORK_PERMISSION_NAMES = ["local-network", "local-network-access"] as const;

export function normalizePermissionState(raw?: string): LocalNetworkPermissionState {
  if (raw === "granted" || raw === "prompt" || raw === "denied") {
    return raw;
  }
  return "unknown";
}

function resolvePermissions(permissions?: PermissionsLike): PermissionsLike | undefined {
  if (permissions) {
    return permissions;
  }
  if (typeof navigator !== "undefined" && typeof navigator.permissions?.query === "function") {
    return navigator.permissions as unknown as PermissionsLike;
  }
  return undefined;
}

export async function queryLocalNetworkPermissionStatus(
  permissions?: PermissionsLike
): Promise<PermissionStatusLike | null> {
  const api = resolvePermissions(permissions);
  if (!api || typeof api.query !== "function") {
    return null;
  }
  for (const name of LOCAL_NETWORK_PERMISSION_NAMES) {
    try {
      const status = await api.query({ name: name as PermissionName });
      if (status && typeof status.state === "string") {
        return status;
      }
    } catch {
      // Try next alias; older Chromium builds may only recognize one name or neither.
    }
  }
  return null;
}

export async function queryLocalNetworkPermissionState(
  permissions?: PermissionsLike
): Promise<LocalNetworkPermissionState> {
  const status = await queryLocalNetworkPermissionStatus(permissions);
  return normalizePermissionState(status?.state);
}

export class LocalNetworkPermissionMonitor {
  private readonly permissions?: PermissionsLike;
  private readonly onChange: (
    next: LocalNetworkPermissionState,
    prev: LocalNetworkPermissionState
  ) => void;

  private status: PermissionStatusLike | null = null;
  private listener: (() => void) | null = null;
  private prevOnChange: ((this: unknown, ev: Event) => unknown) | null | undefined = undefined;
  private usedAddEventListener = false;
  private state: LocalNetworkPermissionState = "unknown";
  private stopped = false;

  constructor(options: {
    permissions?: PermissionsLike;
    onChange: (next: LocalNetworkPermissionState, prev: LocalNetworkPermissionState) => void;
  }) {
    this.permissions = options.permissions;
    this.onChange = options.onChange;
  }

  getState(): LocalNetworkPermissionState {
    return this.state;
  }

  async start(): Promise<LocalNetworkPermissionState> {
    this.stopped = false;
    this.detach();
    const status = await queryLocalNetworkPermissionStatus(this.permissions);
    if (this.stopped) {
      return this.state;
    }
    this.state = normalizePermissionState(status?.state);
    if (status) {
      this.attach(status);
    }
    return this.state;
  }

  async refresh(): Promise<LocalNetworkPermissionState> {
    if (this.stopped) {
      return this.state;
    }
    const status = await queryLocalNetworkPermissionStatus(this.permissions);
    if (this.stopped) {
      return this.state;
    }
    if (status && status !== this.status) {
      this.detach();
      this.attach(status);
    }
    const next = normalizePermissionState(status?.state ?? this.status?.state);
    this.applyState(next);
    return this.state;
  }

  stop(): void {
    this.stopped = true;
    this.detach();
  }

  private attach(status: PermissionStatusLike): void {
    this.status = status;
    const handle = () => {
      if (this.stopped || this.status !== status) {
        return;
      }
      this.applyState(normalizePermissionState(status.state));
    };
    this.listener = handle;
    if (typeof status.addEventListener === "function") {
      this.usedAddEventListener = true;
      status.addEventListener("change", handle);
    } else {
      this.usedAddEventListener = false;
      this.prevOnChange = status.onchange;
      status.onchange = handle;
    }
  }

  private detach(): void {
    const status = this.status;
    const listener = this.listener;
    this.status = null;
    this.listener = null;
    if (!status || !listener) {
      this.prevOnChange = undefined;
      this.usedAddEventListener = false;
      return;
    }
    if (this.usedAddEventListener && typeof status.removeEventListener === "function") {
      status.removeEventListener("change", listener);
    } else if (!this.usedAddEventListener && status.onchange === listener) {
      status.onchange = this.prevOnChange ?? null;
    }
    this.prevOnChange = undefined;
    this.usedAddEventListener = false;
  }

  private applyState(next: LocalNetworkPermissionState): void {
    if (next === this.state) {
      return;
    }
    const prev = this.state;
    this.state = next;
    this.onChange(next, prev);
  }
}

export async function requestLocalNetworkPermissionProbe(options?: {
  permissions?: PermissionsLike;
  factory?: (opts: UDPSocketOptions) => { opened: Promise<unknown>; close(): Promise<void> };
  isAvailable?: () => boolean;
}): Promise<LocalNetworkPermissionState> {
  const permissions = options?.permissions;
  const isAvailable = options?.isAvailable ?? (() => typeof UDPSocket === "function");
  if (!isAvailable()) {
    return queryLocalNetworkPermissionState(permissions);
  }

  const initialState = await queryLocalNetworkPermissionState(permissions);
  if (initialState === "granted" || initialState === "denied") {
    return initialState;
  }

  const factory = options?.factory ?? ((opts: UDPSocketOptions) => new UDPSocket(opts));
  let sock: { opened: Promise<unknown>; close(): Promise<void> } | null = null;
  try {
    sock = factory({ localAddress: "0.0.0.0" });
    await sock.opened;
    return "granted";
  } catch {
    return await queryLocalNetworkPermissionState(permissions);
  } finally {
    if (sock) {
      await withTimeout(sock.close(), 500, "UDP permission probe close").catch(() => {});
    }
  }
}
