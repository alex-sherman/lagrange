import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  errorMessage,
  isWildcardHost,
  toLoopbackHost,
  type ChatBinding,
  type ChatPlatform,
  type DaemonInfo,
  type GitFileSection,
  type LanInfo,
  type PromptPayload,
  type SessionSummary,
  type SessionVcsStatus,
  type Workspace,
  type WorkspaceVcsStatus,
  type WsClientMessage,
  type WsServerMessage,
} from "@lagrange/shared";
import type { ServerWebSocket } from "bun";
import {
  ensureAntigravityProject,
  getAntigravityProjectFoldersForPath,
  readAntigravityProjectOrder,
  renameAntigravityProject,
} from "./antigravity-index";
import {
  clearDaemonInfo,
  type DaemonConfig,
  formatPublicEndpoint,
  getLanAddresses,
  loadOrCreateToken,
  saveConfigPatch,
  writeDaemonInfo,
} from "./config";
import {
  createWorkspaceWorktree,
  getGitFileDiff,
  getWorkspaceGitRepos,
  getWorkspaceVcsStatus,
  invalidateRepoDiscoveryCache,
  listWorkspaceWorktrees,
} from "./git";
import {
  computeArtifactsEtag,
  getSessionArtifactsDir,
  isWithinDir,
  json,
  listSessionArtifactsOnDisk,
  STATIC_CONTENT_TYPES,
  staticResponse,
  tryServeMobileWebApp,
} from "./http-helpers";
import { logLine } from "./logger";
import { spawnDetachedProcess } from "./proc";
import { SessionManager } from "./session-manager";
import { Store } from "./store";
import { generateTitleForPrompt, toWorktreeSlug } from "./title-generator";
import { errorDetail, pathKey, truncateTitle } from "./utils";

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

function sessionOrNotFound(session: SessionSummary | null): Response {
  return session ? json({ session }) : json({ error: "Session not found" }, 404);
}

export function startDaemonServer(options: {
  dataDir: string;
  config: DaemonConfig;
  token?: string;
  chatBridges?: ChatBindingController[];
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

  const sessions = new SessionManager(store, options.config, broadcast, getDaemonConnection);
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

  const isAuthorized = (req: Request, url: URL): boolean => {
    const auth = req.headers.get("authorization");
    if (auth === `Bearer ${token}`) return true;
    return url.searchParams.get("token") === token;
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
        // /workspaces
        if (parts[0] === "workspaces" && parts.length === 1) {
          if (req.method === "GET") {
            return json({ workspaces: sortWorkspaces(store.listWorkspaces()) });
          }
          if (req.method === "POST") {
            const body = (await req.json()) as { path?: string; name?: string };
            if (!body.path) return json({ error: "path is required" }, 400);
            const workspace = store.upsertWorkspace(body.path, body.name);
            if (!options.config.mock) {
              ensureAntigravityProject(workspace.path, workspace.name);
            }
            broadcast({ type: "workspace_updated", workspace });
            return json({ workspace }, 201);
          }
        }

        // /workspaces/order
        if (parts[0] === "workspaces" && parts[1] === "order" && parts.length === 2 && req.method === "POST") {
          const body = (await req.json()) as { workspaceIds?: string[] };
          if (!Array.isArray(body.workspaceIds)) {
            return json({ error: "workspaceIds array is required" }, 400);
          }
          const current = sortWorkspaces(store.listWorkspaces());
          const byId = new Map(current.map((w) => [w.id, w]));
          const ordered: Workspace[] = [];
          const seen = new Set<string>();
          const pushUnique = (ws: Workspace | undefined) => {
            if (!ws) return;
            const key = pathKey(ws.path);
            if (seen.has(key)) return;
            seen.add(key);
            ordered.push(ws);
          };
          for (const id of body.workspaceIds) pushUnique(byId.get(id));
          // Preserve any workspaces not present in the submitted subset
          for (const ws of current) pushUnique(ws);

          const orderedPaths = ordered.map((w) => w.path);
          options.config.workspaceOrder = orderedPaths;
          saveConfigPatch(options.dataDir, { workspaceOrder: orderedPaths });
          broadcast({ type: "workspaces_reordered", workspaceIds: ordered.map((w) => w.id) });
          return json({ workspaces: ordered });
        }

        // /workspaces/vcs-status
        if (parts[0] === "workspaces" && parts[1] === "vcs-status" && parts.length === 2 && req.method === "GET") {
          const wsList = store.listWorkspaces();
          const wsById = new Map(wsList.map((w) => [w.id, w]));
          if (!options.config.mock) {
            for (const ws of wsList) {
              if (!vcsStatusByWorkspace.has(ws.id)) {
                void refreshWorkspaceVcs(ws.id);
              }
            }
            for (const s of store.listSessions()) {
              if (
                !s.archived &&
                !vcsStatusBySession.has(s.id) &&
                isWorktreeSession(s, wsById.get(s.workspaceId) ?? null)
              ) {
                void refreshSessionVcs(s.id);
              }
            }
          }
          return json({
            statuses: [...vcsStatusByWorkspace.values()],
            sessionStatuses: [...vcsStatusBySession.values()],
          });
        }

        // /workspaces/:id
        if (parts[0] === "workspaces" && parts.length === 2) {
          const workspaceId = parts[1]!;
          if (req.method === "DELETE") {
            const ws = store.getWorkspace(workspaceId);
            if (!ws) {
              return json({ error: "Workspace not found" }, 404);
            }
            // Close live handles and record deleted ACP IDs so deleted sessions don't re-sync
            for (const s of store.listSessions(workspaceId)) {
              unbindSessionFromAllChatBridges(s.id);
              sessions.deleteSession(s.id, true);
            }
            store.deleteWorkspace(workspaceId);
            invalidateRepoDiscoveryCache(resolveWorkspaceScanRoots(ws.path));
            vcsStatusByWorkspace.delete(workspaceId);
            broadcast({ type: "workspace_deleted", workspaceId });
            return json({ ok: true });
          }
        }

        // /workspaces/:id/rename
        if (
          parts[0] === "workspaces" &&
          parts[2] === "rename" &&
          parts.length === 3 &&
          req.method === "POST"
        ) {
          const body = (await req.json().catch(() => ({}))) as { name?: string };
          const name = body.name?.trim();
          if (!name) {
            return json({ error: "name is required" }, 400);
          }
          const updated = store.renameWorkspace(parts[1]!, name);
          if (!updated) {
            return json({ error: "Workspace not found" }, 404);
          }
          if (!options.config.mock) {
            renameAntigravityProject(updated.path, updated.name);
          }
          broadcast({ type: "workspace_updated", workspace: updated });
          return json({ workspace: updated });
        }

        // /workspaces/:id/worktrees
        if (
          parts[0] === "workspaces" &&
          parts[2] === "worktrees" &&
          parts.length === 3 &&
          req.method === "GET"
        ) {
          const workspace = store.getWorkspace(parts[1]!);
          if (!workspace) {
            return json({ error: "Workspace not found" }, 404);
          }
          const worktrees = await listWorkspaceWorktrees(workspace.path);
          return json({ worktrees });
        }

        // /workspaces/:id/git/repos
        if (parts[0] === "workspaces" && parts[2] === "git" && parts[3] === "repos" && req.method === "GET") {
          const workspace = store.getWorkspace(parts[1]!);
          if (!workspace) {
            return json({ error: "Workspace not found" }, 404);
          }
          const sessionId = url.searchParams.get("sessionId");
          const forceRefresh = url.searchParams.get("refresh") === "1";
          const uncommittedOnly = url.searchParams.get("uncommittedOnly") === "1";
          const session = sessionId ? store.getSession(sessionId) : null;
          const touched = session?.touchedFiles ?? [];
          const scanRoots = resolveWorkspaceScanRoots(workspace.path, session?.cwd);
          const repos = await getWorkspaceGitRepos(
            scanRoots,
            touched,
            options.config.scanDepth,
            forceRefresh,
            uncommittedOnly,
          );
          if (!options.config.mock) {
            if (session && isWorktreeSession(session, workspace)) {
              void refreshSessionVcs(session.id);
            } else {
              void refreshWorkspaceVcs(workspace.id);
            }
          }
          return json({ repos });
        }

        // /workspaces/:id/git/diff
        if (parts[0] === "workspaces" && parts[2] === "git" && parts[3] === "diff" && req.method === "GET") {
          const workspace = store.getWorkspace(parts[1]!);
          if (!workspace) return json({ error: "Workspace not found" }, 404);
          const repoPath = url.searchParams.get("repo");
          const filePath = url.searchParams.get("file");
          if (!repoPath || !filePath) return json({ error: "repo and file are required" }, 400);
          const section = (url.searchParams.get("section") ?? "unstaged") as GitFileSection;
          const oldPath = url.searchParams.get("oldPath") ?? undefined;
          const baseRev = url.searchParams.get("baseRev") ?? undefined;
          const diff = await getGitFileDiff(repoPath, filePath, section, oldPath, baseRev);
          return json({ diff });
        }

        // /acp/sessions
        if (parts[0] === "acp" && parts[1] === "sessions" && parts.length === 2 && req.method === "GET") {
          const workspaceId = url.searchParams.get("workspaceId");
          const ws = workspaceId ? store.getWorkspace(workspaceId) : store.listWorkspaces()[0];
          const cwd = ws?.path ?? process.cwd();
          const list = await sessions.listAcpSessions(cwd);
          return json({ sessions: list });
        }

        // /acp/sessions/sync
        if (parts[0] === "acp" && parts[1] === "sessions" && parts[2] === "sync" && req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as { workspaceId?: string };
          const synced = await sessions.syncAcpSessions(body.workspaceId);
          return json({ sessions: synced });
        }

        // /acp/sessions/import
        if (parts[0] === "acp" && parts[1] === "sessions" && parts[2] === "import" && req.method === "POST") {
          const body = (await req.json()) as {
            workspaceId?: string;
            acpSessionId?: string;
            title?: string;
            updatedAt?: string;
          };
          if (!body.workspaceId || !body.acpSessionId) {
            return json({ error: "workspaceId and acpSessionId are required" }, 400);
          }
          if (!store.getWorkspace(body.workspaceId)) {
            return json({ error: "Workspace not found" }, 404);
          }
          const session = await sessions.importAcpSession(
            body.workspaceId,
            body.acpSessionId,
            body.title || "Imported session",
            body.updatedAt,
          );
          return json({ session }, 201);
        }

        // /sessions
        if (parts[0] === "sessions" && parts.length === 1) {
          if (req.method === "GET") {
            const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
            return json({ sessions: sessions.listSessions(workspaceId) });
          }
          if (req.method === "POST") {
            const body = (await req.json()) as {
              workspaceId?: string | null;
              title?: string;
              lockTitle?: boolean;
              initialConfig?: Record<string, string>;
              cwd?: string | null;
              createWorktree?: boolean;
              promptText?: string;
            };
            let targetWorkspaceId = body.workspaceId ?? null;
            let targetWorkspace: Workspace | null = null;
            if (!targetWorkspaceId) {
              targetWorkspace = store.upsertWorkspace(os.homedir(), "General");
              broadcast({ type: "workspace_updated", workspace: targetWorkspace });
              targetWorkspaceId = targetWorkspace.id;
            } else {
              targetWorkspace = store.getWorkspace(targetWorkspaceId);
              if (!targetWorkspace) {
                return json({ error: "Workspace not found" }, 404);
              }
            }

            let sessionTitle = body.title;
            let sessionCwd = body.cwd ?? null;
            let createdWorktree = null;

            if (body.createWorktree && targetWorkspace) {
              const promptText = body.promptText?.trim() ?? "";
              const generated = promptText
                ? await generateTitleForPrompt({
                    agyPath: options.config.agyPath,
                    promptText,
                    mock: options.config.mock,
                  })
                : null;
              const fallbackLine = promptText.split(/\r?\n/)[0]?.trim() ?? "";
              const fallbackTitle = fallbackLine ? truncateTitle(fallbackLine) : undefined;
              const slug = generated?.slug ?? toWorktreeSlug(fallbackLine || "worktree");
              createdWorktree = await createWorkspaceWorktree(targetWorkspace.path, slug);
              sessionCwd = createdWorktree.path;
              if (!sessionTitle && (generated?.title || fallbackTitle)) {
                sessionTitle = generated?.title ?? fallbackTitle;
              }
            }

            const session = sessions.createSession(
              targetWorkspaceId,
              sessionTitle,
              body.initialConfig,
              sessionCwd,
              Boolean(body.lockTitle && sessionTitle?.trim()),
            );
            if (!options.config.mock && isWorktreeSession(session, targetWorkspace)) {
              void refreshSessionVcs(session.id);
            }
            return json(
              createdWorktree ? { session, worktree: createdWorktree } : { session },
              201,
            );
          }
        }

        // /sessions/:id
        if (parts[0] === "sessions" && parts.length === 2) {
          const sessionId = parts[1]!;
          if (req.method === "GET") {
            return sessionOrNotFound(sessions.getSession(sessionId));
          }
          if (req.method === "DELETE") {
            const ok = sessions.deleteSession(sessionId);
            if (ok) {
              unbindSessionFromAllChatBridges(sessionId);
              vcsStatusBySession.delete(sessionId);
              const timer = sessionVcsRefreshTimers.get(sessionId);
              if (timer) {
                clearTimeout(timer);
                sessionVcsRefreshTimers.delete(sessionId);
              }
            }
            return ok ? json({ ok: true }) : json({ error: "Session not found" }, 404);
          }
        }

        // /sessions/:id/artifacts
        if (
          parts[0] === "sessions" &&
          parts[2] === "artifacts" &&
          parts.length === 3 &&
          req.method === "GET"
        ) {
          const session = store.getSession(parts[1]!);
          if (!session) {
            return json({ error: "Session not found" }, 404);
          }
          const etag = session.acpSessionId
            ? computeArtifactsEtag(options.config.appDataDir, session.acpSessionId)
            : "empty";
          const clientEtag = url.searchParams.get("etag");
          if (clientEtag && clientEtag === etag) {
            return json({ unchanged: true, etag });
          }
          const artifacts = session.acpSessionId
            ? listSessionArtifactsOnDisk(options.config.appDataDir, session.acpSessionId)
            : [];
          return json({ artifacts, etag });
        }

        // /sessions/:id/artifacts/file?name=<filename-or-workspace-path>
        if (
          parts[0] === "sessions" &&
          parts[2] === "artifacts" &&
          parts[3] === "file" &&
          parts.length === 4 &&
          req.method === "GET"
        ) {
          const session = store.getSession(parts[1]!);
          if (!session) {
            return json({ error: "Session not found" }, 404);
          }
          const name = url.searchParams.get("name")?.trim();
          if (!name) {
            return json({ error: "name is required" }, 400);
          }
          const allowedRoots: string[] = [];
          if (session.acpSessionId) {
            allowedRoots.push(
              path.resolve(getSessionArtifactsDir(options.config.appDataDir, session.acpSessionId)),
            );
          }
          const workspace = store.getWorkspace(session.workspaceId);
          if (workspace) {
            for (const root of resolveWorkspaceScanRoots(workspace.path, session.cwd)) {
              allowedRoots.push(path.resolve(root));
            }
          }

          const normalizedName = name.replace(/^\/+([A-Za-z]:[\\/])/, "$1");
          let resolved: string | null = null;
          if (path.isAbsolute(normalizedName)) {
            const candidate = path.resolve(normalizedName);
            if (!allowedRoots.some((root) => isWithinDir(root, candidate))) {
              return json({ error: "Forbidden" }, 403);
            }
            if (existsSync(candidate)) {
              resolved = candidate;
            }
          } else {
            let allowedAny = false;
            for (const root of allowedRoots) {
              const candidate = path.resolve(root, normalizedName);
              if (!isWithinDir(root, candidate)) {
                continue;
              }
              allowedAny = true;
              if (existsSync(candidate)) {
                resolved = candidate;
                break;
              }
            }
            if (!allowedAny) {
              return json({ error: "Forbidden" }, 403);
            }
          }

          if (!resolved) {
            return json({ error: "Artifact file not found" }, 404);
          }
          const ext = path.extname(resolved).toLowerCase();
          return staticResponse(
            Bun.file(resolved),
            STATIC_CONTENT_TYPES[ext] ?? "application/octet-stream",
            { "Access-Control-Allow-Origin": "*" },
          );
        }

        // /sessions/:id/events
        if (parts[0] === "sessions" && parts[2] === "events" && req.method === "GET") {
          const sessionId = parts[1]!;
          const beforeParam = url.searchParams.get("before");
          const limitParam = url.searchParams.get("limit");
          if (beforeParam !== null || limitParam !== null) {
            const parsedBefore = beforeParam !== null ? Number(beforeParam) : undefined;
            const beforeSeq =
              parsedBefore !== undefined && Number.isFinite(parsedBefore) && parsedBefore > 0
                ? parsedBefore
                : undefined;
            const parsedLimit = limitParam !== null ? Number(limitParam) : 25;
            const limit =
              Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(200, parsedLimit) : 25;
            return json(store.listEventTail(sessionId, { beforeSeq, limit }));
          }
          const since = Number(url.searchParams.get("since") ?? "0") || 0;
          return json({ events: store.listEvents(sessionId, since), hasMore: false });
        }

        // /sessions/:id/prompt
        if (parts[0] === "sessions" && parts[2] === "prompt" && req.method === "POST") {
          const sessionId = parts[1]!;
          const body = (await req.json()) as PromptPayload;
          if (!body.text && (!body.attachments || body.attachments.length === 0)) {
            return json({ error: "Prompt text or attachment is required" }, 400);
          }
          const session = await sessions.sendPrompt(sessionId, body);
          return json({ session });
        }

        // /sessions/:id/cancel
        if (parts[0] === "sessions" && parts[2] === "cancel" && req.method === "POST") {
          await sessions.cancel(parts[1]!);
          return json({ ok: true });
        }

        // /sessions/:id/read
        if (parts[0] === "sessions" && parts[2] === "read" && req.method === "POST") {
          return sessionOrNotFound(sessions.markRead(parts[1]!));
        }

        // /sessions/:id/archive
        if (parts[0] === "sessions" && parts[2] === "archive" && req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as { archived?: boolean };
          return sessionOrNotFound(sessions.setArchived(parts[1]!, body.archived ?? true));
        }

        // /sessions/:id/rename
        if (parts[0] === "sessions" && parts[2] === "rename" && req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as { title?: string };
          const title = body.title?.trim();
          if (!title) {
            return json({ error: "title is required" }, 400);
          }
          return sessionOrNotFound(sessions.renameSession(parts[1]!, title));
        }

        // /sessions/:id/config
        if (parts[0] === "sessions" && parts[2] === "config" && req.method === "POST") {
          const body = (await req.json()) as { configId?: string; value?: string };
          if (!body.configId || body.value === undefined) {
            return json({ error: "configId and value are required" }, 400);
          }
          const configOptions = await sessions.setConfigOption(parts[1]!, body.configId, body.value);
          return json({ configOptions });
        }

        // /sessions/:id/permission
        if (parts[0] === "sessions" && parts[2] === "permission" && req.method === "POST") {
          const body = (await req.json()) as { requestId?: string; optionId?: string };
          if (!body.requestId || !body.optionId) {
            return json({ error: "requestId and optionId are required" }, 400);
          }
          const resolved = sessions.resolvePermission(parts[1]!, body.requestId, body.optionId);
          return resolved ? json({ ok: true }) : json({ error: "No matching pending approval" }, 404);
        }

        // /chat/bindings
        if (parts[0] === "chat" && parts[1] === "bindings" && parts.length === 2 && req.method === "GET") {
          return json({ bindings: listAllChatBindings() });
        }

        // /sessions/:id/chat/:platform/pause
        if (
          parts[0] === "sessions" &&
          parts[2] === "chat" &&
          (parts[3] === "discord" || parts[3] === "slack") &&
          parts[4] === "pause" &&
          parts.length === 5 &&
          req.method === "POST"
        ) {
          const entry = chatBridges.get(parts[3]);
          if (!entry) {
            return json({ error: `${parts[3]} bridge is not active` }, 404);
          }
          const body = (await req.json().catch(() => ({}))) as { paused?: boolean };
          const paused = body.paused ?? true;
          const ok = entry.controller.setSessionPaused(parts[1]!, paused);
          if (!ok) {
            return json({ error: `No ${parts[3]} binding for session` }, 404);
          }
          return json({ bindings: listAllChatBindings() });
        }

        // /sessions/:id/chat/:platform
        if (
          parts[0] === "sessions" &&
          parts[2] === "chat" &&
          (parts[3] === "discord" || parts[3] === "slack") &&
          parts.length === 4 &&
          req.method === "DELETE"
        ) {
          const entry = chatBridges.get(parts[3]);
          if (!entry) {
            return json({ error: `${parts[3]} bridge is not active` }, 404);
          }
          const ok = entry.controller.unbindSession(parts[1]!);
          if (!ok) {
            return json({ error: `No ${parts[3]} binding for session` }, 404);
          }
          return json({ ok: true, bindings: listAllChatBindings() });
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
