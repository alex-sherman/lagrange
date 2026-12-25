import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import path from "node:path";
import type {
  ConfigOption,
  ContextUsage,
  SessionEvent,
  SessionEventPayload,
  SessionEventsPage,
  SessionSearchMatch,
  SessionStatus,
  SessionSummary,
  Workspace,
} from "@lagrange/shared";
import { pathKey } from "./utils";

interface WorkspaceRow {
  id: string;
  name: string;
  path: string;
  archived: number;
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
  pinned: number;
  pinned_order: number | null;
  resolved: number;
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
        archived INTEGER NOT NULL DEFAULT 0,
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
        pinned INTEGER NOT NULL DEFAULT 0,
        pinned_order INTEGER,
        resolved INTEGER NOT NULL DEFAULT 0,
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

      CREATE TABLE IF NOT EXISTS session_commits (
        repo_path TEXT NOT NULL,
        change_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (repo_path, change_id)
      );

      CREATE INDEX IF NOT EXISTS idx_session_commits_session ON session_commits(session_id);
    `);

    // Migrate existing databases to add per-workspace columns.
    const wsCols = new Set(
      this.db
        .query<{ name: string }, []>("PRAGMA table_info(workspaces)")
        .all()
        .map((c) => c.name),
    );
    if (!wsCols.has("archived")) {
      this.db.run("ALTER TABLE workspaces ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
    }

    // Migrate existing databases to add per-session columns.
    const cols = new Set(
      this.db
        .query<{ name: string }, []>("PRAGMA table_info(sessions)")
        .all()
        .map((c) => c.name),
    );
    const migrations: [string, string][] = [
      ["cwd", "TEXT"],
      ["archived", "INTEGER NOT NULL DEFAULT 0"],
      ["title_locked", "INTEGER NOT NULL DEFAULT 0"],
      ["context_usage", "TEXT"],
      ["pinned", "INTEGER NOT NULL DEFAULT 0"],
      ["pinned_order", "INTEGER"],
      ["resolved", "INTEGER NOT NULL DEFAULT 0"],
    ];
    for (const [col, def] of migrations) {
      if (!cols.has(col)) {
        this.db.run(`ALTER TABLE sessions ADD COLUMN ${col} ${def}`);
      }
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
      archived: row.archived === 1,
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
      pinned: row.pinned === 1,
      pinnedOrder: row.pinned === 1 ? (row.pinned_order ?? 0) : null,
      resolved: row.resolved === 1,
      queuedCount: 0,
      configOptions: JSON.parse(row.config_options) as ConfigOption[],
      touchedFiles: JSON.parse(row.touched_files) as string[],
      pendingApproval: null,
      contextUsage: row.context_usage ? (JSON.parse(row.context_usage) as ContextUsage) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toEvent(row: EventRow): SessionEvent {
    return {
      ...(JSON.parse(row.payload) as SessionEventPayload),
      seq: row.seq,
      sessionId: row.session_id,
      ts: row.ts,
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
    const resolved = path.resolve(rawPath);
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

  renameWorkspace(id: string, name: string): Workspace | null {
    const existing = this.getWorkspace(id);
    if (!existing) {
      return null;
    }
    const trimmed = name.trim();
    if (!trimmed) {
      return existing;
    }
    const now = Date.now();
    this.db.run("UPDATE workspaces SET name = ?, updated_at = ? WHERE id = ?", [
      trimmed,
      now,
      id,
    ]);
    return { ...existing, name: trimmed, updatedAt: now };
  }

  setWorkspaceArchived(id: string, archived: boolean): Workspace | null {
    const existing = this.getWorkspace(id);
    if (!existing) {
      return null;
    }
    const now = Date.now();
    this.db.run("UPDATE workspaces SET archived = ?, updated_at = ? WHERE id = ?", [
      archived ? 1 : 0,
      now,
      id,
    ]);
    return { ...existing, archived, updatedAt: now };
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

  isAcpSessionDeleted(acpSessionId: string): boolean {
    const row = this.db
      .query<{ acp_session_id: string }, [string]>(
        "SELECT acp_session_id FROM deleted_acp_sessions WHERE acp_session_id = ?",
      )
      .get(acpSessionId);
    return Boolean(row);
  }

  private markAcpSessionDeleted(acpSessionId: string): void {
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
    preserveExistingWorkspace = false,
  ): SessionSummary {
    const ts = updatedAt && Number.isFinite(updatedAt) ? updatedAt : Date.now();
    const nextCwd = cwd ? path.resolve(cwd) : null;
    const existingRow = this.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE acp_session_id = ?")
      .get(acpSessionId);
    if (existingRow) {
      const existing = this.toSession(existingRow);
      const nextWorkspaceId = preserveExistingWorkspace ? existing.workspaceId : workspaceId;
      const nextTitle =
        existingRow.title_locked === 1
          ? existing.title
          : title && title !== "Untitled"
            ? title
            : existing.title;
      const nextUpdatedAt = updatedAt && Number.isFinite(updatedAt) ? updatedAt : existing.updatedAt;
      // Preserve an existing session cwd (e.g. a worktree path) so Antigravity's main-project
      // workspace_uris never clobbers a worktree session back to the primary repo root.
      const resolvedCwd = existing.cwd ?? nextCwd;
      const nextArchived = existing.archived || archived;
      const nextResolved = nextUpdatedAt > existing.updatedAt ? false : existing.resolved;
      if (
        existing.workspaceId !== nextWorkspaceId ||
        existing.title !== nextTitle ||
        existing.updatedAt !== nextUpdatedAt ||
        existing.cwd !== resolvedCwd ||
        existing.archived !== nextArchived ||
        existing.resolved !== nextResolved
      ) {
        this.db.run(
          "UPDATE sessions SET workspace_id = ?, cwd = ?, title = ?, archived = ?, resolved = ?, updated_at = ? WHERE id = ?",
          [
            nextWorkspaceId,
            resolvedCwd,
            nextTitle,
            nextArchived ? 1 : 0,
            nextResolved ? 1 : 0,
            nextUpdatedAt,
            existing.id,
          ],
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

  createSession(
    workspaceId: string,
    title = "New session",
    cwd?: string | null,
    lockTitle = false,
  ): SessionSummary {
    const id = crypto.randomUUID();
    const now = Date.now();
    const resolvedCwd = cwd ? path.resolve(cwd) : null;
    this.db.run(
      `INSERT INTO sessions (id, workspace_id, acp_session_id, cwd, title, title_locked, status, unread, archived, config_options, touched_files, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, ?, 'idle', 0, 0, '[]', '[]', ?, ?)`,
      [id, workspaceId, resolvedCwd, title, lockTitle ? 1 : 0, now, now],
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
      pinned: boolean;
      pinnedOrder: number | null;
      resolved: boolean;
      configOptions: ConfigOption[];
      touchedFiles: string[];
      contextUsage: ContextUsage | null;
      touchUpdatedAt: boolean;
    }>,
  ): SessionSummary | null {
    const current = this.getSession(id);
    if (!current) return null;
    const nextUpdatedAt = patch.touchUpdatedAt ? Date.now() : current.updatedAt;
    const nextPinned = patch.pinned ?? current.pinned;
    const nextPinnedOrder =
      patch.pinnedOrder !== undefined
        ? patch.pinnedOrder
        : nextPinned
          ? current.pinnedOrder
          : null;
    const next: SessionSummary = {
      ...current,
      acpSessionId: patch.acpSessionId !== undefined ? patch.acpSessionId : current.acpSessionId,
      title: patch.title ?? current.title,
      status: patch.status ?? current.status,
      unread: patch.unread ?? current.unread,
      archived: patch.archived ?? current.archived,
      pinned: nextPinned,
      pinnedOrder: nextPinnedOrder,
      resolved: patch.resolved ?? current.resolved,
      configOptions: patch.configOptions ?? current.configOptions,
      touchedFiles: patch.touchedFiles ?? current.touchedFiles,
      contextUsage: patch.contextUsage !== undefined ? patch.contextUsage : current.contextUsage,
      updatedAt: nextUpdatedAt,
    };
    this.db.run(
      `UPDATE sessions
       SET acp_session_id = ?, title = ?, title_locked = CASE WHEN ? = 1 THEN 1 ELSE title_locked END, status = ?, unread = ?, archived = ?, pinned = ?, pinned_order = ?, resolved = ?, config_options = ?, touched_files = ?, context_usage = ?, updated_at = ?
       WHERE id = ?`,
      [
        next.acpSessionId,
        next.title,
        patch.lockTitle ? 1 : 0,
        next.status,
        next.unread ? 1 : 0,
        next.archived ? 1 : 0,
        next.pinned ? 1 : 0,
        next.pinnedOrder,
        next.resolved ? 1 : 0,
        JSON.stringify(next.configOptions),
        JSON.stringify(next.touchedFiles),
        next.contextUsage ? JSON.stringify(next.contextUsage) : null,
        nextUpdatedAt,
        id,
      ],
    );
    return next;
  }

  setSessionPinned(id: string, pinned: boolean): SessionSummary | null {
    const current = this.getSession(id);
    if (!current) {
      return null;
    }
    if (pinned) {
      if (current.pinned) {
        return current;
      }
      const row = this.db
        .query<{ next_order: number }, []>(
          "SELECT COALESCE(MAX(pinned_order), -1) + 1 AS next_order FROM sessions WHERE pinned = 1",
        )
        .get();
      const nextOrder = row?.next_order ?? 0;
      return this.updateSession(id, { pinned: true, pinnedOrder: nextOrder });
    }
    return this.updateSession(id, { pinned: false, pinnedOrder: null });
  }

  reorderPinnedSessions(sessionIds: string[]): SessionSummary[] {
    const pinnedRows = this.db
      .query<SessionRow, []>(
        "SELECT * FROM sessions WHERE pinned = 1 ORDER BY COALESCE(pinned_order, 0) ASC, created_at ASC",
      )
      .all();
    const pinnedById = new Map(pinnedRows.map((r) => [r.id, r]));
    const orderedIds: string[] = [];
    const seen = new Set<string>();
    for (const id of sessionIds) {
      if (pinnedById.has(id) && !seen.has(id)) {
        seen.add(id);
        orderedIds.push(id);
      }
    }
    for (const row of pinnedRows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        orderedIds.push(row.id);
      }
    }
    const stmt = this.db.prepare("UPDATE sessions SET pinned_order = ? WHERE id = ?");
    const tx = this.db.transaction((ids: string[]) => {
      ids.forEach((id, idx) => {
        stmt.run(idx, id);
      });
    });
    try {
      tx(orderedIds);
    } finally {
      stmt.finalize();
    }
    return orderedIds
      .map((id) => this.getSession(id))
      .filter((s): s is SessionSummary => s !== null);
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
      this.db.run("UPDATE sessions SET updated_at = ?, resolved = 0 WHERE id = ?", [ts, sessionId]);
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
    return rows.map((row) => this.toEvent(row));
  }

  listEventTail(
    sessionId: string,
    opts: { beforeSeq?: number; limit: number },
  ): SessionEventsPage {
    const limit = Math.max(1, Math.floor(opts.limit));
    const beforeSeq = opts.beforeSeq ?? null;
    const stmt = this.db.prepare<EventRow, [string, number | null, number | null]>(
      `SELECT seq, session_id, ts, type, payload
       FROM events
       WHERE session_id = ? AND (? IS NULL OR seq < ?)
         AND (
           type IN ('user_message', 'agent_message_chunk', 'agent_question', 'error', 'tool_call', 'tool_call_update')
           OR (type = 'turn_end' AND COALESCE(json_extract(payload, '$.stopReason'), 'end_turn') NOT IN ('end_turn', 'error'))
         )
       ORDER BY seq DESC`,
    );

    const collected: SessionEvent[] = [];
    let messageCount = 0;
    let inAssistantRun = false;
    let hasMore = false;

    try {
      for (const row of stmt.iterate(sessionId, beforeSeq, beforeSeq)) {
        if (row.type === "tool_call" || row.type === "tool_call_update" || row.type === "turn_end") {
          if (messageCount >= limit && !inAssistantRun) {
            hasMore = true;
            break;
          }
        } else if (row.type === "agent_message_chunk") {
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

        collected.push(this.toEvent(row));
      }
    } finally {
      stmt.finalize();
    }

    collected.reverse();
    return { events: collected, hasMore };
  }

  searchSessionMessages(query: string, limit = 20): SessionSearchMatch[] {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      return [];
    }
    const lowerQuery = trimmed.toLowerCase();
    const maxRows = Math.min(Math.max(limit * 10, 50), 500);
    const rows = this.db
      .query<
        {
          session_id: string;
          workspace_id: string;
          title: string;
          ts: number;
          type: string;
          text: string;
        },
        [string, number]
      >(
        `SELECT e.session_id, s.workspace_id, s.title, e.ts, e.type,
                json_extract(e.payload, '$.text') AS text
         FROM events e
         JOIN sessions s ON s.id = e.session_id
         WHERE e.type IN ('user_message', 'agent_message_chunk')
           AND instr(lower(json_extract(e.payload, '$.text')), ?) > 0
         ORDER BY e.ts DESC, e.seq DESC
         LIMIT ?`,
      )
      .all(lowerQuery, maxRows);

    const seen = new Set<string>();
    const matches: SessionSearchMatch[] = [];
    for (const row of rows) {
      if (seen.has(row.session_id) || typeof row.text !== "string") {
        continue;
      }
      seen.add(row.session_id);
      const compact = row.text.replace(/\s+/g, " ").trim();
      const idx = compact.toLowerCase().indexOf(lowerQuery);
      const radius = 56;
      const start = idx === -1 ? 0 : Math.max(0, idx - radius);
      const end = idx === -1 ? Math.min(compact.length, 120) : Math.min(compact.length, idx + trimmed.length + radius);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < compact.length ? "…" : "";
      matches.push({
        sessionId: row.session_id,
        workspaceId: row.workspace_id,
        title: row.title,
        snippet: `${prefix}${compact.slice(start, end)}${suffix}`,
        matchedAt: row.ts,
        eventType: row.type === "user_message" ? "user_message" : "agent_message",
      });
      if (matches.length >= limit) {
        break;
      }
    }
    return matches;
  }

  addSessionCommit(sessionId: string, repoPath: string, changeId: string): boolean {
    const normChange = changeId.trim();
    if (!normChange) {
      return false;
    }
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO session_commits (repo_path, change_id, session_id, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(pathKey(repoPath), normChange, sessionId, Date.now());
    return res.changes > 0;
  }

  listSessionCommits(sessionId: string): Array<{ repoPath: string; changeId: string; createdAt: number }> {
    return this.db
      .query<{ repo_path: string; change_id: string; created_at: number }, [string]>(
        `SELECT repo_path, change_id, created_at
         FROM session_commits
         WHERE session_id = ?
         ORDER BY created_at DESC`,
      )
      .all(sessionId)
      .map((r) => ({ repoPath: r.repo_path, changeId: r.change_id, createdAt: r.created_at }));
  }

  listSessionCommitsForWorkspace(
    workspaceId: string,
  ): Array<{ sessionId: string; repoPath: string; changeId: string }> {
    return this.db
      .query<{ session_id: string; repo_path: string; change_id: string }, [string]>(
        `SELECT sc.session_id, sc.repo_path, sc.change_id
         FROM session_commits sc
         JOIN sessions s ON s.id = sc.session_id
         WHERE s.workspace_id = ? AND s.archived = 0`,
      )
      .all(workspaceId)
      .map((r) => ({ sessionId: r.session_id, repoPath: r.repo_path, changeId: r.change_id }));
  }
}
