import type {
  ChatBinding,
  ChatPlatform,
  SessionSummary,
  SessionVcsStatus,
  Workspace,
  WorkspaceVcsStatus,
  WsServerMessage,
} from "@lagrange/shared";
import type { DaemonConfig } from "../config";
import type { ChatBindingController } from "../server";
import type { SessionManager } from "../session-manager";
import type { Store } from "../store";

export interface RouteContext {
  dataDir: string;
  config: DaemonConfig;
  store: Store;
  sessions: SessionManager;
  broadcast: (msg: WsServerMessage, sessionId?: string) => void;
  isWorktreeSession: (session: SessionSummary, ws: Workspace | null) => boolean;
  resolveWorkspaceScanRoots: (workspacePath: string, sessionCwd?: string | null) => string[];
  vcsStatusByWorkspace: Map<string, WorkspaceVcsStatus>;
  vcsStatusBySession: Map<string, SessionVcsStatus>;
  refreshWorkspaceVcs: (workspaceId: string) => Promise<void>;
  refreshSessionVcs: (sessionId: string) => Promise<void>;
  clearSessionVcs: (sessionId: string) => void;
  sortWorkspaces: (list: Workspace[]) => Workspace[];
  listAllChatBindings: () => ChatBinding[];
  unbindSessionFromAllChatBridges: (sessionId: string) => void;
  getChatBridge: (platform: ChatPlatform) => ChatBindingController | undefined;
}
