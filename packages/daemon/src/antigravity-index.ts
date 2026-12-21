import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAntigravityTranscriptMtime } from "./antigravity-transcript";
import {
  antigravityDataPath,
  geminiPath,
  isHomeDir,
  pathKey,
  readJsonFile,
  truncateTitle,
} from "./utils";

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
  settings?: Record<string, unknown>;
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
  if (cleanTitle) {
    return cleanTitle;
  }
  const firstLine = preview.trim().split(/\r?\n/)[0] ?? "";
  return truncateTitle(firstLine, "Untitled");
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

export function readAntigravityProjects(
  projDirOverride?: string,
): Map<string, AntigravityProjectMeta> {
  const result = new Map<string, AntigravityProjectMeta>();
  const projDir = projDirOverride ?? geminiPath("config", "projects");
  if (!existsSync(projDir)) return result;

  try {
    for (const file of readdirSync(projDir)) {
      if (!file.endsWith(".json")) continue;
      const raw = readJsonFile<{
        id?: string;
        name?: string;
        archived?: boolean;
        isArchived?: boolean;
        sidecar?: unknown;
        settings?: unknown;
        projectResources?: {
          resources?: { folderUri?: string; gitFolder?: { folderUri?: string } }[];
        };
      }>(path.join(projDir, file));
      if (!raw?.id || raw.sidecar) continue;
      const resources = raw.projectResources?.resources ?? [];
      const folderPaths: string[] = [];
      const seen = new Set<string>();
      for (const res of resources) {
        const uri = res?.folderUri ?? res?.gitFolder?.folderUri ?? "";
        const resolved = parseUriToPath(uri);
        const key = resolved ? pathKey(resolved) : "";
        if (resolved && !seen.has(key)) {
          seen.add(key);
          folderPaths.push(resolved);
        }
      }
      result.set(raw.id, {
        id: raw.id,
        name: raw.name || "",
        primaryPath: folderPaths[0] ?? null,
        folderPaths,
        archived: Boolean(raw.archived || raw.isArchived),
        settings:
          raw.settings && typeof raw.settings === "object" && !Array.isArray(raw.settings)
            ? (raw.settings as Record<string, unknown>)
            : {},
      });
    }
  } catch {
    // Ignore read errors
  }
  return result;
}

export function getAntigravityProjectForPath(
  workspacePath: string,
  projects = readAntigravityProjects(),
): { id: string; settings: Record<string, unknown> } | null {
  if (isHomeDir(workspacePath)) {
    return null;
  }
  const target = pathKey(workspacePath);
  for (const proj of projects.values()) {
    if (proj.archived || proj.folderPaths.length === 0) {
      continue;
    }
    if (proj.folderPaths.some((p) => pathKey(p) === target)) {
      return { id: proj.id, settings: proj.settings ?? {} };
    }
  }
  return null;
}

export function findAntigravityProjectIdForPath(
  workspacePath: string,
  projects = readAntigravityProjects(),
): string | null {
  if (isHomeDir(workspacePath)) {
    return "outside-of-project";
  }
  const target = pathKey(workspacePath);
  for (const proj of projects.values()) {
    if (proj.archived || proj.folderPaths.length === 0) {
      continue;
    }
    if (proj.folderPaths.some((p) => pathKey(p) === target)) {
      return proj.id;
    }
  }
  return null;
}

function toAntigravityFolderUri(dirPath: string): string {
  const href = pathToFileURL(path.resolve(dirPath)).href;
  return href.replace(/^file:\/\/\/([A-Za-z]):/, (_, drive: string) => `file:///${drive.toLowerCase()}%3A`);
}

export function ensureAntigravityProject(
  workspacePath: string,
  name?: string,
  projDirOverride?: string,
): string | null {
  if (isHomeDir(workspacePath)) {
    return "outside-of-project";
  }
  const resolved = path.resolve(workspacePath);
  const existing = findAntigravityProjectIdForPath(
    resolved,
    readAntigravityProjects(projDirOverride),
  );
  if (existing) {
    return existing;
  }

  const projDir = projDirOverride ?? geminiPath("config", "projects");
  try {
    mkdirSync(projDir, { recursive: true });
    const id = crypto.randomUUID();
    const projectFile = {
      id,
      name: name?.trim() || path.basename(resolved) || resolved,
      projectResources: {
        resources: [{ folderUri: toAntigravityFolderUri(resolved) }],
      },
      permissionGrants: {
        v2Migrated: true,
      },
      settings: {},
      isWorkspaceOnly: false,
    };
    writeFileSync(path.join(projDir, `${id}.json`), JSON.stringify(projectFile, null, 2), "utf8");
    return id;
  } catch {
    return null;
  }
}

export function renameAntigravityProject(
  workspacePath: string,
  name: string,
  projDirOverride?: string,
): boolean {
  const trimmed = name.trim();
  if (!trimmed || isHomeDir(workspacePath)) {
    return false;
  }
  const resolved = path.resolve(workspacePath);
  const projectId = findAntigravityProjectIdForPath(
    resolved,
    readAntigravityProjects(projDirOverride),
  );
  if (!projectId) {
    return false;
  }
  const projDir = projDirOverride ?? geminiPath("config", "projects");
  const filePath = path.join(projDir, `${projectId}.json`);
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    parsed.name = trimmed;
    writeFileSync(filePath, JSON.stringify(parsed, null, 2), "utf8");
    return true;
  } catch {
    return false;
  }
}

export function setAntigravityProjectArchived(
  workspacePath: string,
  archived: boolean,
  projDirOverride?: string,
): boolean {
  if (isHomeDir(workspacePath)) {
    return false;
  }
  const resolved = path.resolve(workspacePath);
  const target = pathKey(resolved);
  const projects = readAntigravityProjects(projDirOverride);
  let projectId: string | null = null;
  for (const proj of projects.values()) {
    if (proj.folderPaths.some((p) => pathKey(p) === target)) {
      projectId = proj.id;
      break;
    }
  }
  if (!projectId) {
    return false;
  }
  const projDir = projDirOverride ?? geminiPath("config", "projects");
  const filePath = path.join(projDir, `${projectId}.json`);
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    parsed.archived = archived;
    writeFileSync(filePath, JSON.stringify(parsed, null, 2), "utf8");
    return true;
  } catch {
    return false;
  }
}

export function getAntigravityProjectFoldersForPath(
  workspacePath: string,
  projects = readAntigravityProjects(),
): string[] {
  const primary = path.resolve(workspacePath);
  const target = pathKey(primary);
  for (const proj of projects.values()) {
    if (proj.archived || proj.folderPaths.length === 0) {
      continue;
    }
    if (proj.folderPaths.some((p) => pathKey(p) === target)) {
      const out = [primary];
      const seen = new Set([target]);
      for (const folder of proj.folderPaths) {
        const resolved = path.resolve(folder);
        const key = pathKey(resolved);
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

function summaryDbPath(appDataDir: string): string {
  return antigravityDataPath(appDataDir, "conversation_summaries.db");
}

export function getAntigravityIndexSignature(appDataDir: string): string {
  const dbPath = summaryDbPath(appDataDir);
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
  let projSig = "";
  const projDir = geminiPath("config", "projects");
  if (existsSync(projDir)) {
    try {
      const files = readdirSync(projDir).filter((f) => f.endsWith(".json")).sort();
      projSig = files.map((f) => `${f}:${statPart(path.join(projDir, f))}`).join(",");
    } catch {
      projSig = "";
    }
  }
  return `${statPart(dbPath)}|${statPart(walPath)}|${projSig}`;
}

function withSummaryDb<T>(appDataDir: string, fallback: T, fn: (db: Database) => T): T {
  const dbPath = summaryDbPath(appDataDir);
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
  const expectedAppDir = path.basename(path.resolve(appDataDir));
  return withSummaryDb(appDataDir, new Set<string>(), (db) => {
    const rows = db
      .query<{ conversation_id: string }, [string]>(
        `SELECT conversation_id FROM conversation_summaries
         WHERE parent_conversation_id != ''
            OR agent_name != ''
            OR (app_data_dir != '' AND app_data_dir != ?)
            OR (step_count = 0 AND title = '' AND preview = '')
         UNION
         SELECT conversation_id FROM conversation_parents`,
      )
      .all(expectedAppDir);
    return new Set(rows.map((r) => r.conversation_id));
  });
}

/**
 * Returns a map of all conversation_id -> project_id currently in Antigravity's DB,
 * or null if the DB is unavailable or empty (so callers never prune on transient read errors).
 */
export function readAntigravityConversationProjects(appDataDir: string): Map<string, string> | null {
  return withSummaryDb(appDataDir, null, (db) => {
    const rows = db
      .query<{ conversation_id: string; project_id: string }, []>(
        "SELECT conversation_id, project_id FROM conversation_summaries",
      )
      .all();
    if (rows.length === 0) {
      return null;
    }
    const map = new Map<string, string>();
    for (const r of rows) {
      map.set(r.conversation_id, r.project_id ?? "");
    }
    return map;
  });
}

export function readRecentAntigravityConversations(
  appDataDir: string,
  limit = 200,
  projects = readAntigravityProjects(),
): AntigravityConversationMeta[] {
  const expectedAppDir = path.basename(path.resolve(appDataDir));
  return withSummaryDb(appDataDir, [], (db) => {
    const rows = db
      .query<SummaryRow, [string, number]>(
        `SELECT cs.conversation_id, cs.title, cs.preview, cs.workspace_uris, cs.project_id, cs.last_modified_time,
                EXISTS (
                  SELECT 1 FROM conversations_fts f
                  WHERE f.conversation_id = cs.conversation_id AND f.archived = 1
                ) AS archived
         FROM conversation_summaries cs
         WHERE cs.parent_conversation_id = ''
           AND cs.agent_name = ''
           AND cs.project_id != 'default-cli-project'
           AND (cs.app_data_dir = '' OR cs.app_data_dir = ?)
           AND (cs.step_count > 0 OR cs.title != '' OR cs.preview != '')
           AND NOT EXISTS (
             SELECT 1 FROM conversation_parents cp
             WHERE cp.conversation_id = cs.conversation_id
           )
         ORDER BY archived ASC, cs.last_modified_time DESC
         LIMIT ?`,
      )
      .all(expectedAppDir, limit);
    const out: AntigravityConversationMeta[] = [];
    for (const row of rows) {
      const proj = row.project_id ? projects.get(row.project_id) : undefined;
      // Hide conversations belonging to deleted projects (keep archived projects so they can be restored)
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
  const raw = readJsonFile<{ projectsOrder?: string }>(appStorage);
  if (!raw?.projectsOrder) return [];
  try {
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
