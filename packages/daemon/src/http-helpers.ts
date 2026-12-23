import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { SessionArtifact } from "@lagrange/shared";
import { antigravityDataPath, readJsonFile } from "./utils";

const WEB_DIST_DIR = path.resolve(import.meta.dir, "../../web/dist");
const MOBILE_DIST_DIR = path.resolve(import.meta.dir, "../../mobile/dist");
const FAVICON_ICO_PATH = path.resolve(import.meta.dir, "../../../assets/lagrange-icon.ico");

function resolveWebDistDir(): string {
  return existsSync(path.join(WEB_DIST_DIR, "index.html")) ? WEB_DIST_DIR : MOBILE_DIST_DIR;
}

export const STATIC_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

export function getSessionArtifactsDir(appDataDir: string, acpSessionId: string): string {
  return antigravityDataPath(appDataDir, "brain", acpSessionId);
}

export function isWithinDir(baseDir: string, resolved: string): boolean {
  return resolved === baseDir || resolved.startsWith(baseDir + path.sep);
}

export function staticResponse(
  body: string | Blob,
  contentType: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(body, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "no-cache",
      "Connection": "close",
      ...extraHeaders,
    },
  });
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Connection": "close",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    },
  });
}

export function isArtifactFileName(name: string): boolean {
  return !name.startsWith(".") && /\.(?:md|html?)$/i.test(name);
}

export function computeArtifactsEtag(appDataDir: string, acpSessionId: string): string {
  const dir = getSessionArtifactsDir(appDataDir, acpSessionId);
  if (!existsSync(dir)) {
    return "empty";
  }
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return "empty";
  }
  const sigs: string[] = [];
  for (const name of entries) {
    if (!isArtifactFileName(name)) {
      continue;
    }
    const absPath = path.join(dir, name);
    try {
      const st = statSync(absPath);
      if (!st.isFile()) {
        continue;
      }
      let metaMtime = 0;
      try {
        metaMtime = statSync(`${absPath}.metadata.json`).mtimeMs;
      } catch {
        // Metadata file is optional
      }
      sigs.push(`${name}:${st.mtimeMs}:${st.size}:${metaMtime}`);
    } catch {
      // Ignore unreadable file
    }
  }
  sigs.sort();
  return sigs.length > 0 ? sigs.join("|") : "empty";
}

export function listSessionArtifactsOnDisk(
  appDataDir: string,
  acpSessionId: string,
): SessionArtifact[] {
  const dir = getSessionArtifactsDir(appDataDir, acpSessionId);
  if (!existsSync(dir)) {
    return [];
  }
  const artifacts: SessionArtifact[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!isArtifactFileName(name)) {
      continue;
    }
    const absPath = path.join(dir, name);
    try {
      const st = statSync(absPath);
      if (!st.isFile()) {
        continue;
      }
      let summary: string | undefined;
      let updatedAt = st.mtimeMs;
      const meta = readJsonFile<{
        summary?: string;
        updatedAt?: string;
        userFacing?: boolean;
      }>(`${absPath}.metadata.json`);
      if (meta) {
        if (meta.userFacing === false) {
          continue;
        }
        if (typeof meta.summary === "string" && meta.summary.trim()) {
          summary = meta.summary.trim();
        }
        if (typeof meta.updatedAt === "string") {
          const parsed = Date.parse(meta.updatedAt);
          if (Number.isFinite(parsed) && parsed > 0) {
            updatedAt = Math.max(updatedAt, parsed);
          }
        }
      }
      const content = readFileSync(absPath, "utf8");
      artifacts.push({
        name,
        absPath,
        summary,
        updatedAt,
        size: st.size,
        content,
      });
    } catch {
      // Ignore unreadable artifact file
    }
  }
  artifacts.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name));
  return artifacts;
}

export async function tryServeWebApp(
  req: Request,
  url: URL,
  daemonToken: string,
): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return null;
  }
  if (url.pathname === "/favicon.ico" && existsSync(FAVICON_ICO_PATH)) {
    return staticResponse(Bun.file(FAVICON_ICO_PATH), STATIC_CONTENT_TYPES[".ico"]!);
  }
  if (url.pathname === "/" || url.pathname === "/app") {
    return Response.redirect(`${url.origin}/app/${url.search}`, 302);
  }
  if (!url.pathname.startsWith("/app/")) {
    return null;
  }

  const distDir = resolveWebDistDir();
  const relPath = url.pathname.slice("/app/".length) || "index.html";
  const resolved = path.resolve(distDir, relPath);
  if (!isWithinDir(distDir, resolved)) {
    return new Response("Forbidden", { status: 403 });
  }
  if (!existsSync(resolved)) {
    if (relPath === "index.html") {
      return new Response(
        "Lagrange web bundle not built yet. Run `bun run build:web` (or `bun run build:mobile`).",
        { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } },
      );
    }
    return new Response("Not Found", { status: 404 });
  }

  const queryToken = (url.searchParams.get("t") ?? url.searchParams.get("token") ?? "").trim();
  const hasValidToken = queryToken.length > 0 && queryToken === daemonToken;

  // Preserve the pairing token across iOS Safari's "Add to Home Screen":
  // iOS launches the manifest's `start_url` in an isolated storage container, so
  // propagate `?t=<token>` into the linked manifest URL and its `start_url`.
  if (relPath === "index.html" && hasValidToken) {
    const html = (await Bun.file(resolved).text()).replace(
      'href="./manifest.webmanifest"',
      `href="./manifest.webmanifest?t=${encodeURIComponent(daemonToken)}"`,
    );
    return staticResponse(html, STATIC_CONTENT_TYPES[".html"]!);
  }

  if (relPath === "manifest.webmanifest" && hasValidToken) {
    const manifest = (await Bun.file(resolved).json()) as Record<string, unknown>;
    manifest.start_url = `/app/?t=${encodeURIComponent(daemonToken)}`;
    return staticResponse(JSON.stringify(manifest), STATIC_CONTENT_TYPES[".webmanifest"]!);
  }

  const ext = path.extname(resolved).toLowerCase();
  const contentType = STATIC_CONTENT_TYPES[ext] ?? "application/octet-stream";
  return staticResponse(Bun.file(resolved), contentType);
}
