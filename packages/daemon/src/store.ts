import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import path from "node:path";
import type {
  ConfigOption,
  ContextUsage,
  SessionEvent,
  SessionEventPayload,
  SessionEventsPage,
  SessionStatus,
  SessionSummary,
  Workspace,
} from "@lagrange/shared";

interface WorkspaceRow {
  id: string;
  name: string;
  path: string;
  created_at: number;
  updated_at: number;
}

interface SessionRow {
  id: string;
  workspace_id: string;
  acp_session_id: string | null;
  cwd: string | null;
  title: string;
  title_locked: number;
  status: string;
  unread: number;
  archived: number;
  config_options: string;
  touched_files: string;
  context_usage: string | null;
  created_at: number;
  updated_at: number;
}

interface EventRow {
  seq: number;
  session_id: string;
  ts: number;
  type: string;
  payload: string;
}

function normalizePath(p: string): string {
  return path.resolve(p);
}

export class Store {
  private db: Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath, { create: true });
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA foreign_keys = ON;");
    this.init();
  }

  private init(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        acp_session_id TEXT,
        cwd TEXT,
        title TEXT NOT NULL,
        title_locked INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'idle',
        unread INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        config_options TEXT NOT NULL DEFAULT '[]',
        touched_files TEXT NOT NULL DEFAULT '[]',
        context_usage TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS deleted_acp_sessions (
        acp_session_id TEXT PRIMARY KEY,
        deleted_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_id, seq);
    `);

    // Migrate existing databases to add per-session cwd and archived columns.
    const cols = this.db
      .query<{ name: string }, []>("PRAGMA table_info(sessions)")
      .all()
      .map((c) => c.name);
    if (!cols.includes("cwd")) {
      this.db.run("ALTER TABLE sessions ADD COLUMN cwd TEXT");
    }
    if (!cols.includes("archived")) {
      this.db.run("ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
    }
    if (!cols.includes("title_locked")) {
      this.db.run("ALTER TABLE sessions ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0");
    }
    if (!cols.includes("context_usage")) {
      this.db.run("ALTER TABLE sessions ADD COLUMN context_usage TEXT");
    }

    // Any session left in "running" or "needs_approval" from a previous daemon crash resets to idle.
    this.db.run("UPDATE sessions SET status = 'idle' WHERE status IN ('running', 'needs_approval')");
  }

  close(): void {
    this.db.close();
  }

  private toWorkspace(row: WorkspaceRow): Workspace {
    return {
      id: row.id,
      name: row.name,
      path: row.path,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toSession(row: SessionRow): SessionSummary {
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      acpSessionId: row.acp_session_id,
      cwd: row.cwd ?? null,
      title: row.title,
      status: row.status as SessionStatus,
      unread: row.unread === 1,
      archived: row.archived === 1,
      queuedCount: 0,
      configOptions: JSON.parse(row.config_options) as ConfigOption[],
      touchedFiles: JSON.parse(row.touched_files) as string[],
      pendingApproval: null,
      contextUsage: row.context_usage ? (JSON.parse(row.context_usage) as ContextUsage) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listWorkspaces(): Workspace[] {
    const rows = this.db
      .query<WorkspaceRow, []>("SELECT * FROM workspaces ORDER BY name COLLATE NOCASE ASC")
      .all();
    return rows.map((r) => this.toWorkspace(r));
  }

  getWorkspace(id: string): Workspace | null {
    const row = this.db
      .query<WorkspaceRow, [string]>("SELECT * FROM workspaces WHERE id = ?")
      .get(id);
    return row ? this.toWorkspace(row) : null;
  }

  upsertWorkspace(rawPath: string, name?: string): Workspace {
    const resolved = normalizePath(rawPath);
    const now = Date.now();
    const existing = this.db
      .query<WorkspaceRow, [string]>("SELECT * FROM workspaces WHERE lower(path) = lower(?)")
      .get(resolved);
    if (existing) {
      const nextName = name || existing.name;
      this.db.run("UPDATE workspaces SET name = ?, updated_at = ? WHERE id = ?", [
        nextName,
        now,
        existing.id,
      ]);
      return { ...this.toWorkspace(existing), name: nextName, updatedAt: now };
    }
    const id = crypto.randomUUID();
    const derivedName = name || path.basename(resolved) || resolved;
    this.db.run(
      "INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      [id, derivedName, resolved, now, now],
    );
    return { id, name: derivedName, path: resolved, createdAt: now, updatedAt: now };
  }

  deleteWorkspace(id: string): boolean {
    const res = this.db.run("DELETE FROM workspaces WHERE id = ?", [id]);
    return res.changes > 0;
  }

  listSessions(workspaceId?: string): SessionSummary[] {
    const rows = workspaceId
      ? this.db
          .query<SessionRow, [string]>(
            "SELECT * FROM sessions WHERE workspace_id = ? ORDER BY updated_at DESC",
          )
          .all(workspaceId)
      : this.db
          .query<SessionRow, []>("SELECT * FROM sessions ORDER BY updated_at DESC")
          .all();
    return rows.map((r) => this.toSession(r));
  }

  isTitleLocked(id: string): boolean {
    const row = this.db
      .query<{ title_locked: number }, [string]>("SELECT title_locked FROM sessions WHERE id = ?")
      .get(id);
    return row?.title_locked === 1;
  }

  getSession(id: string): SessionSummary | null {
    const row = this.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?")
      .get(id);
    return row ? this.toSession(row) : null;
  }

  findSessionByAcpId(acpSessionId: string): SessionSummary | null {
    const row = this.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE acp_session_id = ?")
      .get(acpSessionId);
    return row ? this.toSession(row) : null;
  }

  isAcpSessionDeleted(acpSessionId: string): boolean {
    const row = this.db
      .query<{ acp_session_id: string }, [string]>(
        "SELECT acp_session_id FROM deleted_acp_sessions WHERE acp_session_id = ?",
      )
      .get(acpSessionId);
    return Boolean(row);
  }

  markAcpSessionDeleted(acpSessionId: string): void {
    this.db.run(
      "INSERT OR REPLACE INTO deleted_acp_sessions (acp_session_id, deleted_at) VALUES (?, ?)",
      [acpSessionId, Date.now()],
    );
  }

  importSession(
    workspaceId: string,
    acpSessionId: string,
    title: string,
    updatedAt?: number,
    archived = false,
    cwd?: string | null,
  ): SessionSummary {
    const ts = updatedAt && Number.isFinite(updatedAt) ? updatedAt : Date.now();
    const nextCwd = cwd ? normalizePath(cwd) : null;
    const existingRow = this.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE acp_session_id = ?")
      .get(acpSessionId);
    if (existingRow) {
      const existing = this.toSession(existingRow);
      const nextTitle =
        existingRow.title_locked === 1
          ? existing.title
          : title && title !== "Untitled"
            ? title
            : existing.title;
      const nextUpdatedAt = updatedAt && Number.isFinite(updatedAt) ? updatedAt : existing.updatedAt;
      const resolvedCwd = nextCwd ?? existing.cwd;
      const nextArchived = existing.archived || archived;
      if (
        existing.workspaceId !== workspaceId ||
        existing.title !== nextTitle ||
        existing.updatedAt !== nextUpdatedAt ||
        existing.cwd !== resolvedCwd ||
        existing.archived !== nextArchived
      ) {
        this.db.run(
          "UPDATE sessions SET workspace_id = ?, cwd = ?, title = ?, archived = ?, updated_at = ? WHERE id = ?",
          [workspaceId, resolvedCwd, nextTitle, nextArchived ? 1 : 0, nextUpdatedAt, existing.id],
        );
      }
      return this.getSession(existing.id)!;
    }
    const id = crypto.randomUUID();
    this.db.run(
      `INSERT INTO sessions (id, workspace_id, acp_session_id, cwd, title, title_locked, status, unread, archived, config_options, touched_files, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, 'idle', 0, ?, '[]', '[]', ?, ?)`,
      [id, workspaceId, acpSessionId, nextCwd, title || "Imported session", archived ? 1 : 0, ts, ts],
    );
    return this.getSession(id)!;
  }

  createSession(workspaceId: string, title = "New session", cwd?: string | null): SessionSummary {
    const id = crypto.randomUUID();
    const now = Date.now();
    const resolvedCwd = cwd ? normalizePath(cwd) : null;
    this.db.run(
      `INSERT INTO sessions (id, workspace_id, acp_session_id, cwd, title, title_locked, status, unread, archived, config_options, touched_files, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, 0, 'idle', 0, 0, '[]', '[]', ?, ?)`,
      [id, workspaceId, resolvedCwd, title, now, now],
    );
    this.db.run("UPDATE workspaces SET updated_at = ? WHERE id = ?", [now, workspaceId]);
    return this.getSession(id)!;
  }

  updateSession(
    id: string,
    patch: Partial<{
      acpSessionId: string | null;
      title: string;
      lockTitle: boolean;
      status: SessionStatus;
      unread: boolean;
      archived: boolean;
      configOptions: ConfigOption[];
      touchedFiles: string[];
      contextUsage: ContextUsage | null;
      touchUpdatedAt: boolean;
    }>,
  ): SessionSummary | null {
    const current = this.getSession(id);
    if (!current) return null;
    const nextUpdatedAt = patch.touchUpdatedAt ? Date.now() : current.updatedAt;
    const next: SessionSummary = {
      ...current,
      acpSessionId: patch.acpSessionId !== undefined ? patch.acpSessionId : current.acpSessionId,
      title: patch.title ?? current.title,
      status: patch.status ?? current.status,
      unread: patch.unread ?? current.unread,
      archived: patch.archived ?? current.archived,
      configOptions: patch.configOptions ?? current.configOptions,
      touchedFiles: patch.touchedFiles ?? current.touchedFiles,
      contextUsage: patch.contextUsage !== undefined ? patch.contextUsage : current.contextUsage,
      updatedAt: nextUpdatedAt,
    };
    this.db.run(
      `UPDATE sessions
       SET acp_session_id = ?, title = ?, title_locked = CASE WHEN ? = 1 THEN 1 ELSE title_locked END, status = ?, unread = ?, archived = ?, config_options = ?, touched_files = ?, context_usage = ?, updated_at = ?
       WHERE id = ?`,
      [
        next.acpSessionId,
        next.title,
        patch.lockTitle ? 1 : 0,
        next.status,
        next.unread ? 1 : 0,
        next.archived ? 1 : 0,
        JSON.stringify(next.configOptions),
        JSON.stringify(next.touchedFiles),
        next.contextUsage ? JSON.stringify(next.contextUsage) : null,
        nextUpdatedAt,
        id,
      ],
    );
    return next;
  }

  deleteSession(id: string, rememberDeletedAcp = true): boolean {
    if (rememberDeletedAcp) {
      const existing = this.getSession(id);
      if (existing?.acpSessionId) {
        this.markAcpSessionDeleted(existing.acpSessionId);
      }
    }
    const res = this.db.run("DELETE FROM sessions WHERE id = ?", [id]);
    return res.changes > 0;
  }

  appendEvent(sessionId: string, payload: SessionEventPayload): SessionEvent {
    const ts = Date.now();
    const res = this.db.run(
      "INSERT INTO events (session_id, ts, type, payload) VALUES (?, ?, ?, ?)",
      [sessionId, ts, payload.type, JSON.stringify(payload)],
    );
    if (
      payload.type === "user_message" ||
      payload.type === "agent_message_chunk" ||
      payload.type === "agent_question" ||
      payload.type === "turn_end"
    ) {
      this.db.run("UPDATE sessions SET updated_at = ? WHERE id = ?", [ts, sessionId]);
    }
    return {
      ...payload,
      seq: Number(res.lastInsertRowid),
      sessionId,
      ts,
    };
  }

  replaceEventsBatch(sessionId: string, payloads: SessionEventPayload[]): SessionEvent[] {
    const ts = Date.now();
    const inserted: SessionEvent[] = [];
    const deleteStmt = this.db.prepare("DELETE FROM events WHERE session_id = ?");
    const insertStmt = this.db.prepare(
      "INSERT INTO events (session_id, ts, type, payload) VALUES (?, ?, ?, ?)",
    );
    const tx = this.db.transaction((items: SessionEventPayload[]) => {
      deleteStmt.run(sessionId);
      for (const payload of items) {
        const res = insertStmt.run(sessionId, ts, payload.type, JSON.stringify(payload));
        inserted.push({
          ...payload,
          seq: Number(res.lastInsertRowid),
          sessionId,
          ts,
        });
      }
    });
    tx(payloads);
    return inserted;
  }

  getLastEventTs(sessionId: string): number {
    const row = this.db
      .query<{ max_ts: number | null }, [string]>(
        "SELECT MAX(ts) as max_ts FROM events WHERE session_id = ?",
      )
      .get(sessionId);
    return row?.max_ts ?? 0;
  }

  listEvents(sessionId: string, sinceSeq = 0): SessionEvent[] {
    const rows = this.db
      .query<EventRow, [string, number]>(
        "SELECT seq, session_id, ts, type, payload FROM events WHERE session_id = ? AND seq > ? ORDER BY seq ASC",
      )
      .all(sessionId, sinceSeq);
    return rows.map((row) => ({
      ...(JSON.parse(row.payload) as SessionEventPayload),
      seq: row.seq,
      sessionId: row.session_id,
      ts: row.ts,
    }));
  }

  listEventTail(
    sessionId: string,
    opts: { beforeSeq?: number; limit: number },
  ): SessionEventsPage {
    const limit = Math.max(1, Math.floor(opts.limit));
    let finalize: () => void;
    let rows: IterableIterator<EventRow>;

    if (opts.beforeSeq !== undefined) {
      const stmt = this.db.prepare<EventRow, [string, number]>(
        `SELECT seq, session_id, ts, type, payload
         FROM events
         WHERE session_id = ? AND seq < ?
           AND type IN ('user_message', 'agent_message_chunk', 'agent_question', 'error')
         ORDER BY seq DESC`,
      );
      finalize = () => stmt.finalize();
      rows = stmt.iterate(sessionId, opts.beforeSeq);
    } else {
      const stmt = this.db.prepare<EventRow, [string]>(
        `SELECT seq, session_id, ts, type, payload
         FROM events
         WHERE session_id = ?
           AND type IN ('user_message', 'agent_message_chunk', 'agent_question', 'error')
         ORDER BY seq DESC`,
      );
      finalize = () => stmt.finalize();
      rows = stmt.iterate(sessionId);
    }

    const collected: SessionEvent[] = [];
    let messageCount = 0;
    let inAssistantRun = false;
    let hasMore = false;

    try {
      for (const row of rows) {
        if (row.type === "agent_message_chunk") {
          if (!inAssistantRun) {
            if (messageCount >= limit) {
              hasMore = true;
              break;
            }
            inAssistantRun = true;
            messageCount++;
          }
        } else {
          inAssistantRun = false;
          if (messageCount >= limit) {
            hasMore = true;
            break;
          }
          messageCount++;
        }

        collected.push({
          ...(JSON.parse(row.payload) as SessionEventPayload),
          seq: row.seq,
          sessionId: row.session_id,
          ts: row.ts,
        });
      }
    } finally {
      finalize();
    }

    collected.reverse();
    return { events: collected, hasMore };
  }
}
