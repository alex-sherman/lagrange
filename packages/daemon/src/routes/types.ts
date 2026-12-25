import type {
  SessionSummary,
  SessionVcsStatus,
  Workspace,
  WorkspaceVcsStatus,
  WsServerMessage,
} from "@lagrange/shared";
import type { DaemonConfig } from "../config";
import type { RemoteRuntime } from "../remote-types";
import type { Scheduler } from "../scheduler";
import type { SessionManager } from "../session-manager";
import type { Store } from "../store";

export interface RouteContext {
  dataDir: string;
  config: DaemonConfig;
  store: Store;
  sessions: SessionManager;
  scheduler: Scheduler;
  broadcast: (msg: WsServerMessage, sessionId?: string) => void;
  isWorktreeSession: (session: SessionSummary, ws: Workspace | null) => boolean;
  resolveWorkspaceScanRoots: (workspacePath: string, sessionCwd?: string | null) => string[];
  vcsStatusByWorkspace: Map<string, WorkspaceVcsStatus>;
  vcsStatusBySession: Map<string, SessionVcsStatus>;
  refreshWorkspaceVcs: (workspaceId: string) => Promise<void>;
  refreshSessionVcs: (sessionId: string) => Promise<void>;
  warmVcsStatuses: (onlyMissing?: boolean) => void;
  clearSessionVcs: (sessionId: string) => void;
  sortWorkspaces: (list: Workspace[]) => Workspace[];
  remote: RemoteRuntime | null;
}
