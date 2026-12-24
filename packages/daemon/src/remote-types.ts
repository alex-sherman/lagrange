import type { EditableDaemonConfig, WsServerMessage } from "@lagrange/shared";
import type { DaemonConfig } from "./config";

export interface RemoteServerContext {
  dataDir: string;
  config: DaemonConfig;
  getPort: () => number;
  token: string;
  broadcast: (msg: WsServerMessage, sessionId?: string) => void;
}

export interface RemoteBridgeHandle {
  stop(): void;
}

export interface RemoteConfigPatchResult {
  patch: Record<string, unknown>;
  restartRequired: boolean;
}

export interface RemoteRuntime {
  handleRoute(
    req: Request,
    url: URL,
    parts: string[],
    ctx: RemoteServerContext,
  ): Promise<Response | null>;
  getEditableConfig(): Partial<EditableDaemonConfig>;
  applyConfigPatch(body: Partial<EditableDaemonConfig>): RemoteConfigPatchResult;
  startBridges(options: {
    daemonUrl: string;
    daemonToken: string;
    log: (level: "INFO" | "WARN" | "ERROR", msg: string) => void;
  }): RemoteBridgeHandle;
  unbindSession(sessionId: string): void;
  dispose(): void;
}

export interface RemoteModule {
  resolveNetworkConfig(
    dataDir: string,
    config: DaemonConfig,
    options?: { lan?: boolean; host?: string },
  ): DaemonConfig;
  createRuntime(options: {
    dataDir: string;
    broadcast: (msg: WsServerMessage, sessionId?: string) => void;
    overrides?: Record<string, unknown>;
  }): RemoteRuntime;
  logStartupInfo(
    host: string,
    port: number,
    log: (level: "INFO" | "WARN" | "ERROR", msg: string) => void,
  ): void;
}
