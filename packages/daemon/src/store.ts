import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import path from "node:path";
import type {
  ArtifactShare,
  ConfigOption,
  ContextUsage,
  Schedule,
  ScheduleRun,
  ScheduleRunStatus,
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
  backdrop_updated_at: number | null;
  icon_updated_at: number | null;
  icon_mask: number;
  created_at: number;
  updated_at: number;
}

interface SessionRow {
  id: string;
  workspace_id: string;
  acp_session_id: string | null;
  cwd: string | null;
  schedule_id: string | null;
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

interface ScheduleRow {
  id: string;
  workspace_id: string;
  session_id: string | null;
  name: string;
  prompt: string;
  cron: string;
  enabled: number;
  cwd: string | null;
  config_options: string;
  next_run_at: number | null;
  last_run_at: number | null;
  created_at: number;
  updated_at: number;
}

interface ScheduleRunRow {
  id: string;
  schedule_id: string;
  session_id: string | null;
  status: string;
  scheduled_for: number;
  started_at: number;
  finished_at: number | null;
  error: string | null;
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
        backdrop_updated_at INTEGER,
        icon_updated_at INTEGER,
        icon_mask INTEGER NOT NULL DEFAULT 0,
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

      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        cron TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        cwd TEXT,
        config_options TEXT NOT NULL DEFAULT '{}',
        next_run_at INTEGER,
        last_run_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_schedules_enabled_next ON schedules(enabled, next_run_at);

      CREATE TABLE IF NOT EXISTS schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        status TEXT NOT NULL,
        scheduled_for INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        error TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule_started
        ON schedule_runs(schedule_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS artifact_shares (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        artifact_name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(session_id, artifact_name)
      );

      CREATE INDEX IF NOT EXISTS idx_artifact_shares_session ON artifact_shares(session_id);

      CREATE TABLE IF NOT EXISTS artifact_titles (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        artifact_name TEXT NOT NULL,
        title TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, artifact_name)
      );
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
    if (!wsCols.has("backdrop_updated_at")) {
      this.db.run("ALTER TABLE workspaces ADD COLUMN backdrop_updated_at INTEGER");
    }
    if (!wsCols.has("icon_updated_at")) {
      this.db.run("ALTER TABLE workspaces ADD COLUMN icon_updated_at INTEGER");
    }
    if (!wsCols.has("icon_mask")) {
      this.db.run("ALTER TABLE workspaces ADD COLUMN icon_mask INTEGER NOT NULL DEFAULT 0");
    }

    // Migrate existing databases to add per-schedule columns.
    const schedCols = new Set(
      this.db
        .query<{ name: string }, []>("PRAGMA table_info(schedules)")
        .all()
        .map((c) => c.name),
    );
    if (!schedCols.has("session_id")) {
      this.db.run("ALTER TABLE schedules ADD COLUMN session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL");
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
      ["schedule_id", "TEXT"],
    ];
    for (const [col, def] of migrations) {
      if (!cols.has(col)) {
        this.db.run(`ALTER TABLE sessions ADD COLUMN ${col} ${def}`);
      }
    }

    // Any session left in "running" or "needs_approval" from a previous daemon crash resets to idle.
    this.db.run("UPDATE sessions SET status = 'idle' WHERE status IN ('running', 'needs_approval')");
    this.db.run(
      "UPDATE schedule_runs SET status = 'failed', finished_at = ?, error = COALESCE(error, 'Daemon restarted while run was active') WHERE status = 'running'",
      [Date.now()],
    );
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
      backdropUpdatedAt: row.backdrop_updated_at ?? null,
      iconUpdatedAt: row.icon_updated_at ?? null,
      iconMask: row.icon_mask === 1,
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
      scheduleId: row.schedule_id ?? null,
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

  updateWorkspacePath(id: string, rawPath: string): Workspace | null {
    const existing = this.getWorkspace(id);
    if (!existing) {
      return null;
    }
    const resolved = path.resolve(rawPath);
    const conflict = this.db
      .query<{ id: string }, [string, string]>(
        "SELECT id FROM workspaces WHERE lower(path) = lower(?) AND id != ?",
      )
      .get(resolved, id);
    if (conflict) {
      throw new Error("A project already exists for that directory");
    }
    const now = Date.now();
    this.db.run("UPDATE workspaces SET path = ?, updated_at = ? WHERE id = ?", [
      resolved,
      now,
      id,
    ]);
    return { ...existing, path: resolved, updatedAt: now };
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

  setWorkspaceImageUpdatedAt(
    id: string,
    kind: "backdrop" | "icon",
    updatedAt: number | null,
    iconMask = false,
  ): Workspace | null {
    const existing = this.getWorkspace(id);
    if (!existing) {
      return null;
    }
    const now = Date.now();
    if (kind === "backdrop") {
      this.db.run("UPDATE workspaces SET backdrop_updated_at = ?, updated_at = ? WHERE id = ?", [
        updatedAt,
        now,
        id,
      ]);
      return { ...existing, backdropUpdatedAt: updatedAt, updatedAt: now };
    }
    const nextMask = updatedAt !== null && iconMask;
    this.db.run(
      "UPDATE workspaces SET icon_updated_at = ?, icon_mask = ?, updated_at = ? WHERE id = ?",
      [updatedAt, nextMask ? 1 : 0, now, id],
    );
    return { ...existing, iconUpdatedAt: updatedAt, iconMask: nextMask, updatedAt: now };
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
    scheduleId?: string | null,
  ): SessionSummary {
    const id = crypto.randomUUID();
    const now = Date.now();
    const resolvedCwd = cwd ? path.resolve(cwd) : null;
    this.db.run(
      `INSERT INTO sessions (id, workspace_id, acp_session_id, cwd, schedule_id, title, title_locked, status, unread, archived, config_options, touched_files, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, 'idle', 0, 0, '[]', '[]', ?, ?)`,
      [id, workspaceId, resolvedCwd, scheduleId ?? null, title, lockTitle ? 1 : 0, now, now],
    );
    this.db.run("UPDATE workspaces SET updated_at = ? WHERE id = ?", [now, workspaceId]);
    return this.getSession(id)!;
  }

  updateSession(
    id: string,
    patch: Partial<{
      acpSessionId: string | null;
      cwd: string | null;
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
    const nextCwd =
      patch.cwd !== undefined ? (patch.cwd ? path.resolve(patch.cwd) : null) : current.cwd;
    const next: SessionSummary = {
      ...current,
      acpSessionId: patch.acpSessionId !== undefined ? patch.acpSessionId : current.acpSessionId,
      cwd: nextCwd,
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
       SET acp_session_id = ?, cwd = ?, title = ?, title_locked = CASE WHEN ? = 1 THEN 1 ELSE title_locked END, status = ?, unread = ?, archived = ?, pinned = ?, pinned_order = ?, resolved = ?, config_options = ?, touched_files = ?, context_usage = ?, updated_at = ?
       WHERE id = ?`,
      [
        next.acpSessionId,
        next.cwd,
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

  private toScheduleRun(row: ScheduleRunRow): ScheduleRun {
    return {
      id: row.id,
      scheduleId: row.schedule_id,
      sessionId: row.session_id,
      status: row.status as ScheduleRunStatus,
      scheduledFor: row.scheduled_for,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      error: row.error,
    };
  }

  private toSchedule(row: ScheduleRow, lastRun: ScheduleRun | null): Schedule {
    let configOptions: Record<string, string> = {};
    try {
      const parsed = JSON.parse(row.config_options);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        configOptions = parsed as Record<string, string>;
      }
    } catch {
      // Ignore malformed config JSON
    }
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      sessionId: row.session_id ?? null,
      name: row.name,
      prompt: row.prompt,
      cron: row.cron,
      enabled: row.enabled === 1,
      cwd: row.cwd ?? null,
      configOptions,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRun,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private getLatestRunMap(): Map<string, ScheduleRun> {
    const rows = this.db
      .query<ScheduleRunRow, []>(
        `SELECT r.*
         FROM schedule_runs r
         INNER JOIN (
           SELECT schedule_id, MAX(started_at) AS max_started
           FROM schedule_runs
           GROUP BY schedule_id
         ) latest
         ON r.schedule_id = latest.schedule_id AND r.started_at = latest.max_started`,
      )
      .all();
    const map = new Map<string, ScheduleRun>();
    for (const row of rows) {
      if (!map.has(row.schedule_id)) {
        map.set(row.schedule_id, this.toScheduleRun(row));
      }
    }
    return map;
  }

  listSchedules(workspaceId?: string): Schedule[] {
    const rows = workspaceId
      ? this.db
          .query<ScheduleRow, [string]>(
            "SELECT * FROM schedules WHERE workspace_id = ? ORDER BY created_at DESC",
          )
          .all(workspaceId)
      : this.db
          .query<ScheduleRow, []>("SELECT * FROM schedules ORDER BY created_at DESC")
          .all();
    const latestMap = this.getLatestRunMap();
    return rows.map((r) => this.toSchedule(r, latestMap.get(r.id) ?? null));
  }

  getSchedule(id: string): Schedule | null {
    const row = this.db
      .query<ScheduleRow, [string]>("SELECT * FROM schedules WHERE id = ?")
      .get(id);
    if (!row) {
      return null;
    }
    const lastRunRow = this.db
      .query<ScheduleRunRow, [string]>(
        "SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC LIMIT 1",
      )
      .get(id);
    return this.toSchedule(row, lastRunRow ? this.toScheduleRun(lastRunRow) : null);
  }

  createSchedule(input: {
    workspaceId: string;
    sessionId?: string | null;
    name: string;
    prompt: string;
    cron: string;
    enabled?: boolean;
    cwd?: string | null;
    configOptions?: Record<string, string>;
    nextRunAt: number | null;
  }): Schedule {
    const id = crypto.randomUUID();
    const now = Date.now();
    const resolvedCwd = input.cwd ? path.resolve(input.cwd) : null;
    const enabled = input.enabled !== false;
    this.db.run(
      `INSERT INTO schedules (id, workspace_id, session_id, name, prompt, cron, enabled, cwd, config_options, next_run_at, last_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      [
        id,
        input.workspaceId,
        input.sessionId ?? null,
        input.name.trim(),
        input.prompt,
        input.cron.trim(),
        enabled ? 1 : 0,
        resolvedCwd,
        JSON.stringify(input.configOptions ?? {}),
        input.nextRunAt,
        now,
        now,
      ],
    );
    return this.getSchedule(id)!;
  }

  updateSchedule(
    id: string,
    patch: Partial<{
      workspaceId: string;
      sessionId: string | null;
      name: string;
      prompt: string;
      cron: string;
      enabled: boolean;
      cwd: string | null;
      configOptions: Record<string, string>;
      nextRunAt: number | null;
      lastRunAt: number | null;
    }>,
  ): Schedule | null {
    const current = this.getSchedule(id);
    if (!current) {
      return null;
    }
    const nextWorkspaceId = patch.workspaceId ?? current.workspaceId;
    const nextSessionId = patch.sessionId !== undefined ? patch.sessionId : current.sessionId;
    const nextName = patch.name !== undefined ? patch.name.trim() : current.name;
    const nextPrompt = patch.prompt ?? current.prompt;
    const nextCron = patch.cron !== undefined ? patch.cron.trim() : current.cron;
    const nextEnabled = patch.enabled ?? current.enabled;
    const nextCwd =
      patch.cwd !== undefined ? (patch.cwd ? path.resolve(patch.cwd) : null) : current.cwd;
    const nextConfig = patch.configOptions ?? current.configOptions;
    const nextRunAt = patch.nextRunAt !== undefined ? patch.nextRunAt : current.nextRunAt;
    const nextLastRunAt = patch.lastRunAt !== undefined ? patch.lastRunAt : current.lastRunAt;
    const now = Date.now();
    this.db.run(
      `UPDATE schedules
       SET workspace_id = ?, session_id = ?, name = ?, prompt = ?, cron = ?, enabled = ?, cwd = ?, config_options = ?, next_run_at = ?, last_run_at = ?, updated_at = ?
       WHERE id = ?`,
      [
        nextWorkspaceId,
        nextSessionId,
        nextName,
        nextPrompt,
        nextCron,
        nextEnabled ? 1 : 0,
        nextCwd,
        JSON.stringify(nextConfig),
        nextRunAt,
        nextLastRunAt,
        now,
        id,
      ],
    );
    return this.getSchedule(id);
  }

  deleteSchedule(id: string): boolean {
    const res = this.db.run("DELETE FROM schedules WHERE id = ?", [id]);
    return res.changes > 0;
  }

  listScheduleRuns(scheduleId: string, limit = 30): ScheduleRun[] {
    const rows = this.db
      .query<ScheduleRunRow, [string, number]>(
        "SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC LIMIT ?",
      )
      .all(scheduleId, limit);
    return rows.map((r) => this.toScheduleRun(r));
  }

  createScheduleRun(input: {
    scheduleId: string;
    sessionId: string | null;
    status: ScheduleRunStatus;
    scheduledFor: number;
    startedAt: number;
    finishedAt?: number | null;
    error?: string | null;
  }): ScheduleRun {
    const id = crypto.randomUUID();
    this.db.run(
      `INSERT INTO schedule_runs (id, schedule_id, session_id, status, scheduled_for, started_at, finished_at, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.scheduleId,
        input.sessionId,
        input.status,
        input.scheduledFor,
        input.startedAt,
        input.finishedAt ?? null,
        input.error ?? null,
      ],
    );
    const row = this.db
      .query<ScheduleRunRow, [string]>("SELECT * FROM schedule_runs WHERE id = ?")
      .get(id)!;
    return this.toScheduleRun(row);
  }

  finishScheduleRun(
    id: string,
    status: Exclude<ScheduleRunStatus, "running">,
    finishedAt: number,
    error: string | null = null,
  ): ScheduleRun | null {
    this.db.run(
      "UPDATE schedule_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?",
      [status, finishedAt, error, id],
    );
    const row = this.db
      .query<ScheduleRunRow, [string]>("SELECT * FROM schedule_runs WHERE id = ?")
      .get(id);
    return row ? this.toScheduleRun(row) : null;
  }

  private slugifyArtifactTitle(title: string): string {
    return title
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  }

  private allocateShareId(title: string | null, currentId?: string): string {
    const slug = title ? this.slugifyArtifactTitle(title) : "";
    if (!slug) {
      return crypto.randomBytes(16).toString("base64url");
    }
    let candidate = slug;
    let suffix = 2;
    while (true) {
      if (candidate === currentId) {
        return candidate;
      }
      const existing = this.db
        .query<{ id: string }, [string]>("SELECT id FROM artifact_shares WHERE id = ?")
        .get(candidate);
      if (!existing) {
        return candidate;
      }
      candidate = `${slug}-${suffix}`;
      suffix += 1;
    }
  }

  getOrCreateArtifactShare(sessionId: string, artifactName: string): ArtifactShare {
    const existing = this.db
      .query<{ id: string; session_id: string; artifact_name: string; created_at: number }, [string, string]>(
        "SELECT id, session_id, artifact_name, created_at FROM artifact_shares WHERE session_id = ? AND artifact_name = ?",
      )
      .get(sessionId, artifactName);
    if (existing) {
      return {
        id: existing.id,
        sessionId: existing.session_id,
        artifactName: existing.artifact_name,
        createdAt: existing.created_at,
      };
    }
    const title = this.getArtifactTitle(sessionId, artifactName);
    const id = this.allocateShareId(title);
    const createdAt = Date.now();
    this.db.run(
      "INSERT INTO artifact_shares (id, session_id, artifact_name, created_at) VALUES (?, ?, ?, ?)",
      [id, sessionId, artifactName, createdAt],
    );
    return { id, sessionId, artifactName, createdAt };
  }

  getArtifactShare(shareId: string): ArtifactShare | null {
    const row = this.db
      .query<{ id: string; session_id: string; artifact_name: string; created_at: number }, [string]>(
        "SELECT id, session_id, artifact_name, created_at FROM artifact_shares WHERE id = ?",
      )
      .get(shareId);
    return row
      ? {
          id: row.id,
          sessionId: row.session_id,
          artifactName: row.artifact_name,
          createdAt: row.created_at,
        }
      : null;
  }

  listArtifactShares(sessionId: string): ArtifactShare[] {
    return this.db
      .query<{ id: string; session_id: string; artifact_name: string; created_at: number }, [string]>(
        "SELECT id, session_id, artifact_name, created_at FROM artifact_shares WHERE session_id = ? ORDER BY created_at DESC",
      )
      .all(sessionId)
      .map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        artifactName: row.artifact_name,
        createdAt: row.created_at,
      }));
  }

  deleteArtifactShare(shareId: string): boolean {
    const res = this.db.query("DELETE FROM artifact_shares WHERE id = ?").run(shareId);
    return res.changes > 0;
  }

  setArtifactTitle(
    sessionId: string,
    artifactName: string,
    title: string | null,
  ): { title: string | null; share: ArtifactShare | null } {
    const trimmed = title?.trim() ?? "";
    let nextTitle: string | null;
    if (!trimmed) {
      this.db
        .query("DELETE FROM artifact_titles WHERE session_id = ? AND artifact_name = ?")
        .run(sessionId, artifactName);
      nextTitle = null;
    } else {
      this.db.run(
        `INSERT INTO artifact_titles (session_id, artifact_name, title, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, artifact_name) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at`,
        [sessionId, artifactName, trimmed, Date.now()],
      );
      nextTitle = trimmed;
    }

    const existing = this.db
      .query<{ id: string; session_id: string; artifact_name: string; created_at: number }, [string, string]>(
        "SELECT id, session_id, artifact_name, created_at FROM artifact_shares WHERE session_id = ? AND artifact_name = ?",
      )
      .get(sessionId, artifactName);
    if (!existing) {
      return { title: nextTitle, share: null };
    }
    const nextId = this.allocateShareId(nextTitle, existing.id);
    if (nextId !== existing.id) {
      this.db.run("UPDATE artifact_shares SET id = ? WHERE id = ?", [nextId, existing.id]);
    }
    return {
      title: nextTitle,
      share: {
        id: nextId,
        sessionId: existing.session_id,
        artifactName: existing.artifact_name,
        createdAt: existing.created_at,
      },
    };
  }

  getArtifactTitle(sessionId: string, artifactName: string): string | null {
    const row = this.db
      .query<{ title: string }, [string, string]>(
        "SELECT title FROM artifact_titles WHERE session_id = ? AND artifact_name = ?",
      )
      .get(sessionId, artifactName);
    return row?.title ?? null;
  }

  getArtifactTitles(sessionId: string): Map<string, string> {
    const rows = this.db
      .query<{ artifact_name: string; title: string }, [string]>(
        "SELECT artifact_name, title FROM artifact_titles WHERE session_id = ?",
      )
      .all(sessionId);
    return new Map(rows.map((r) => [r.artifact_name, r.title]));
  }
}
