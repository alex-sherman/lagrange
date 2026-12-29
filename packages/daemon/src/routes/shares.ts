import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { ArtifactShareResponse } from "@lagrange/shared";
import {
  getSessionArtifactsDir,
  isArtifactFileName,
  isWithinDir,
  json,
  resolveWebDistDir,
  STATIC_CONTENT_TYPES,
  staticResponse,
} from "../http-helpers";
import { serveThreeMfAsGlb } from "../three-mf-to-glb";
import { readJsonFile } from "../utils";
import type { RouteContext } from "./types";

const SHAREABLE_ASSET_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".stl", ".3mf"]);
const NOINDEX_HEADERS = { "X-Robots-Tag": "noindex, nofollow" };

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatArtifactTitle(name: string): string {
  return name.replace(/\.(?:md|html?)$/i, "").replace(/[_-]+/g, " ");
}

export function resolveArtifactInBrain(
  appDataDir: string,
  acpSessionId: string,
  artifactName: string,
): string | null {
  if (!isArtifactFileName(artifactName) || /[/\\]/.test(artifactName)) {
    return null;
  }
  const dir = path.resolve(getSessionArtifactsDir(appDataDir, acpSessionId));
  const resolved = path.resolve(dir, artifactName);
  if (!isWithinDir(dir, resolved) || !existsSync(resolved)) {
    return null;
  }
  return resolved;
}

function resolveShareBaseUrl(dataDir: string, requestOrigin: string, port: number): string {
  const fileCfg = readJsonFile<{ publicHost?: string }>(path.join(dataDir, "config.json")) ?? {};
  const rawPublic = (process.env.LAGRANGE_PUBLIC_HOST ?? fileCfg.publicHost)?.trim();
  if (!rawPublic) {
    return requestOrigin;
  }
  const trimmed = rawPublic.replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return /:\d+$/.test(trimmed) ? `http://${trimmed}` : `http://${trimmed}:${port}`;
}

function notFoundResponse(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "Connection": "close",
      ...NOINDEX_HEADERS,
    },
  });
}

function renderSharedAppShell(title: string): Response {
  const distDir = resolveWebDistDir();
  const indexPath = path.join(distDir, "index.html");
  if (!existsSync(indexPath)) {
    return new Response("Lagrange web bundle not built yet. Run `bun run build:web`.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", ...NOINDEX_HEADERS },
    });
  }
  const html = readFileSync(indexPath, "utf8")
    .replace(/<title>.*?<\/title>/i, `<title>${escapeHtml(title)}</title>\n    <meta name="robots" content="noindex, nofollow" />`)
    .replace(/(href|src)="\.\//gi, '$1="/s/_app/');
  return staticResponse(html, "text/html; charset=utf-8", NOINDEX_HEADERS);
}

/**
 * Unauthenticated read-only artifact share endpoints (all scoped under /s/*):
 * - GET /s/_app/<file>                  (static web bundle assets for rendering)
 * - GET /s/:shareId                     (raw HTML for .html, shared React app shell for .md)
 * - GET /s/:shareId/data                (JSON payload for .md artifacts)
 * - GET /s/:shareId/asset?name=<path>   (scoped image/STL/3MF assets within brain/<acpSessionId>)
 */
export function handlePublicShareRoutes(
  req: Request,
  url: URL,
  parts: string[],
  ctx: RouteContext,
): Response | null {
  if (parts[0] !== "s" || req.method !== "GET") {
    return null;
  }

  // GET /s/_app/<relpath> — serve static web bundle assets so /s/* is self-contained behind a proxy
  if (parts[1] === "_app" && parts.length >= 3) {
    const relPath = parts.slice(2).join("/");
    if (!relPath || relPath === "manifest.webmanifest") {
      return notFoundResponse();
    }
    const distDir = resolveWebDistDir();
    const resolved = path.resolve(distDir, relPath);
    if (!isWithinDir(distDir, resolved) || !existsSync(resolved)) {
      return notFoundResponse();
    }
    const ext = path.extname(resolved).toLowerCase();
    return staticResponse(
      Bun.file(resolved),
      STATIC_CONTENT_TYPES[ext] ?? "application/octet-stream",
      NOINDEX_HEADERS,
    );
  }

  const shareId = parts[1];
  if (!shareId || parts.length > 3) {
    return notFoundResponse();
  }

  const share = ctx.store.getArtifactShare(shareId);
  if (!share) {
    return notFoundResponse();
  }
  const session = ctx.store.getSession(share.sessionId);
  if (!session?.acpSessionId) {
    return notFoundResponse();
  }

  // GET /s/:shareId/asset?name=<relative-asset-path>
  if (parts.length === 3 && parts[2] === "asset") {
    const rel = url.searchParams.get("name")?.trim();
    if (!rel) {
      return notFoundResponse();
    }
    const ext = path.extname(rel).toLowerCase();
    if (!SHAREABLE_ASSET_EXTS.has(ext)) {
      return notFoundResponse();
    }
    const dir = path.resolve(getSessionArtifactsDir(ctx.config.appDataDir, session.acpSessionId));
    const resolved = path.resolve(dir, rel);
    if (!isWithinDir(dir, resolved) || !existsSync(resolved)) {
      return notFoundResponse();
    }
    if (ext === ".3mf" && url.searchParams.get("format") === "glb") {
      const glbRes = serveThreeMfAsGlb(req, resolved, NOINDEX_HEADERS);
      if (glbRes) {
        return glbRes;
      }
    }
    return staticResponse(
      Bun.file(resolved),
      STATIC_CONTENT_TYPES[ext] ?? "application/octet-stream",
      NOINDEX_HEADERS,
    );
  }

  const resolved = resolveArtifactInBrain(
    ctx.config.appDataDir,
    session.acpSessionId,
    share.artifactName,
  );
  if (!resolved) {
    return notFoundResponse();
  }

  const title =
    ctx.store.getArtifactTitle(share.sessionId, share.artifactName) ??
    formatArtifactTitle(share.artifactName);

  // GET /s/:shareId/data
  if (parts.length === 3 && parts[2] === "data") {
    const content = readFileSync(resolved, "utf8");
    const updatedAt = statSync(resolved).mtimeMs;
    return json({
      name: share.artifactName,
      title,
      content,
      updatedAt,
    });
  }

  if (parts.length !== 2) {
    return notFoundResponse();
  }

  // GET /s/:shareId
  if (/\.html?$/i.test(share.artifactName)) {
    return staticResponse(Bun.file(resolved), "text/html; charset=utf-8", NOINDEX_HEADERS);
  }

  return renderSharedAppShell(title);
}

/**
 * Authenticated artifact share management endpoints under /sessions/:id/artifacts/share(s):
 * - POST   /sessions/:id/artifacts/share        { name }
 * - GET    /sessions/:id/artifacts/shares
 * - DELETE /sessions/:id/artifacts/shares/:shareId
 */
export async function handleSessionShareRoutes(
  req: Request,
  url: URL,
  parts: string[],
  ctx: RouteContext,
  sessionId: string,
): Promise<Response | null> {
  if (parts[2] !== "artifacts") {
    return null;
  }

  // POST /sessions/:id/artifacts/share
  if (parts[3] === "share" && parts.length === 4 && req.method === "POST") {
    const session = ctx.store.getSession(sessionId);
    if (!session) {
      return json({ error: "Session not found" }, 404);
    }
    if (!session.acpSessionId) {
      return json({ error: "Session has no artifacts directory" }, 404);
    }
    const body = (await req.json().catch(() => ({}))) as { name?: unknown };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      return json({ error: "name is required" }, 400);
    }
    const resolved = resolveArtifactInBrain(ctx.config.appDataDir, session.acpSessionId, name);
    if (!resolved) {
      return json({ error: "Artifact not found" }, 404);
    }
    const share = ctx.store.getOrCreateArtifactShare(sessionId, name);
    const sharePath = `/s/${share.id}`;
    const port = Number(url.port) || ctx.config.port;
    const baseUrl = resolveShareBaseUrl(ctx.dataDir, url.origin, port);
    const payload: ArtifactShareResponse = {
      share,
      path: sharePath,
      url: `${baseUrl}${sharePath}`,
    };
    return json(payload);
  }

  // GET /sessions/:id/artifacts/shares
  if (parts[3] === "shares" && parts.length === 4 && req.method === "GET") {
    const session = ctx.store.getSession(sessionId);
    if (!session) {
      return json({ error: "Session not found" }, 404);
    }
    return json({ shares: ctx.store.listArtifactShares(sessionId) });
  }

  // DELETE /sessions/:id/artifacts/shares/:shareId
  if (parts[3] === "shares" && parts.length === 5 && req.method === "DELETE") {
    const shareId = parts[4]!;
    const share = ctx.store.getArtifactShare(shareId);
    if (!share || share.sessionId !== sessionId) {
      return json({ error: "Share not found" }, 404);
    }
    ctx.store.deleteArtifactShare(shareId);
    return json({ ok: true });
  }

  return null;
}
