import { existsSync } from "node:fs";
import path from "node:path";
import {
  errorMessage,
  isWildcardHost,
  toLoopbackHost,
  type ChatBinding,
  type ChatPlatform,
  type DaemonInfo,
  type LanInfo,
  type SessionSummary,
  type SessionVcsStatus,
  type Workspace,
  type WorkspaceVcsStatus,
  type WsClientMessage,
  type WsServerMessage,
} from "@lagrange/shared";
import type { ServerWebSocket } from "bun";
import {
  getAntigravityProjectFoldersForPath,
  readAntigravityProjectOrder,
} from "./antigravity-index";
import {
  clearDaemonInfo,
  type DaemonConfig,
  formatPublicEndpoint,
  getLanAddresses,
  loadOrCreateToken,
  writeDaemonInfo,
} from "./config";
import { getWorkspaceVcsStatus } from "./git";
import { json, tryServeMobileWebApp } from "./http-helpers";
import { logLine } from "./logger";
import { spawnDetachedProcess } from "./proc";
import { handleChatRoutes } from "./routes/chat";
import { handleConfigRoutes } from "./routes/config";
import { handleSessionRoutes } from "./routes/sessions";
import type { RouteContext } from "./routes/types";
import { handleWorkspaceRoutes } from "./routes/workspaces";
import { SessionManager } from "./session-manager";
import { Store } from "./store";
import { errorDetail, pathKey } from "./utils";

interface WsClientData {
  subscriptions: Set<string>;
}

export interface ChatBindingController {
  readonly platform: ChatPlatform;
  listBindings(): ChatBinding[];
  setSessionPaused(sessionId: string, paused: boolean): boolean;
  unbindSession(sessionId: string): boolean;
  onBindingsChanged(listener: (bindings: ChatBinding[]) => void): () => void;
}

export interface RunningDaemon {
  info: DaemonInfo;
  stop: () => void;
  registerChatBridge: (controller: ChatBindingController) => () => void;
}

export function startDaemonServer(options: {
  dataDir: string;
  config: DaemonConfig;
  token?: string;
  chatBridges?: ChatBindingController[];
  onRequestRestart?: () => void;
}): RunningDaemon {
  const token = options.token || loadOrCreateToken(options.dataDir);
  const store = new Store(path.join(options.dataDir, "lagrange.sqlite"));
  const clients = new Set<ServerWebSocket<WsClientData>>();

  const sendRaw = (ws: ServerWebSocket<WsClientData>, raw: string) => {
    try {
      ws.send(raw);
    } catch {
      clients.delete(ws);
    }
  };

  const sendWs = (ws: ServerWebSocket<WsClientData>, msg: WsServerMessage) => {
    sendRaw(ws, JSON.stringify(msg));
  };

  const vcsStatusByWorkspace = new Map<string, WorkspaceVcsStatus>();
  const vcsRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const vcsStatusBySession = new Map<string, SessionVcsStatus>();
  const sessionVcsRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const isWorktreeSession = (session: SessionSummary, ws: Workspace | null): boolean =>
    Boolean(session.cwd && ws && pathKey(session.cwd) !== pathKey(ws.path) && existsSync(session.cwd));

  const resolveWorkspaceScanRoots = (
    workspacePath: string,
    sessionCwd?: string | null,
  ): string[] => {
    const primaryRoot = sessionCwd && existsSync(sessionCwd) ? sessionCwd : workspacePath;
    if (options.config.mock) {
      return [primaryRoot];
    }
    const wsKey = pathKey(workspacePath);
    const extra = getAntigravityProjectFoldersForPath(workspacePath).filter(
      (p) => pathKey(p) !== wsKey,
    );
    return [primaryRoot, ...extra];
  };

  const refreshWorkspaceVcs = async (workspaceId: string): Promise<void> => {
    const ws = store.getWorkspace(workspaceId);
    if (!ws || ws.name === "General" || !existsSync(ws.path)) {
      return;
    }
    try {
      const scanRoots = resolveWorkspaceScanRoots(ws.path);
      const next = await getWorkspaceVcsStatus(ws.id, scanRoots, options.config.scanDepth);
      const prev = vcsStatusByWorkspace.get(ws.id);
      vcsStatusByWorkspace.set(ws.id, next);
      if (
        !prev ||
        prev.hasUncommitted !== next.hasUncommitted ||
        prev.hasUnpushed !== next.hasUnpushed
      ) {
        broadcast({ type: "workspace_vcs_updated", status: next });
      }
    } catch {
      // Ignore VCS status probe errors
    }
  };

  const scheduleWorkspaceVcsRefresh = (workspaceId: string, delayMs = 800): void => {
    const existing = vcsRefreshTimers.get(workspaceId);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      vcsRefreshTimers.delete(workspaceId);
      void refreshWorkspaceVcs(workspaceId);
    }, delayMs);
    vcsRefreshTimers.set(workspaceId, timer);
  };

  const refreshSessionVcs = async (sessionId: string): Promise<void> => {
    const session = store.getSession(sessionId);
    const ws = session ? store.getWorkspace(session.workspaceId) : null;
    if (!session || session.archived || !isWorktreeSession(session, ws)) {
      vcsStatusBySession.delete(sessionId);
      return;
    }
    try {
      const probed = await getWorkspaceVcsStatus(
        session.workspaceId,
        [session.cwd!],
        options.config.scanDepth,
      );
      const next: SessionVcsStatus = {
        sessionId,
        hasUncommitted: probed.hasUncommitted,
        hasUnpushed: probed.hasUnpushed,
      };
      const prev = vcsStatusBySession.get(sessionId);
      vcsStatusBySession.set(sessionId, next);
      if (
        !prev ||
        prev.hasUncommitted !== next.hasUncommitted ||
        prev.hasUnpushed !== next.hasUnpushed
      ) {
        broadcast({ type: "session_vcs_updated", status: next });
      }
    } catch {
      // Ignore VCS status probe errors
    }
  };

  const scheduleSessionVcsRefresh = (sessionId: string, delayMs = 800): void => {
    const existing = sessionVcsRefreshTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      sessionVcsRefreshTimers.delete(sessionId);
      void refreshSessionVcs(sessionId);
    }, delayMs);
    sessionVcsRefreshTimers.set(sessionId, timer);
  };

  let pendingRestart = false;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;

  const maybeTriggerRestart = () => {
    if (!pendingRestart || restartTimer) {
      return;
    }
    if (sessions.listActiveSessions().length > 0) {
      return;
    }
    pendingRestart = false;
    logLine("INFO", "All conversations idle — triggering scheduled daemon restart");
    restartTimer = setTimeout(() => {
      restartTimer = null;
      options.onRequestRestart?.();
    }, 150);
  };

  const broadcast = (msg: WsServerMessage, sessionId?: string) => {
    const raw = JSON.stringify(msg);
    for (const ws of clients) {
      if (sessionId && !ws.data.subscriptions.has(sessionId)) continue;
      sendRaw(ws, raw);
    }
    if (msg.type === "git_dirty") {
      scheduleWorkspaceVcsRefresh(msg.workspaceId);
      if (msg.sessionId) {
        const s = store.getSession(msg.sessionId);
        const ws = s ? store.getWorkspace(s.workspaceId) : null;
        if (s && isWorktreeSession(s, ws)) {
          scheduleSessionVcsRefresh(msg.sessionId);
        }
      }
    }
  };

  let boundPort = options.config.port;
  const getDaemonConnection = () => ({
    url: `http://${toLoopbackHost(options.config.host)}:${boundPort}`,
    token,
  });

  const sessions = new SessionManager(store, options.config, broadcast, getDaemonConnection, {
    onSessionIdle: maybeTriggerRestart,
  });
  sessions.syncFromAntigravityIndex();

  const chatBridges = new Map<ChatPlatform, { controller: ChatBindingController; unsub: () => void }>();
  const listAllChatBindings = (): ChatBinding[] => {
    const all: ChatBinding[] = [];
    for (const entry of chatBridges.values()) {
      all.push(...entry.controller.listBindings());
    }
    return all;
  };
  const broadcastChatBindings = () => {
    if (clients.size > 0) {
      broadcast({ type: "chat_bindings_updated", bindings: listAllChatBindings() });
    }
  };
  const registerChatBridge = (controller: ChatBindingController): (() => void) => {
    const prev = chatBridges.get(controller.platform);
    prev?.unsub();
    const unsub = controller.onBindingsChanged(() => {
      broadcastChatBindings();
    });
    chatBridges.set(controller.platform, { controller, unsub });
    broadcastChatBindings();
    return () => {
      const current = chatBridges.get(controller.platform);
      if (current?.controller === controller) {
        current.unsub();
        chatBridges.delete(controller.platform);
        broadcastChatBindings();
      }
    };
  };
  const unbindSessionFromAllChatBridges = (sessionId: string) => {
    for (const entry of chatBridges.values()) {
      entry.controller.unbindSession(sessionId);
    }
  };
  for (const bridge of options.chatBridges ?? []) {
    registerChatBridge(bridge);
  }

  // Warm repo discovery cache and initial VCS status indicators on startup
  if (!options.config.mock) {
    const wsById = new Map(store.listWorkspaces().map((w) => [w.id, w]));
    for (const ws of wsById.values()) {
      void refreshWorkspaceVcs(ws.id);
    }
    for (const s of store.listSessions()) {
      if (!s.archived && isWorktreeSession(s, wsById.get(s.workspaceId) ?? null)) {
        void refreshSessionVcs(s.id);
      }
    }
  }

  const sortWorkspaces = (list: Workspace[]): Workspace[] => {
    const orderSource =
      options.config.workspaceOrder.length > 0
        ? options.config.workspaceOrder
        : options.config.mock
          ? []
          : readAntigravityProjectOrder();
    const rank = new Map<string, number>();
    orderSource.forEach((p, idx) => rank.set(pathKey(p), idx));

    return [...list].sort((a, b) => {
      const aRank = rank.get(pathKey(a.path));
      const bRank = rank.get(pathKey(b.path));
      if (aRank !== undefined && bRank !== undefined) return aRank - bRank;
      if (aRank !== undefined) return -1;
      if (bRank !== undefined) return 1;
      if (a.name === "General" && b.name !== "General") return 1;
      if (b.name === "General" && a.name !== "General") return -1;
      return a.name.localeCompare(b.name);
    });
  };

  // Lightweight 3s sync: pick up new/updated Antigravity conversations (only when DB changed)
  // and live-tail transcript.jsonl for currently viewed sessions.
  const externalSyncTimer = setInterval(() => {
    sessions.syncFromAntigravityIndexIfChanged();
    const activeIds = new Set<string>();
    for (const ws of clients) {
      for (const sid of ws.data.subscriptions) {
        activeIds.add(sid);
      }
    }
    for (const sid of activeIds) {
      sessions.ensureHydrated(sid);
    }
  }, 3000);

  const clearSessionVcs = (sessionId: string): void => {
    vcsStatusBySession.delete(sessionId);
    const timer = sessionVcsRefreshTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      sessionVcsRefreshTimers.delete(sessionId);
    }
  };

  const isAuthorized = (req: Request, url: URL): boolean => {
    const auth = req.headers.get("authorization");
    if (auth === `Bearer ${token}`) return true;
    return url.searchParams.get("token") === token;
  };

  const routeCtx: RouteContext = {
    dataDir: options.dataDir,
    config: options.config,
    store,
    sessions,
    broadcast,
    isWorktreeSession,
    resolveWorkspaceScanRoots,
    vcsStatusByWorkspace,
    vcsStatusBySession,
    refreshWorkspaceVcs,
    refreshSessionVcs,
    clearSessionVcs,
    sortWorkspaces,
    listAllChatBindings,
    unbindSessionFromAllChatBridges,
    getChatBridge: (platform) => chatBridges.get(platform)?.controller,
  };

  const server = Bun.serve<WsClientData>({
    hostname: options.config.host,
    port: options.config.port,
    idleTimeout: 120,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (req.method === "OPTIONS") return json({ ok: true });

      if (url.pathname === "/health") {
        return json({ ok: true, pid: process.pid, mock: options.config.mock });
      }

      const mobileRes = await tryServeMobileWebApp(req, url, token);
      if (mobileRes) {
        return mobileRes;
      }

      if (!isAuthorized(req, url)) {
        return json({ error: "Unauthorized" }, 401);
      }

      if (url.pathname === "/lan-info" && req.method === "GET") {
        const port = server.port ?? options.config.port;
        const bindHost = options.config.host;
        const lanEnabled = bindHost !== "127.0.0.1" && bindHost !== "localhost";
        const detected = isWildcardHost(bindHost)
          ? getLanAddresses().map((ip) => `http://${ip}:${port}`)
          : [`http://${bindHost}:${port}`];
        const publicUrl = options.config.publicHost
          ? formatPublicEndpoint(options.config.publicHost, port)
          : null;
        const urls = publicUrl
          ? [publicUrl, ...detected.filter((u) => u !== publicUrl)]
          : detected;
        const lanInfo: LanInfo = {
          bindHost,
          port,
          lanEnabled: lanEnabled || Boolean(publicUrl),
          urls,
          token,
        };
        return json(lanInfo);
      }

      if (url.pathname === "/ws") {
        const upgraded = srv.upgrade(req, { data: { subscriptions: new Set<string>() } });
        return upgraded ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
      }

      const parts = url.pathname.split("/").filter(Boolean);

      try {
        const routeRes =
          (await handleConfigRoutes(req, url, parts, routeCtx)) ??
          (await handleWorkspaceRoutes(req, url, parts, routeCtx)) ??
          (await handleChatRoutes(req, url, parts, routeCtx)) ??
          (await handleSessionRoutes(req, url, parts, routeCtx));
        if (routeRes) {
          return routeRes;
        }

        // /daemon/restart — schedule a graceful restart once all active turns become idle
        if (parts[0] === "daemon" && parts[1] === "restart" && parts.length === 2 && req.method === "POST") {
          const active = sessions.listActiveSessions();
          pendingRestart = true;
          logLine(
            "INFO",
            `Daemon restart scheduled (${active.length} active ${active.length === 1 ? "session" : "sessions"})`,
          );
          if (active.length === 0) {
            maybeTriggerRestart();
          }
          return json({
            scheduled: true,
            immediate: active.length === 0,
            activeSessions: active.map((s) => ({ id: s.id, title: s.title, status: s.status })),
          });
        }

        // /process/spawn — launch a detached process outside agy acp's lifetime
        if (parts[0] === "process" && parts[1] === "spawn" && parts.length === 2 && req.method === "POST") {
          const body = (await req.json()) as {
            command?: string;
            args?: unknown;
            cwd?: string;
            env?: unknown;
            hideWindow?: boolean;
          };
          const command = typeof body.command === "string" ? body.command.trim() : "";
          if (!command) {
            return json({ error: "command is required" }, 400);
          }
          const args = Array.isArray(body.args)
            ? body.args.filter((a): a is string => typeof a === "string")
            : [];
          let env: Record<string, string> | undefined;
          if (body.env && typeof body.env === "object" && !Array.isArray(body.env)) {
            env = {};
            for (const [k, v] of Object.entries(body.env as Record<string, unknown>)) {
              if (typeof v === "string") {
                env[k] = v;
              }
            }
          }
          const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : undefined;
          const result = await spawnDetachedProcess(command, args, {
            cwd,
            env,
            hideWindow: Boolean(body.hideWindow),
          });
          return json(result, 201);
        }

        return json({ error: "Not found" }, 404);
      } catch (err) {
        logLine("ERROR", `HTTP ${req.method} ${url.pathname} failed: ${errorDetail(err)}`);
        return json({ error: errorMessage(err) }, 500);
      }
    },
    websocket: {
      open(ws) {
        clients.add(ws);
      },
      close(ws) {
        clients.delete(ws);
      },
      message(ws, raw) {
        let msg: WsClientMessage;
        try {
          msg = JSON.parse(String(raw)) as WsClientMessage;
        } catch {
          return;
        }
        if (msg.type === "ping") {
          sendWs(ws, { type: "pong" });
        } else if (msg.type === "subscribe_session") {
          ws.data.subscriptions.add(msg.sessionId);
          const currentSession = sessions.getSession(msg.sessionId);
          if (currentSession) {
            sendWs(ws, { type: "session_updated", session: currentSession });
          }
          const sinceSeq = msg.sinceSeq ?? 0;
          if (sinceSeq === 0 && msg.limit && msg.limit > 0) {
            const page = store.listEventTail(msg.sessionId, {
              limit: Math.min(200, msg.limit),
            });
            if (page.events.length > 0) {
              sendWs(ws, {
                type: "session_events",
                sessionId: msg.sessionId,
                events: page.events,
                replace: true,
                hasMore: page.hasMore,
              });
            }
          } else {
            const missed = store.listEvents(msg.sessionId, sinceSeq);
            if (missed.length > 0) {
              sendWs(ws, { type: "session_events", sessionId: msg.sessionId, events: missed });
            }
          }
          sessions.ensureHydrated(msg.sessionId);
        } else if (msg.type === "unsubscribe_session") {
          ws.data.subscriptions.delete(msg.sessionId);
        }
      },
    },
  });

  boundPort = server.port ?? options.config.port;

  const info: DaemonInfo = {
    host: options.config.host,
    port: boundPort,
    token,
    pid: process.pid,
    mock: options.config.mock,
  };
  writeDaemonInfo(options.dataDir, info);

  const stop = () => {
    pendingRestart = false;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    for (const entry of chatBridges.values()) {
      entry.unsub();
    }
    chatBridges.clear();
    clearInterval(externalSyncTimer);
    for (const timer of vcsRefreshTimers.values()) {
      clearTimeout(timer);
    }
    vcsRefreshTimers.clear();
    for (const timer of sessionVcsRefreshTimers.values()) {
      clearTimeout(timer);
    }
    sessionVcsRefreshTimers.clear();
    sessions.closeAll();
    server.stop(true);
    store.close();
    clearDaemonInfo(options.dataDir);
  };

  return { info, stop, registerChatBridge };
}
