import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PromptPayload, SessionSummary, Workspace } from "@lagrange/shared";
import { createWorkspaceWorktree, removeWorkspaceWorktree } from "../git";
import {
  computeArtifactsEtag,
  getSessionArtifactsDir,
  isWithinDir,
  json,
  listSessionArtifactsOnDisk,
  STATIC_CONTENT_TYPES,
  staticResponse,
} from "../http-helpers";
import { serveThreeMfAsGlb } from "../three-mf-to-glb";
import { generateTitleForPrompt, toWorktreeSlug } from "../title-generator";
import { truncateTitle } from "../utils";
import { handleSessionShareRoutes, resolveArtifactInBrain } from "./shares";
import type { RouteContext } from "./types";

function sessionOrNotFound(session: SessionSummary | null): Response {
  return session ? json({ session }) : json({ error: "Session not found" }, 404);
}

export async function handleSessionRoutes(
  req: Request,
  url: URL,
  parts: string[],
  ctx: RouteContext,
): Promise<Response | null> {
  const { store, sessions, config, broadcast } = ctx;

  // /acp/sessions*
  if (parts[0] === "acp" && parts[1] === "sessions") {
    if (parts.length === 2 && req.method === "GET") {
      const workspaceId = url.searchParams.get("workspaceId");
      const ws = workspaceId ? store.getWorkspace(workspaceId) : store.listWorkspaces()[0];
      const cwd = ws?.path ?? process.cwd();
      const list = await sessions.listAcpSessions(cwd);
      return json({ sessions: list });
    }
    if (parts[2] === "sync" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { workspaceId?: string };
      const synced = await sessions.syncAcpSessions(body.workspaceId);
      return json({ sessions: synced });
    }
    if (parts[2] === "import" && req.method === "POST") {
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
    return null;
  }

  if (parts[0] !== "sessions") {
    return null;
  }

  // /sessions
  if (parts.length === 1) {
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
        forkFromSessionId?: string;
        copyArtifacts?: boolean;
      };
      let targetWorkspace: Workspace;
      if (!body.workspaceId) {
        targetWorkspace = store.upsertWorkspace(os.homedir(), "General");
        broadcast({ type: "workspace_updated", workspace: targetWorkspace });
      } else {
        const found = store.getWorkspace(body.workspaceId);
        if (!found) {
          return json({ error: "Workspace not found" }, 404);
        }
        targetWorkspace = found;
      }

      const createWorktree = Boolean(body.createWorktree);
      const promptText = body.promptText?.trim() ?? "";
      const fallbackLine = promptText.split(/\r?\n/)[0]?.trim() ?? "";
      const explicitTitle = body.title?.trim() ?? "";
      const sessionTitle =
        explicitTitle || (createWorktree && fallbackLine ? truncateTitle(fallbackLine) : body.title);
      const lockTitle = Boolean(body.lockTitle && explicitTitle);
      const copyArtifacts = Boolean(body.copyArtifacts);

      const forkSource = body.forkFromSessionId ? store.getSession(body.forkFromSessionId) : null;
      if (body.forkFromSessionId && !forkSource) {
        return json({ error: "Source session not found" }, 404);
      }

      const initialCwd = createWorktree
        ? null
        : (body.cwd ?? (forkSource?.workspaceId === targetWorkspace.id ? forkSource.cwd : null));
      let session = forkSource
        ? await sessions.forkSession(forkSource.id, {
            workspaceId: targetWorkspace.id,
            title: sessionTitle,
            initialConfig: body.initialConfig,
            cwd: initialCwd,
            lockTitle,
            copyArtifacts,
            deferSpawn: createWorktree,
          })
        : sessions.createSession(
            targetWorkspace.id,
            sessionTitle,
            body.initialConfig,
            initialCwd,
            lockTitle,
          );
      if (!session) {
        return json({ error: "Source session not found" }, 404);
      }

      if (createWorktree) {
        const createdId = session.id;
        session =
          sessions.runSetup(createdId, "Creating workspace...", async () => {
            const generated = promptText
              ? await generateTitleForPrompt({
                  agyPath: config.agyPath,
                  promptText,
                  mock: config.mock,
                })
              : null;
            const slug = generated?.slug ?? toWorktreeSlug(fallbackLine || "worktree");
            const createdWorktree = await createWorkspaceWorktree(targetWorkspace.path, slug);
            if (!store.getSession(createdId)) {
              void removeWorkspaceWorktree(targetWorkspace.path, createdWorktree.path).catch(
                () => {},
              );
              return;
            }
            const shouldUpdateTitle = Boolean(
              generated?.title && !explicitTitle && !store.isTitleLocked(createdId),
            );
            sessions.patchSession(createdId, {
              cwd: createdWorktree.path,
              ...(shouldUpdateTitle ? { title: generated!.title, lockTitle: true } : {}),
            });
            if (forkSource) {
              await sessions.spawnForkedHandle(
                createdId,
                forkSource.id,
                forkSource.acpSessionId,
                copyArtifacts,
              );
            }
            if (!config.mock) {
              void ctx.refreshSessionVcs(createdId);
            }
          }) ?? session;
      } else if (!config.mock && ctx.isWorktreeSession(session, targetWorkspace)) {
        void ctx.refreshSessionVcs(session.id);
      }
      return json({ session }, 201);
    }
    return null;
  }

  // /sessions/search?q=<query>&limit=<n>
  if (parts.length === 2 && parts[1] === "search" && req.method === "GET") {
    const q = url.searchParams.get("q") ?? "";
    const parsedLimit = Number(url.searchParams.get("limit") ?? "20");
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(50, parsedLimit) : 20;
    return json({ matches: store.searchSessionMessages(q, limit) });
  }

  // /sessions/pinned-order
  if (parts.length === 2 && parts[1] === "pinned-order" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { sessionIds?: unknown };
    if (!Array.isArray(body.sessionIds)) {
      return json({ error: "sessionIds array is required" }, 400);
    }
    const ids = body.sessionIds.filter((id): id is string => typeof id === "string");
    return json({ sessions: sessions.reorderPinnedSessions(ids) });
  }

  const sessionId = parts[1]!;

  // /sessions/:id
  if (parts.length === 2) {
    if (req.method === "GET") {
      return sessionOrNotFound(sessions.getSession(sessionId));
    }
    if (req.method === "DELETE") {
      const ok = sessions.deleteSession(sessionId);
      if (ok) {
        ctx.remote?.unbindSession(sessionId);
        ctx.clearSessionVcs(sessionId);
      }
      return ok ? json({ ok: true }) : json({ error: "Session not found" }, 404);
    }
    return null;
  }

  // /sessions/:id/artifacts
  if (parts[2] === "artifacts" && parts.length === 3 && req.method === "GET") {
    const session = store.getSession(sessionId);
    if (!session) {
      return json({ error: "Session not found" }, 404);
    }
    const titles = store.getArtifactTitles(sessionId);
    const baseEtag = session.acpSessionId
      ? computeArtifactsEtag(config.appDataDir, session.acpSessionId)
      : "empty";
    const titlesSig = [...titles.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("|");
    const etag = titlesSig ? `${baseEtag}#${titlesSig}` : baseEtag;
    const clientEtag = url.searchParams.get("etag");
    if (clientEtag && clientEtag === etag) {
      return json({ unchanged: true, etag });
    }
    const artifacts = session.acpSessionId
      ? listSessionArtifactsOnDisk(config.appDataDir, session.acpSessionId).map((art) => {
          const customTitle = titles.get(art.name);
          return customTitle ? { ...art, title: customTitle } : art;
        })
      : [];
    return json({ artifacts, etag });
  }

  // POST /sessions/:id/artifacts/title
  if (parts[2] === "artifacts" && parts[3] === "title" && parts.length === 4 && req.method === "POST") {
    const session = store.getSession(sessionId);
    if (!session) {
      return json({ error: "Session not found" }, 404);
    }
    if (!session.acpSessionId) {
      return json({ error: "Session has no artifacts directory" }, 404);
    }
    const body = (await req.json().catch(() => ({}))) as { name?: unknown; title?: unknown };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      return json({ error: "name is required" }, 400);
    }
    if (typeof body.title !== "string") {
      return json({ error: "title must be a string" }, 400);
    }
    if (!resolveArtifactInBrain(config.appDataDir, session.acpSessionId, name)) {
      return json({ error: "Artifact not found" }, 404);
    }
    const { title, share } = store.setArtifactTitle(sessionId, name, body.title);
    return json(share ? { name, title, share } : { name, title });
  }

  const shareRouteRes = await handleSessionShareRoutes(req, url, parts, ctx, sessionId);
  if (shareRouteRes) {
    return shareRouteRes;
  }

  // /sessions/:id/artifacts/file?name=<filename-or-workspace-path>
  if (parts[2] === "artifacts" && parts[3] === "file" && parts.length === 4 && req.method === "GET") {
    const session = store.getSession(sessionId);
    if (!session) {
      return json({ error: "Session not found" }, 404);
    }
    const name = url.searchParams.get("name")?.trim();
    if (!name) {
      return json({ error: "name is required" }, 400);
    }
    const allowedRoots: string[] = [];
    if (session.acpSessionId) {
      allowedRoots.push(path.resolve(getSessionArtifactsDir(config.appDataDir, session.acpSessionId)));
    }
    const workspace = store.getWorkspace(session.workspaceId);
    if (workspace) {
      for (const root of ctx.resolveWorkspaceScanRoots(workspace.path, session.cwd)) {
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
    if (ext === ".3mf" && url.searchParams.get("format") === "glb") {
      const glbRes = serveThreeMfAsGlb(req, resolved, { "Access-Control-Allow-Origin": "*" });
      if (glbRes) {
        return glbRes;
      }
    }
    return staticResponse(
      Bun.file(resolved),
      STATIC_CONTENT_TYPES[ext] ?? "application/octet-stream",
      { "Access-Control-Allow-Origin": "*" },
    );
  }

  // /sessions/:id/events
  if (parts[2] === "events" && req.method === "GET") {
    const beforeParam = url.searchParams.get("before");
    const limitParam = url.searchParams.get("limit");
    if (beforeParam === null) {
      sessions.ensureHydrated(sessionId);
    }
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
  if (parts[2] === "prompt" && req.method === "POST") {
    const body = (await req.json()) as PromptPayload;
    if (!body.text && (!body.attachments || body.attachments.length === 0)) {
      return json({ error: "Prompt text or attachment is required" }, 400);
    }
    const session = await sessions.sendPrompt(sessionId, body);
    return json({ session });
  }

  // /sessions/:id/cancel
  if (parts[2] === "cancel" && req.method === "POST") {
    await sessions.cancel(sessionId);
    return json({ ok: true });
  }

  // /sessions/:id/read
  if (parts[2] === "read" && req.method === "POST") {
    return sessionOrNotFound(sessions.markRead(sessionId));
  }

  // /sessions/:id/archive
  if (parts[2] === "archive" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { archived?: boolean };
    return sessionOrNotFound(sessions.setArchived(sessionId, body.archived ?? true));
  }

  // /sessions/:id/resolved
  if (parts[2] === "resolved" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { resolved?: boolean };
    return sessionOrNotFound(sessions.setResolved(sessionId, body.resolved ?? true));
  }

  // /sessions/:id/pin
  if (parts[2] === "pin" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { pinned?: boolean };
    return sessionOrNotFound(sessions.setPinned(sessionId, body.pinned ?? true));
  }

  // /sessions/:id/rename
  if (parts[2] === "rename" && req.method === "POST") {
    const body = (await req.json().catch(() => ({}))) as { title?: string };
    const title = body.title?.trim();
    if (!title) {
      return json({ error: "title is required" }, 400);
    }
    return sessionOrNotFound(sessions.renameSession(sessionId, title));
  }

  // /sessions/:id/config
  if (parts[2] === "config" && req.method === "POST") {
    const body = (await req.json()) as { configId?: string; value?: string };
    if (!body.configId || body.value === undefined) {
      return json({ error: "configId and value are required" }, 400);
    }
    const configOptions = await sessions.setConfigOption(sessionId, body.configId, body.value);
    return json({ configOptions });
  }

  // /sessions/:id/permission
  if (parts[2] === "permission" && req.method === "POST") {
    const body = (await req.json()) as { requestId?: string; optionId?: string };
    if (!body.requestId || !body.optionId) {
      return json({ error: "requestId and optionId are required" }, 400);
    }
    const resolved = sessions.resolvePermission(sessionId, body.requestId, body.optionId);
    return resolved ? json({ ok: true }) : json({ error: "No matching pending approval" }, 404);
  }

  return null;
}
