import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  errorMessage,
  type GitCommitSessionRef,
  type GitFileSection,
  type Workspace,
} from "@lagrange/shared";
import { updateAntigravityProjectFolders } from "../antigravity-index";
import { saveConfigPatch } from "../config";
import {
  abandonJjCommit,
  checkoutJjCommit,
  commitJjToMain,
  forgetJjWorkspace,
  getGitFileBlob,
  getGitFileDiff,
  getRepoLog,
  getWorkspaceGitRepos,
  invalidateRepoDiscoveryCache,
  listWorkspaceWorktrees,
  rebaseJjCommit,
} from "../git";
import { json } from "../http-helpers";
import { listProjectActionRuns, readProjectActions, resolveActionRoot, runProjectAction } from "../project-actions";
import { pathKey } from "../utils";
import type { RouteContext } from "./types";

const RASTER_IMAGE_MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/avif": ".avif",
};
const RASTER_IMAGE_EXT_TO_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
};
const ICON_IMAGE_MIME_TO_EXT: Record<string, string> = {
  ...RASTER_IMAGE_MIME_TO_EXT,
  "image/svg+xml": ".svg",
};
const ICON_IMAGE_EXT_TO_MIME: Record<string, string> = {
  ...RASTER_IMAGE_EXT_TO_MIME,
  ".svg": "image/svg+xml",
};

type WorkspaceImageKind = "backdrop" | "icon";

const WORKSPACE_IMAGE_CONFIG: Record<
  WorkspaceImageKind,
  {
    dirName: string;
    maxBytes: number;
    maxLabel: string;
    label: string;
    mimeToExt: Record<string, string>;
    extToMime: Record<string, string>;
    supportedLabel: string;
  }
> = {
  backdrop: {
    dirName: "backdrops",
    maxBytes: 15 * 1024 * 1024,
    maxLabel: "15 MB",
    label: "Backdrop",
    mimeToExt: RASTER_IMAGE_MIME_TO_EXT,
    extToMime: RASTER_IMAGE_EXT_TO_MIME,
    supportedLabel: "JPEG, PNG, WebP, or AVIF",
  },
  icon: {
    dirName: "icons",
    maxBytes: 5 * 1024 * 1024,
    maxLabel: "5 MB",
    label: "Icon",
    mimeToExt: ICON_IMAGE_MIME_TO_EXT,
    extToMime: ICON_IMAGE_EXT_TO_MIME,
    supportedLabel: "JPEG, PNG, WebP, AVIF, or SVG",
  },
};

function workspaceImageDir(dataDir: string, kind: WorkspaceImageKind): string {
  return path.join(dataDir, WORKSPACE_IMAGE_CONFIG[kind].dirName);
}

function findWorkspaceImageFile(
  dataDir: string,
  kind: WorkspaceImageKind,
  workspaceId: string,
): { filePath: string; mimeType: string } | null {
  const dir = workspaceImageDir(dataDir, kind);
  const safeId = path.basename(workspaceId);
  for (const [ext, mimeType] of Object.entries(WORKSPACE_IMAGE_CONFIG[kind].extToMime)) {
    const candidate = path.join(dir, `${safeId}${ext}`);
    if (existsSync(candidate)) {
      return { filePath: candidate, mimeType };
    }
  }
  return null;
}

function removeWorkspaceImageFiles(dataDir: string, kind: WorkspaceImageKind, workspaceId: string): void {
  const dir = workspaceImageDir(dataDir, kind);
  const safeId = path.basename(workspaceId);
  for (const ext of Object.keys(WORKSPACE_IMAGE_CONFIG[kind].extToMime)) {
    const candidate = path.join(dir, `${safeId}${ext}`);
    try {
      if (existsSync(candidate)) {
        unlinkSync(candidate);
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}

export async function handleWorkspaceRoutes(
  req: Request,
  url: URL,
  parts: string[],
  ctx: RouteContext,
): Promise<Response | null> {
  if (parts[0] !== "workspaces") {
    return null;
  }

  const { store, sessions, config, broadcast } = ctx;

  // /workspaces
  if (parts.length === 1) {
    if (req.method === "GET") {
      return json({ workspaces: ctx.sortWorkspaces(store.listWorkspaces()) });
    }
    if (req.method === "POST") {
      const body = (await req.json()) as { path?: string; name?: string };
      if (!body.path) {
        return json({ error: "path is required" }, 400);
      }
      let workspace = store.upsertWorkspace(body.path, body.name);
      if (workspace.archived) {
        workspace = store.setWorkspaceArchived(workspace.id, false) ?? workspace;
      }
      broadcast({ type: "workspace_updated", workspace });
      return json({ workspace }, 201);
    }
    return null;
  }

  // /workspaces/order
  if (parts[1] === "order" && parts.length === 2 && req.method === "POST") {
    const body = (await req.json()) as { workspaceIds?: string[] };
    if (!Array.isArray(body.workspaceIds)) {
      return json({ error: "workspaceIds array is required" }, 400);
    }
    const current = ctx.sortWorkspaces(store.listWorkspaces());
    const byId = new Map(current.map((w) => [w.id, w]));
    const ordered: Workspace[] = [];
    const seen = new Set<string>();
    const pushUnique = (ws: Workspace | undefined) => {
      if (!ws) {
        return;
      }
      const key = pathKey(ws.path);
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      ordered.push(ws);
    };
    for (const id of body.workspaceIds) {
      pushUnique(byId.get(id));
    }
    // Preserve any workspaces not present in the submitted subset
    for (const ws of current) {
      pushUnique(ws);
    }

    const orderedPaths = ordered.map((w) => w.path);
    config.workspaceOrder = orderedPaths;
    saveConfigPatch(ctx.dataDir, { workspaceOrder: orderedPaths });
    broadcast({ type: "workspaces_reordered", workspaceIds: ordered.map((w) => w.id) });
    return json({ workspaces: ordered });
  }

  // /workspaces/vcs-status
  if (parts[1] === "vcs-status" && parts.length === 2 && req.method === "GET") {
    ctx.warmVcsStatuses(true);
    return json({
      statuses: [...ctx.vcsStatusByWorkspace.values()],
      sessionStatuses: [...ctx.vcsStatusBySession.values()],
    });
  }

  const workspaceId = parts[1]!;
  const workspace = store.getWorkspace(workspaceId);
  if (!workspace) {
    return json({ error: "Workspace not found" }, 404);
  }

  // /workspaces/:id
  if (parts.length === 2 && req.method === "DELETE") {
    // Close live handles and record deleted ACP IDs so deleted sessions don't re-sync
    for (const s of store.listSessions(workspaceId)) {
      ctx.remote?.unbindSession(s.id);
      sessions.deleteSession(s.id, true);
    }
    store.deleteWorkspace(workspaceId);
    removeWorkspaceImageFiles(ctx.dataDir, "backdrop", workspaceId);
    removeWorkspaceImageFiles(ctx.dataDir, "icon", workspaceId);
    invalidateRepoDiscoveryCache(ctx.resolveWorkspaceScanRoots(workspace.path));
    ctx.vcsStatusByWorkspace.delete(workspaceId);
    broadcast({ type: "workspace_deleted", workspaceId });
    return json({ ok: true });
  }

  // /workspaces/:id/rename
  if (parts[2] === "rename" && parts.length === 3 && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { name?: string };
    const name = body.name?.trim();
    if (!name) {
      return json({ error: "name is required" }, 400);
    }
    const updated = store.renameWorkspace(workspaceId, name)!;
    broadcast({ type: "workspace_updated", workspace: updated });
    return json({ workspace: updated });
  }

  // /workspaces/:id/folders
  if (parts[2] === "folders" && parts.length === 3 && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { path?: string; folders?: unknown };
    const hasPath = typeof body.path === "string" && body.path.trim().length > 0;
    const hasFolders = Array.isArray(body.folders);
    if (!hasPath && !hasFolders) {
      return json({ error: "path or folders is required" }, 400);
    }

    const nextPath = hasPath ? path.resolve(body.path!.trim()) : workspace.path;
    if (!existsSync(nextPath) || !statSync(nextPath).isDirectory()) {
      return json({ error: `Directory does not exist: ${nextPath}` }, 400);
    }

    const oldPath = workspace.path;
    const oldRoots = ctx.resolveWorkspaceScanRoots(oldPath);

    let normalizedFolders: string[] | null = null;
    if (hasFolders) {
      const seen = new Set<string>([pathKey(nextPath)]);
      normalizedFolders = [nextPath];
      for (const item of body.folders as unknown[]) {
        if (typeof item !== "string" || !item.trim()) {
          continue;
        }
        const resolved = path.resolve(item.trim());
        if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
          return json({ error: `Directory does not exist: ${resolved}` }, 400);
        }
        const key = pathKey(resolved);
        if (!seen.has(key)) {
          seen.add(key);
          normalizedFolders.push(resolved);
        }
      }
    }

    let updated = workspace;
    const pathChanged = pathKey(nextPath) !== pathKey(oldPath);
    if (pathChanged) {
      try {
        updated = store.updateWorkspacePath(workspaceId, nextPath)!;
      } catch (err) {
        return json({ error: errorMessage(err) }, 409);
      }
      if (config.workspaceOrder.length > 0) {
        const oldKey = pathKey(oldPath);
        const nextOrder = config.workspaceOrder.map((p) => (pathKey(p) === oldKey ? updated.path : p));
        config.workspaceOrder = nextOrder;
        saveConfigPatch(ctx.dataDir, { workspaceOrder: nextOrder });
      }
    }

    if (!config.mock) {
      if (normalizedFolders) {
        updateAntigravityProjectFolders(oldPath, normalizedFolders);
      } else if (pathChanged) {
        const nextAgyFolders = [
          updated.path,
          ...oldRoots.filter((p) => pathKey(p) !== pathKey(oldPath) && pathKey(p) !== pathKey(updated.path)),
        ];
        updateAntigravityProjectFolders(oldPath, nextAgyFolders);
      }
    }

    const nextRoots = ctx.resolveWorkspaceScanRoots(updated.path);
    invalidateRepoDiscoveryCache([...oldRoots, ...nextRoots]);
    if (!config.mock) {
      void ctx.refreshWorkspaceVcs(workspaceId);
    }
    broadcast({ type: "workspace_updated", workspace: updated });
    return json({ workspace: updated, folders: nextRoots });
  }

  // /workspaces/:id/archive
  if (parts[2] === "archive" && parts.length === 3 && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { archived?: boolean };
    const archived = body.archived ?? true;
    const updated = store.setWorkspaceArchived(workspaceId, archived)!;
    broadcast({ type: "workspace_updated", workspace: updated });
    return json({ workspace: updated });
  }

  // /workspaces/:id/backdrop or /workspaces/:id/icon
  if ((parts[2] === "backdrop" || parts[2] === "icon") && parts.length === 3) {
    const kind: WorkspaceImageKind = parts[2];
    const imageCfg = WORKSPACE_IMAGE_CONFIG[kind];

    if (req.method === "GET") {
      const found = findWorkspaceImageFile(ctx.dataDir, kind, workspaceId);
      if (!found) {
        return json({ error: `${imageCfg.label} not found` }, 404);
      }
      const data = readFileSync(found.filePath);
      const headers: Record<string, string> = {
        "Content-Type": found.mimeType,
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Access-Control-Allow-Origin": "*",
      };
      if (found.mimeType === "image/svg+xml") {
        headers["Content-Security-Policy"] = "sandbox";
      }
      return new Response(new Uint8Array(data), { headers });
    }
    if (req.method === "PUT") {
      const body = (await req.json().catch(() => ({}))) as {
        mimeType?: string;
        data?: string;
        mask?: boolean;
      };
      const mime = body.mimeType?.trim().toLowerCase() ?? "";
      const ext = imageCfg.mimeToExt[mime];
      if (!ext) {
        return json({ error: `Unsupported image type (use ${imageCfg.supportedLabel})` }, 400);
      }
      if (typeof body.data !== "string" || !body.data.trim()) {
        return json({ error: "data (base64) is required" }, 400);
      }
      const bytes = Buffer.from(body.data, "base64");
      if (bytes.length === 0) {
        return json({ error: "Empty image data" }, 400);
      }
      if (bytes.length > imageCfg.maxBytes) {
        return json({ error: `${imageCfg.label} image exceeds ${imageCfg.maxLabel} limit` }, 413);
      }
      const dir = workspaceImageDir(ctx.dataDir, kind);
      mkdirSync(dir, { recursive: true });
      removeWorkspaceImageFiles(ctx.dataDir, kind, workspaceId);
      writeFileSync(path.join(dir, `${path.basename(workspaceId)}${ext}`), bytes);
      const iconMask =
        kind === "icon"
          ? typeof body.mask === "boolean"
            ? body.mask
            : mime === "image/svg+xml"
          : false;
      const updated = store.setWorkspaceImageUpdatedAt(workspaceId, kind, Date.now(), iconMask)!;
      broadcast({ type: "workspace_updated", workspace: updated });
      return json({ workspace: updated });
    }
    if (req.method === "DELETE") {
      removeWorkspaceImageFiles(ctx.dataDir, kind, workspaceId);
      const updated = store.setWorkspaceImageUpdatedAt(workspaceId, kind, null, false)!;
      broadcast({ type: "workspace_updated", workspace: updated });
      return json({ workspace: updated });
    }
    return null;
  }

  // /workspaces/:id/worktrees
  if (parts[2] === "worktrees" && parts.length === 3 && req.method === "GET") {
    const worktrees = await listWorkspaceWorktrees(workspace.path);
    return json({ worktrees });
  }

  // /workspaces/:id/actions
  if (parts[2] === "actions" && parts.length === 3 && req.method === "GET") {
    const sessionId = url.searchParams.get("sessionId");
    const session = sessionId ? store.getSession(sessionId) : null;
    const sessionCwd = session && session.workspaceId === workspace.id ? session.cwd : null;
    const actions = readProjectActions(resolveActionRoot(workspace.path, sessionCwd));
    const runs = listProjectActionRuns(workspace.id);
    return json({ actions, runs });
  }

  // /workspaces/:id/actions/run
  if (parts[2] === "actions" && parts[3] === "run" && parts.length === 4 && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { id?: string; sessionId?: string };
    const actionId = body.id?.trim();
    if (!actionId) {
      return json({ error: "id is required" }, 400);
    }
    const session = body.sessionId ? store.getSession(body.sessionId) : null;
    const sessionCwd = session && session.workspaceId === workspace.id ? session.cwd : null;
    const result = runProjectAction(workspace, actionId, broadcast, sessionCwd);
    if (!result.ok) {
      return json({ error: result.error }, result.status);
    }
    return json({ run: result.run }, 202);
  }

  // /workspaces/:id/git/repos
  if (parts[2] === "git" && parts[3] === "repos" && req.method === "GET") {
    const sessionId = url.searchParams.get("sessionId");
    const forceRefresh = url.searchParams.get("refresh") === "1";
    const uncommittedOnly = url.searchParams.get("uncommittedOnly") === "1";
    const rev = url.searchParams.get("rev") ?? undefined;
    const session = sessionId ? store.getSession(sessionId) : null;
    const touched = session?.touchedFiles ?? [];
    const scanRoots = ctx.resolveWorkspaceScanRoots(workspace.path, session?.cwd);
    const repos = await getWorkspaceGitRepos(
      scanRoots,
      touched,
      config.scanDepth,
      forceRefresh,
      uncommittedOnly,
      rev,
    );
    if (!config.mock) {
      if (session && ctx.isWorktreeSession(session, workspace)) {
        void ctx.refreshSessionVcs(session.id);
      } else {
        void ctx.refreshWorkspaceVcs(workspace.id);
      }
    }
    return json({ repos });
  }

  // /workspaces/:id/git/log
  if (parts[2] === "git" && parts[3] === "log" && req.method === "GET") {
    const repoPath = url.searchParams.get("repo") ?? workspace.path;
    const scope = url.searchParams.get("scope") === "history" ? "history" : "stack";
    const limit = Number(url.searchParams.get("limit") ?? "40");
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const result = await getRepoLog(repoPath, {
      scope,
      limit: Number.isFinite(limit) ? limit : 40,
      offset: Number.isFinite(offset) ? offset : 0,
    });
    if (result.vcs === "jj" && result.commits.some((c) => c.workingCopies?.length)) {
      const worktrees = await listWorkspaceWorktrees(repoPath);
      const pathByWsName = new Map<string, string>();
      for (const wt of worktrees) {
        if (!wt.isMain && wt.branch) {
          pathByWsName.set(wt.branch, pathKey(wt.path));
        }
      }
      const sessionsByCwd = new Map<string, ReturnType<typeof store.listSessions>>();
      for (const s of store.listSessions(workspace.id)) {
        if (!s.cwd) {
          continue;
        }
        const key = pathKey(s.cwd);
        const list = sessionsByCwd.get(key);
        if (list) {
          list.push(s);
        } else {
          sessionsByCwd.set(key, [s]);
        }
      }
      for (const commit of result.commits) {
        if (!commit.workingCopies?.length) {
          continue;
        }
        const matched: GitCommitSessionRef[] = [];
        for (const wsName of commit.workingCopies) {
          const wtPathKey = pathByWsName.get(wsName);
          if (!wtPathKey) {
            continue;
          }
          const list = sessionsByCwd.get(wtPathKey);
          if (!list?.length) {
            continue;
          }
          // Prefer non-archived sessions first.
          const sorted = [...list].sort((a, b) => Number(a.archived) - Number(b.archived));
          for (const s of sorted) {
            matched.push({
              sessionId: s.id,
              title: s.title,
              workspaceName: wsName,
              ...(s.archived ? { archived: true } : {}),
            });
          }
        }
        if (matched.length > 0) {
          commit.sessions = matched;
        }
      }
    }
    return json(result);
  }

  // /workspaces/:id/git/commit
  if (parts[2] === "git" && parts[3] === "commit" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { repo?: string; rev?: string };
    const repoPath = body.repo?.trim() || workspace.path;
    const result = await commitJjToMain(repoPath, body.rev);
    if (!result.ok) {
      return json({ error: result.error }, 409);
    }
    if (!config.mock) {
      void ctx.refreshWorkspaceVcs(workspace.id);
    }
    return json(result);
  }

  // /workspaces/:id/git/checkout
  if (parts[2] === "git" && parts[3] === "checkout" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { repo?: string; rev?: string };
    const repoPath = body.repo?.trim() || workspace.path;
    const rev = body.rev?.trim();
    if (!rev) {
      return json({ error: "rev is required" }, 400);
    }
    const result = await checkoutJjCommit(repoPath, rev);
    if (!result.ok) {
      return json({ error: result.error }, 409);
    }
    if (!config.mock) {
      void ctx.refreshWorkspaceVcs(workspace.id);
    }
    return json(result);
  }

  // /workspaces/:id/git/rebase
  if (parts[2] === "git" && parts[3] === "rebase" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as {
      repo?: string;
      sourceRev?: string;
      destRev?: string;
    };
    const repoPath = body.repo?.trim() || workspace.path;
    const sourceRev = body.sourceRev?.trim();
    const destRev = body.destRev?.trim();
    if (!sourceRev || !destRev) {
      return json({ error: "sourceRev and destRev are required" }, 400);
    }
    const result = await rebaseJjCommit(repoPath, sourceRev, destRev);
    if (!result.ok) {
      return json({ error: result.error }, 409);
    }
    if (!config.mock) {
      void ctx.refreshWorkspaceVcs(workspace.id);
    }
    return json(result);
  }

  // /workspaces/:id/git/abandon
  if (parts[2] === "git" && parts[3] === "abandon" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { repo?: string; rev?: string };
    const repoPath = body.repo?.trim() || workspace.path;
    const rev = body.rev?.trim();
    if (!rev) {
      return json({ error: "rev is required" }, 400);
    }
    const result = await abandonJjCommit(repoPath, rev);
    if (!result.ok) {
      return json({ error: result.error }, 409);
    }
    if (!config.mock) {
      void ctx.refreshWorkspaceVcs(workspace.id);
    }
    return json(result);
  }

  // /workspaces/:id/git/forget-workspace
  if (parts[2] === "git" && parts[3] === "forget-workspace" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as {
      repo?: string;
      workspaceName?: string;
    };
    const repoPath = body.repo?.trim() || workspace.path;
    const workspaceName = body.workspaceName?.trim();
    if (!workspaceName) {
      return json({ error: "workspaceName is required" }, 400);
    }
    const result = await forgetJjWorkspace(repoPath, workspaceName);
    if (!result.ok) {
      return json({ error: result.error }, 409);
    }
    if (!config.mock) {
      void ctx.refreshWorkspaceVcs(workspace.id);
    }
    return json(result);
  }

  // /workspaces/:id/git/file-blob
  if (parts[2] === "git" && parts[3] === "file-blob" && req.method === "GET") {
    const repoPath = url.searchParams.get("repo");
    const filePath = url.searchParams.get("file");
    const side = url.searchParams.get("side") === "before" ? "before" : "after";
    if (!repoPath || !filePath) {
      return json({ error: "repo and file are required" }, 400);
    }
    const section = (url.searchParams.get("section") ?? "unstaged") as GitFileSection;
    const oldPath = url.searchParams.get("oldPath") ?? undefined;
    const baseRev = url.searchParams.get("baseRev") ?? undefined;
    const rev = url.searchParams.get("rev") ?? undefined;
    const result = await getGitFileBlob(repoPath, filePath, side, section, oldPath, baseRev, rev);
    if (!result.ok) {
      return json({ error: result.error }, result.status);
    }
    return new Response(new Uint8Array(result.data), {
      headers: {
        "Content-Type": result.mimeType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  // /workspaces/:id/git/diff
  if (parts[2] === "git" && parts[3] === "diff" && req.method === "GET") {
    const repoPath = url.searchParams.get("repo");
    const filePath = url.searchParams.get("file");
    if (!repoPath || !filePath) {
      return json({ error: "repo and file are required" }, 400);
    }
    const section = (url.searchParams.get("section") ?? "unstaged") as GitFileSection;
    const oldPath = url.searchParams.get("oldPath") ?? undefined;
    const baseRev = url.searchParams.get("baseRev") ?? undefined;
    const rev = url.searchParams.get("rev") ?? undefined;
    const diff = await getGitFileDiff(repoPath, filePath, section, oldPath, baseRev, rev);
    return json({ diff });
  }

  return null;
}
