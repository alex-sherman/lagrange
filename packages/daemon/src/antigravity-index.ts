import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAntigravityTranscriptMtime } from "./antigravity-transcript";

export interface AntigravityConversationMeta {
  conversationId: string;
  workspacePath: string | null;
  cwd: string | null;
  workspaceName: string | null;
  projectId: string;
  title: string;
  updatedAt: number;
  archived: boolean;
}

export interface AntigravityProjectMeta {
  id: string;
  name: string;
  primaryPath: string | null;
  folderPaths: string[];
  archived: boolean;
}

interface SummaryRow {
  conversation_id: string;
  title: string;
  preview: string;
  workspace_uris: string;
  project_id: string;
  last_modified_time: string;
  archived: number;
}

function deriveSummaryTitle(title: string, preview: string): string {
  const cleanTitle = title.trim();
  if (cleanTitle) return cleanTitle;
  const line = preview.trim().split(/\r?\n/)[0] ?? "";
  if (!line) return "Untitled";
  return line.length > 52 ? `${line.slice(0, 49)}...` : line;
}

function parseUriToPath(uri: string): string | null {
  if (!uri) return null;
  try {
    return uri.startsWith("file://") ? path.resolve(fileURLToPath(uri)) : path.resolve(uri);
  } catch {
    return null;
  }
}

function parseFirstWorkspaceUri(raw: string): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const first = Array.isArray(parsed)
      ? parsed.find((u): u is string => typeof u === "string" && u.length > 0)
      : null;
    return first ? parseUriToPath(first) : null;
  } catch {
    return null;
  }
}

export function readAntigravityProjects(): Map<string, AntigravityProjectMeta> {
  const result = new Map<string, AntigravityProjectMeta>();
  const projDir = path.join(os.homedir(), ".gemini", "config", "projects");
  if (!existsSync(projDir)) return result;

  try {
    for (const file of readdirSync(projDir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const raw = JSON.parse(readFileSync(path.join(projDir, file), "utf8")) as {
          id?: string;
          name?: string;
          archived?: boolean;
          isArchived?: boolean;
          sidecar?: unknown;
          projectResources?: {
            resources?: { folderUri?: string; gitFolder?: { folderUri?: string } }[];
          };
        };
        if (!raw.id || raw.sidecar) continue;
        const resources = raw.projectResources?.resources ?? [];
        const folderPaths: string[] = [];
        const seen = new Set<string>();
        for (const res of resources) {
          const uri = res?.folderUri ?? res?.gitFolder?.folderUri ?? "";
          const resolved = parseUriToPath(uri);
          if (resolved && !seen.has(resolved.toLowerCase())) {
            seen.add(resolved.toLowerCase());
            folderPaths.push(resolved);
          }
        }
        result.set(raw.id, {
          id: raw.id,
          name: raw.name || "",
          primaryPath: folderPaths[0] ?? null,
          folderPaths,
          archived: Boolean(raw.archived || raw.isArchived),
        });
      } catch {
        // Ignore malformed project file
      }
    }
  } catch {
    // Ignore read errors
  }
  return result;
}

export function findAntigravityProjectIdForPath(
  workspacePath: string,
  projects = readAntigravityProjects(),
): string | null {
  const target = path.resolve(workspacePath).toLowerCase();
  if (target === path.resolve(os.homedir()).toLowerCase()) {
    return "outside-of-project";
  }
  for (const proj of projects.values()) {
    if (proj.archived || proj.folderPaths.length === 0) {
      continue;
    }
    if (proj.folderPaths.some((p) => path.resolve(p).toLowerCase() === target)) {
      return proj.id;
    }
  }
  return null;
}

export function getAntigravityProjectFoldersForPath(
  workspacePath: string,
  projects = readAntigravityProjects(),
): string[] {
  const primary = path.resolve(workspacePath);
  const target = primary.toLowerCase();
  for (const proj of projects.values()) {
    if (proj.archived || proj.folderPaths.length === 0) {
      continue;
    }
    if (proj.folderPaths.some((p) => path.resolve(p).toLowerCase() === target)) {
      const out = [primary];
      const seen = new Set([target]);
      for (const folder of proj.folderPaths) {
        const resolved = path.resolve(folder);
        const key = resolved.toLowerCase();
        if (!seen.has(key) && existsSync(resolved)) {
          seen.add(key);
          out.push(resolved);
        }
      }
      return out;
    }
  }
  return [primary];
}

export function getAntigravityIndexSignature(appDataDir: string): string {
  const dbPath = path.join(os.homedir(), ".gemini", appDataDir, "conversation_summaries.db");
  const walPath = `${dbPath}-wal`;
  const statPart = (p: string): string => {
    if (!existsSync(p)) {
      return "0:0";
    }
    try {
      const st = statSync(p);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "0:0";
    }
  };
  return `${statPart(dbPath)}|${statPart(walPath)}`;
}

function withSummaryDb<T>(appDataDir: string, fallback: T, fn: (db: Database) => T): T {
  const dbPath = path.join(os.homedir(), ".gemini", appDataDir, "conversation_summaries.db");
  if (!existsSync(dbPath)) return fallback;

  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    return fn(db);
  } catch {
    return fallback;
  } finally {
    db?.close();
  }
}

export function readHiddenAntigravityIds(appDataDir: string): Set<string> {
  return withSummaryDb(appDataDir, new Set<string>(), (db) => {
    const rows = db
      .query<{ conversation_id: string }, []>(
        `SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id != '' OR agent_name != ''
         UNION
         SELECT conversation_id FROM conversation_parents`,
      )
      .all();
    return new Set(rows.map((r) => r.conversation_id));
  });
}

export function readRecentAntigravityConversations(
  appDataDir: string,
  limit = 200,
  projects = readAntigravityProjects(),
): AntigravityConversationMeta[] {
  return withSummaryDb(appDataDir, [], (db) => {
    const rows = db
      .query<SummaryRow, [number]>(
        `SELECT cs.conversation_id, cs.title, cs.preview, cs.workspace_uris, cs.project_id, cs.last_modified_time,
                EXISTS (
                  SELECT 1 FROM conversations_fts f
                  WHERE f.conversation_id = cs.conversation_id AND f.archived = 1
                ) AS archived
         FROM conversation_summaries cs
         WHERE cs.parent_conversation_id = ''
           AND cs.agent_name = ''
           AND cs.project_id != 'default-cli-project'
           AND (cs.step_count > 0 OR cs.title != '' OR cs.preview != '')
           AND NOT EXISTS (
             SELECT 1 FROM conversation_parents cp
             WHERE cp.conversation_id = cs.conversation_id
           )
         ORDER BY archived ASC, cs.last_modified_time DESC
         LIMIT ?`,
      )
      .all(limit);
    const out: AntigravityConversationMeta[] = [];
    for (const row of rows) {
      const proj = row.project_id ? projects.get(row.project_id) : undefined;
      // Hide conversations belonging to archived or deleted projects
      if (proj?.archived) continue;
      if (
        projects.size > 0 &&
        row.project_id &&
        row.project_id !== "outside-of-project" &&
        !proj
      ) {
        continue;
      }
      const sessionCwd = parseFirstWorkspaceUri(row.workspace_uris);
      const parsedTime = row.last_modified_time.startsWith("0001-")
        ? 0
        : Date.parse(row.last_modified_time);
      const transcriptMtime = getAntigravityTranscriptMtime(appDataDir, row.conversation_id);
      const updatedAt =
        Math.max(Number.isFinite(parsedTime) ? parsedTime : 0, transcriptMtime) || Date.now();
      out.push({
        conversationId: row.conversation_id,
        workspacePath: proj?.primaryPath ?? sessionCwd,
        cwd: sessionCwd,
        workspaceName: proj?.name || null,
        projectId: row.project_id,
        title: deriveSummaryTitle(row.title, row.preview),
        updatedAt,
        archived: row.archived === 1,
      });
    }
    return out;
  });
}

export function readAntigravityProjectOrder(): string[] {
  const appStorage = path.join(os.homedir(), "AppData", "Roaming", "Antigravity", "app_storage.json");
  if (!existsSync(appStorage)) return [];
  try {
    const raw = JSON.parse(readFileSync(appStorage, "utf8")) as { projectsOrder?: string };
    if (!raw.projectsOrder) return [];
    const ids = JSON.parse(raw.projectsOrder) as unknown;
    if (!Array.isArray(ids)) return [];
    const projects = readAntigravityProjects();
    const paths: string[] = [];
    for (const id of ids) {
      if (typeof id !== "string") continue;
      const proj = projects.get(id);
      if (proj && !proj.archived && proj.primaryPath) {
        paths.push(proj.primaryPath);
      }
    }
    return paths;
  } catch {
    return [];
  }
}

export function readAntigravityTitle(appDataDir: string, conversationId: string): string | null {
  return withSummaryDb(appDataDir, null, (db) => {
    const row = db
      .query<{ title: string }, [string]>(
        "SELECT title FROM conversation_summaries WHERE conversation_id = ?",
      )
      .get(conversationId);
    const title = row?.title?.trim();
    return title ? title : null;
  });
}

export function readAntigravityUpdatedAt(appDataDir: string, conversationId: string): number | null {
  return withSummaryDb(appDataDir, null, (db) => {
    const row = db
      .query<{ last_modified_time: string }, [string]>(
        "SELECT last_modified_time FROM conversation_summaries WHERE conversation_id = ?",
      )
      .get(conversationId);
    if (!row) return null;
    const ts = Date.parse(row.last_modified_time);
    return Number.isFinite(ts) ? ts : null;
  });
}

export function readAntigravityWorkspaceMap(
  appDataDir: string,
): Map<string, AntigravityConversationMeta> {
  const result = new Map<string, AntigravityConversationMeta>();
  for (const item of readRecentAntigravityConversations(appDataDir, 500)) {
    result.set(item.conversationId, item);
  }
  return result;
}
