declare const __TSPROXY_CONFIG__: {
  iwaBundleId: string;
  iwaOrigin: string;
  extensionId: string;
  appVersion: string;
  updateManifestUrl?: string;
};

interface TCPSocketOpenInfo {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  remoteAddress?: string;
  remotePort?: number;
  localAddress?: string;
  localPort?: number;
}

interface TCPSocketOptions {
  sendBufferSize?: number;
  receiveBufferSize?: number;
  noDelay?: boolean;
  keepAliveDelay?: number;
}

declare class TCPSocket {
  constructor(remoteAddress: string, remotePort: number, options?: TCPSocketOptions);
  readonly opened: Promise<TCPSocketOpenInfo>;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

interface TCPServerSocketOpenInfo {
  readable: ReadableStream<TCPSocket>;
  localAddress?: string;
  localPort?: number;
}

interface TCPServerSocketOptions {
  localPort?: number;
  backlog?: number;
  ipv6Only?: boolean;
}

declare class TCPServerSocket {
  constructor(localAddress: string, options?: TCPServerSocketOptions);
  readonly opened: Promise<TCPServerSocketOpenInfo>;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

interface UDPMessage {
  data: BufferSource;
  remoteAddress?: string;
  remotePort?: number;
  dnsQueryType?: string;
}

interface UDPSocketOptions {
  remoteAddress?: string;
  remotePort?: number;
  localAddress?: string;
  localPort?: number;
  sendBufferSize?: number;
  receiveBufferSize?: number;
  ipv6Only?: boolean;
}

interface UDPSocketOpenInfo {
  readable: ReadableStream<UDPMessage>;
  writable: WritableStream<UDPMessage>;
  remoteAddress?: string;
  remotePort?: number;
  localAddress?: string;
  localPort?: number;
}

declare class UDPSocket {
  constructor(options: UDPSocketOptions);
  readonly opened: Promise<UDPSocketOpenInfo>;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

interface TrustedScriptURLValue {
  toString(): string;
}

interface TrustedTypePolicyLike {
  createScriptURL(input: string): TrustedScriptURLValue;
}

interface TrustedTypesFactoryLike {
  createPolicy(
    policyName: string,
    rules: { createScriptURL?: (input: string) => string }
  ): TrustedTypePolicyLike;
}

interface WorkerConstructor {
  new (scriptURL: string | URL | TrustedScriptURLValue, options?: WorkerOptions): Worker;
}

declare class Go {
  readonly importObject: WebAssembly.Imports;
  argv: string[];
  env: Record<string, string>;
  run(instance: WebAssembly.Instance): Promise<void>;
}

interface WasmTailscaleEngineHandle {
  error?: string;
  up(): Promise<void>;
  down(): Promise<void>;
  login(authKey?: string): Promise<void>;
  logout(): Promise<void>;
  setPrefs(prefsJson: string): Promise<void>;
  refreshNetwork?(reason?: string, forceReset?: boolean): Promise<string> | void;
  ping(peerId: string): Promise<string>;
  dial(host: string, port: number): Promise<number>;
  connRead(connId: number, maxBytes?: number): Promise<Uint8Array | null>;
  connWrite(connId: number, data: Uint8Array): Promise<number>;
  connCloseWrite(connId: number): void;
  connClose(connId: number): void;
  shutdown(): Promise<void>;
}

interface WasmStateStorageBridge {
  getState(key: string): string;
  setState(key: string, valueHex: string): void;
}

interface WasmEngineCallbacks {
  onSnapshot(snapshotJson: string): void;
  onPanic(err: string): void;
}

interface WasmUdpOpenResult {
  id: number;
  localAddress: string;
  localPort: number;
}

interface WasmUdpBridge {
  probeLocalIps(extraTargets?: string[]): Promise<string[]>;
  openSocket(
    network: string,
    localAddress: string,
    localPort: number,
    onPacket: (data: Uint8Array, remoteAddress: string, remotePort: number) => void,
    onClose: () => void
  ): Promise<WasmUdpOpenResult>;
  send(id: number, data: Uint8Array, remoteAddress: string, remotePort: number): void;
  closeSocket(id: number): void;
}

interface WasmCreateEngineConfig {
  stateStorage: WasmStateStorageBridge;
  prefsJson: string;
  callbacks: WasmEngineCallbacks;
  udpBridge?: WasmUdpBridge;
}

interface NetworkInformationLike extends EventTarget {
  readonly type?: string;
  readonly effectiveType?: string;
}

interface Navigator {
  readonly connection?: NetworkInformationLike;
}

interface WorkerNavigator {
  readonly connection?: NetworkInformationLike;
}

declare var __tsproxyWasmReady: boolean | undefined;
declare var __tsproxyOnWasmLoaded: (() => void) | undefined;
declare var __tsproxyCreateEngine:
  | ((config: WasmCreateEngineConfig) => Promise<WasmTailscaleEngineHandle> | WasmTailscaleEngineHandle)
  | undefined;
