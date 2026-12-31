import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  errorMessage,
  type AcpListedSession,
  type ConfigOption,
  type PendingApproval,
  type PromptPayload,
  type SessionEventPayload,
  type SessionStatus,
  type SessionSummary,
  type WsServerMessage,
} from "@lagrange/shared";
import {
  AcpClient,
  type AcpClientCallbacks,
  type AcpMcpServerConfig,
  type AcpSessionHandle,
} from "./acp-client";
import { logLine } from "./logger";
import {
  getAntigravityIndexSignature,
  readAntigravityConversationProjects,
  readAntigravityProjects,
  readAntigravityUpdatedAt,
  readAntigravityWorkspaceMap,
  readHiddenAntigravityIds,
  readRecentAntigravityConversations,
} from "./antigravity-index";
import {
  applyTranscriptModelToConfigOptions,
  getAntigravityTranscriptMtime,
  parseTranscriptModel,
  readAntigravityTranscript,
  readAntigravityTranscriptModel,
} from "./antigravity-transcript";
import type { DaemonConfig } from "./config";
import { removeWorkspaceWorktree } from "./git";
import { getSessionArtifactsDir } from "./http-helpers";
import { LAGRANGE_SYSTEM_PROMPT_APPEND } from "./mcp-server";
import { MockAcpSession } from "./mock-acp";
import { cleanAgyConversation } from "./proc";
import type { Store } from "./store";
import { generateTitleForPrompt } from "./title-generator";
import { errorDetail, pathKey, truncateTitle } from "./utils";
import { loadWorkspaceMcpServers } from "./workspace-mcp";

const REWRITE_ARTIFACT_EXTS = new Set([".md", ".html", ".htm"]);

export function copySessionArtifacts(
  srcRoot: string,
  dstRoot: string,
  sourceAcpSessionId: string,
  targetAcpSessionId: string,
): void {
  if (!existsSync(srcRoot)) {
    return;
  }
  const copyDir = (srcDir: string, dstDir: string, isRoot: boolean) => {
    const entries = readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      if (isRoot && entry.name === ".system_generated") {
        continue;
      }
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        mkdirSync(dstPath, { recursive: true });
        copyDir(srcPath, dstPath, false);
      } else if (entry.isFile()) {
        mkdirSync(dstDir, { recursive: true });
        const ext = path.extname(entry.name).toLowerCase();
        if (REWRITE_ARTIFACT_EXTS.has(ext)) {
          const text = readFileSync(srcPath, "utf8");
          writeFileSync(dstPath, text.replaceAll(sourceAcpSessionId, targetAcpSessionId), "utf8");
        } else {
          copyFileSync(srcPath, dstPath);
        }
      }
    }
  };
  copyDir(srcRoot, dstRoot, true);
}

interface LiveSession {
  handle: AcpSessionHandle | null;
  spawning: Promise<AcpSessionHandle> | null;
  setupPromise: Promise<void> | null;
  statusText: string | null;
  running: boolean;
  autoCompacting: boolean;
  compacting: boolean;
  turnRanPush: boolean;
  turnAskedQuestion: boolean;
  mutatingToolCalls: Map<string, boolean>;
  queue: PromptPayload[];
  pendingApproval: PendingApproval | null;
  approvalResolver: ((optionId: string) => void) | null;
  pendingConfig: Record<string, string> | null;
  lastLocalTurnAt: number;
  lastLocalUserText: string | null;
  lastActiveAt: number;
  lastActiveSeq: number;
}

const PUSH_CMD_RE = /\b(?:git\s+push|jj\s+git\s+push)\b/i;
const JJ_NEW_CMD_RE = /\bjj\s+(?:(?:-R|--repository)\s+\S+\s+)?new\b/i;
const JJ_MUTATE_CMD_RE = /\bjj\s+(?:(?:-R|--repository)\s+\S+\s+)?(?:new|commit|describe|split|squash|edit)\b/i;

function toolCommandText(ev: { title?: string; rawInput?: unknown }): string {
  const parts: string[] = [];
  if (ev.title) {
    parts.push(ev.title);
  }
  if (ev.rawInput && typeof ev.rawInput === "object") {
    const input = ev.rawInput as Record<string, unknown>;
    for (const key of ["CommandLine", "command", "cmd"]) {
      if (typeof input[key] === "string") {
        parts.push(input[key]);
      }
    }
  }
  return parts.join(" ");
}

function isCompactPrompt(text: string): boolean {
  return /^\/compact(?:\s|$)/i.test(text.trim());
}

const DEFAULT_MAX_IDLE_HANDLES = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 20 * 60_000;
const DEFAULT_REAP_INTERVAL_MS = 60_000;

export interface SessionManagerOptions {
  maxIdleHandles?: number;
  idleTimeoutMs?: number;
  reapIntervalMs?: number;
  now?: () => number;
  onSessionIdle?: () => void;
  onSessionTurnFinished?: (info: {
    sessionId: string;
    status: SessionStatus;
    error?: string;
  }) => void;
  onSessionRepoMutation?: (info: {
    sessionId: string;
    workspaceId: string;
    cwd: string;
    allowEmpty: boolean;
  }) => void;
  onGitDirty?: (info: { workspaceId: string; sessionId?: string }) => void;
  createHandle?: (opts: {
    sessionId: string;
    cwd: string;
    resumeAcpSessionId: string | null;
    forkFromAcpSessionId?: string | null;
    loadHistory: boolean;
    callbacks: AcpClientCallbacks;
  }) => Promise<AcpSessionHandle> | AcpSessionHandle;
}

function deriveTitle(text: string): string {
  const firstLine = text.trim().split(/\r?\n/)[0] ?? "";
  return truncateTitle(firstLine, "New session");
}

function resolveSessionCwd(sessionCwd: string | null | undefined, workspacePath: string): string {
  return sessionCwd && existsSync(sessionCwd) ? sessionCwd : workspacePath;
}

export interface DaemonConnectionInfo {
  url: string;
  token: string;
}

export class SessionManager {
  private live = new Map<string, LiveSession>();
  private transcriptMtime = new Map<string, number>();
  private lastIndexSig = "";
  private lastActiveSeq = 0;
  private maxIdleHandles: number;
  private idleTimeoutMs: number;
  private reapIntervalMs: number;
  private now: () => number;
  private onSessionIdle?: () => void;
  private onSessionTurnFinished?: SessionManagerOptions["onSessionTurnFinished"];
  private onSessionRepoMutation?: SessionManagerOptions["onSessionRepoMutation"];
  private onGitDirty?: SessionManagerOptions["onGitDirty"];
  private createHandleOverride?: SessionManagerOptions["createHandle"];
  private reapTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private store: Store,
    private config: DaemonConfig,
    private broadcast: (msg: WsServerMessage, sessionId?: string) => void,
    private getDaemonConnection?: () => DaemonConnectionInfo | null,
    options?: SessionManagerOptions,
  ) {
    this.maxIdleHandles = Math.max(0, options?.maxIdleHandles ?? DEFAULT_MAX_IDLE_HANDLES);
    this.idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.reapIntervalMs = options?.reapIntervalMs ?? DEFAULT_REAP_INTERVAL_MS;
    this.now = options?.now ?? Date.now;
    this.onSessionIdle = options?.onSessionIdle;
    this.onSessionTurnFinished = options?.onSessionTurnFinished;
    this.onSessionRepoMutation = options?.onSessionRepoMutation;
    this.onGitDirty = options?.onGitDirty;
    this.createHandleOverride = options?.createHandle;

    if (this.reapIntervalMs > 0) {
      this.reapTimer = setInterval(() => {
        this.reapIdleHandles();
      }, this.reapIntervalMs);
      this.reapTimer.unref?.();
    }
  }

  private getLive(sessionId: string): LiveSession {
    let entry = this.live.get(sessionId);
    if (!entry) {
      entry = {
        handle: null,
        spawning: null,
        setupPromise: null,
        statusText: null,
        running: false,
        autoCompacting: false,
        compacting: false,
        turnRanPush: false,
        turnAskedQuestion: false,
        mutatingToolCalls: new Map(),
        queue: [],
        pendingApproval: null,
        approvalResolver: null,
        pendingConfig: null,
        lastLocalTurnAt: 0,
        lastLocalUserText: null,
        lastActiveAt: 0,
        lastActiveSeq: 0,
      };
      this.live.set(sessionId, entry);
    }
    return entry;
  }

  private touchLive(live: LiveSession): void {
    live.lastActiveAt = this.now();
    live.lastActiveSeq = ++this.lastActiveSeq;
  }

  private isEvictable(live: LiveSession): boolean {
    return Boolean(
      live.handle &&
        !live.running &&
        !live.spawning &&
        live.queue.length === 0 &&
        !live.pendingApproval,
    );
  }

  private closeIdleHandle(
    sessionId: string,
    live: LiveSession,
    reason: "lru" | "idle-timeout",
  ): void {
    const handle = live.handle;
    if (!handle) return;
    live.handle = null;
    logLine("INFO", `Closing idle ACP handle (session=${sessionId}, reason=${reason})`);
    handle.close();
  }

  reapIdleHandles(): void {
    const now = this.now();
    const idle: Array<{ sessionId: string; live: LiveSession }> = [];
    for (const [sessionId, live] of this.live) {
      if (!this.isEvictable(live)) {
        continue;
      }
      if (this.idleTimeoutMs >= 0 && now - live.lastActiveAt >= this.idleTimeoutMs) {
        this.closeIdleHandle(sessionId, live, "idle-timeout");
      } else {
        idle.push({ sessionId, live });
      }
    }

    if (idle.length <= this.maxIdleHandles) {
      return;
    }

    idle.sort(
      (a, b) =>
        b.live.lastActiveAt - a.live.lastActiveAt || b.live.lastActiveSeq - a.live.lastActiveSeq,
    );
    for (const entry of idle.slice(this.maxIdleHandles)) {
      this.closeIdleHandle(entry.sessionId, entry.live, "lru");
    }
  }

  listActiveSessions(): SessionSummary[] {
    const active: SessionSummary[] = [];
    for (const [sessionId, live] of this.live) {
      if (
        live.running ||
        live.spawning ||
        live.setupPromise ||
        live.pendingApproval ||
        live.queue.length > 0
      ) {
        const s = this.getSession(sessionId);
        if (s) {
          active.push(s);
        }
      }
    }
    return active;
  }

  hasLiveHandle(sessionId: string): boolean {
    return Boolean(this.live.get(sessionId)?.handle);
  }

  private hydrateSummary(summary: SessionSummary): SessionSummary {
    const live = this.live.get(summary.id);
    if (!live) return summary;
    return {
      ...summary,
      statusText: live.statusText,
      queuedCount: live.queue.length,
      pendingApproval: live.pendingApproval,
    };
  }

  listSessions(workspaceId?: string): SessionSummary[] {
    return this.store.listSessions(workspaceId).map((s) => this.hydrateSummary(s));
  }

  getSession(sessionId: string): SessionSummary | null {
    const s = this.store.getSession(sessionId);
    return s ? this.hydrateSummary(s) : null;
  }

  createSession(
    workspaceId: string,
    title?: string,
    initialConfig?: Record<string, string>,
    cwd?: string | null,
    lockTitle = false,
    scheduleId?: string | null,
  ): SessionSummary {
    let created = this.store.createSession(workspaceId, title, cwd, lockTitle, scheduleId);
    if (initialConfig && Object.keys(initialConfig).length > 0) {
      this.getLive(created.id).pendingConfig = { ...initialConfig };
      const fallback = this.getFallbackConfigOptions();
      if (fallback.length > 0) {
        const seeded = fallback.map((opt) =>
          opt.id in initialConfig ? { ...opt, currentValue: initialConfig[opt.id]! } : opt,
        );
        created = this.store.updateSession(created.id, { configOptions: seeded }) ?? created;
      }
    }
    this.broadcast({ type: "session_updated", session: created });
    return created;
  }

  async spawnForkedHandle(
    sessionId: string,
    sourceSessionId: string,
    sourceAcpSessionId: string | null,
    copyArtifacts: boolean,
  ): Promise<void> {
    if (sourceAcpSessionId || this.config.mock) {
      await this.ensureHandle(sessionId, false, sourceAcpSessionId);
    }
    const forked = this.store.getSession(sessionId);
    if (
      !copyArtifacts ||
      !sourceAcpSessionId ||
      !forked?.acpSessionId ||
      forked.acpSessionId === sourceAcpSessionId
    ) {
      return;
    }
    try {
      copySessionArtifacts(
        getSessionArtifactsDir(this.config.appDataDir, sourceAcpSessionId),
        getSessionArtifactsDir(this.config.appDataDir, forked.acpSessionId),
        sourceAcpSessionId,
        forked.acpSessionId,
      );
      for (const [name, title] of this.store.getArtifactTitles(sourceSessionId)) {
        this.store.setArtifactTitle(sessionId, name, title);
      }
    } catch (err) {
      logLine(
        "WARN",
        `Failed to copy artifacts on fork (${sourceSessionId} -> ${sessionId}): ${errorDetail(err)}`,
      );
    }
  }

  async forkSession(
    sourceSessionId: string,
    opts?: {
      workspaceId?: string;
      title?: string;
      initialConfig?: Record<string, string>;
      cwd?: string | null;
      lockTitle?: boolean;
      copyArtifacts?: boolean;
      deferSpawn?: boolean;
    },
  ): Promise<SessionSummary | null> {
    const source = this.store.getSession(sourceSessionId);
    if (!source) {
      return null;
    }

    const mergedConfig: Record<string, string> = {};
    for (const opt of source.configOptions) {
      if (opt.id !== "mode") {
        mergedConfig[opt.id] = opt.currentValue;
      }
    }
    if (opts?.initialConfig) {
      Object.assign(mergedConfig, opts.initialConfig);
    }

    const targetWorkspaceId = opts?.workspaceId ?? source.workspaceId;
    const targetCwd = opts?.cwd !== undefined ? opts.cwd : source.cwd;
    let created = this.store.createSession(
      targetWorkspaceId,
      opts?.title || "New session",
      targetCwd,
      Boolean(opts?.lockTitle),
    );
    const initialPatch: Parameters<Store["updateSession"]>[1] = {};
    if (source.configOptions.length > 0) {
      initialPatch.configOptions = source.configOptions.map((opt) =>
        opt.id in mergedConfig ? { ...opt, currentValue: mergedConfig[opt.id]! } : opt,
      );
    }
    if (source.contextUsage) {
      initialPatch.contextUsage = source.contextUsage;
    }
    if (Object.keys(initialPatch).length > 0) {
      created = this.store.updateSession(created.id, initialPatch) ?? created;
    }
    if (Object.keys(mergedConfig).length > 0) {
      this.getLive(created.id).pendingConfig = mergedConfig;
    }
    this.broadcastSession(created);

    if (!opts?.deferSpawn) {
      try {
        await this.spawnForkedHandle(
          created.id,
          sourceSessionId,
          source.acpSessionId,
          Boolean(opts?.copyArtifacts),
        );
      } catch (err) {
        this.deleteSession(created.id, false);
        throw err;
      }
    }
    return this.getSession(created.id);
  }

  runSetup(
    sessionId: string,
    statusText: string,
    task: () => Promise<void>,
  ): SessionSummary | null {
    const live = this.getLive(sessionId);
    live.statusText = statusText;
    const initial = this.store.getSession(sessionId);
    const hydrated = initial ? this.broadcastSession(initial) : null;

    const promise = (async () => {
      try {
        await task();
      } catch (err) {
        if (!live.running && this.store.getSession(sessionId)) {
          logLine("ERROR", `Session setup failed (session=${sessionId}): ${errorDetail(err)}`);
          this.emitEvent(sessionId, { type: "error", message: errorMessage(err) });
          this.store.updateSession(sessionId, { status: "error" });
        }
        throw err;
      } finally {
        live.statusText = null;
        live.setupPromise = null;
        const latest = this.store.getSession(sessionId);
        if (latest) {
          this.broadcastSession(latest);
        }
      }
    })();

    live.setupPromise = promise;
    promise.catch(() => {});
    return hydrated;
  }

  patchSession(
    sessionId: string,
    patch: Parameters<Store["updateSession"]>[1],
  ): SessionSummary | null {
    return this.updateAndBroadcast(sessionId, patch);
  }

  async listAcpSessions(cwd: string): Promise<AcpListedSession[]> {
    if (this.config.mock) return [];
    return AcpClient.listSessions({
      agyPath: this.config.agyPath,
      appDataDir: this.config.appDataDir,
      cwd,
      env: this.config.acpEnv,
    });
  }

  private broadcastSession(session: SessionSummary): SessionSummary {
    const hydrated = this.hydrateSummary(session);
    this.broadcast({ type: "session_updated", session: hydrated });
    return hydrated;
  }

  private updateAndBroadcast(
    sessionId: string,
    patch: Parameters<Store["updateSession"]>[1],
  ): SessionSummary | null {
    const updated = this.store.updateSession(sessionId, patch);
    return updated ? this.broadcastSession(updated) : null;
  }

  private replaceAndBroadcastEvents(sessionId: string, events: SessionEventPayload[]): void {
    const saved = this.store.replaceEventsBatch(sessionId, events);
    if (saved.length > 0) {
      const page = this.store.listEventTail(sessionId, { limit: 20 });
      this.broadcast(
        {
          type: "session_events",
          sessionId,
          events: page.events,
          replace: true,
          hasMore: page.hasMore,
        },
        sessionId,
      );
    }
  }

  private hydrateInBackground(sessionId: string, context: string): void {
    void this.ensureHandle(sessionId, true).catch((err) => {
      const message = errorMessage(err);
      logLine("ERROR", `${context} failed (session=${sessionId}): ${message}`);
      this.emitEvent(sessionId, { type: "error", message });
    });
  }

  private importSyncedSession(opts: {
    acpSessionId: string;
    workspacePath: string | null;
    workspaceName?: string;
    title: string;
    updatedAt?: number;
    archived: boolean;
    cwd?: string | null;
  }): SessionSummary | null {
    if (this.store.isAcpSessionDeleted(opts.acpSessionId)) {
      return null;
    }
    const targetWs = opts.workspacePath
      ? this.store.upsertWorkspace(opts.workspacePath, opts.workspaceName)
      : this.store.upsertWorkspace(os.homedir(), "General");
    this.broadcast({ type: "workspace_updated", workspace: targetWs });

    const session = this.store.importSession(
      targetWs.id,
      opts.acpSessionId,
      opts.title,
      opts.updatedAt,
      opts.archived,
      opts.cwd,
      !opts.workspacePath,
    );
    if (session.configOptions.length === 0) {
      this.syncModelFromTranscript(session.id);
    }
    return this.broadcastSession(this.store.getSession(session.id) ?? session);
  }

  syncFromAntigravityIndexIfChanged(limit = 200): SessionSummary[] {
    if (this.config.mock) {
      return [];
    }
    const sig = getAntigravityIndexSignature(this.config.appDataDir);
    if (sig === this.lastIndexSig) {
      return [];
    }
    this.lastIndexSig = sig;
    return this.syncFromAntigravityIndex(limit);
  }

  syncFromAntigravityIndex(limit = 200): SessionSummary[] {
    if (this.config.mock) return [];
    this.lastIndexSig = getAntigravityIndexSignature(this.config.appDataDir);
    const projects = readAntigravityProjects();
    const hiddenIds = readHiddenAntigravityIds(this.config.appDataDir);
    const existingConvProjects = readAntigravityConversationProjects(this.config.appDataDir);

    const now = Date.now();
    for (const existing of this.store.listSessions()) {
      const acpId = existing.acpSessionId;
      if (!acpId) {
        continue;
      }
      const live = this.live.get(existing.id);
      // Never prune an in-flight or brand-new session that Antigravity may not have indexed yet
      if (live?.running || live?.spawning || now - existing.createdAt < 60_000) {
        continue;
      }
      let shouldPrune = hiddenIds.has(acpId);
      if (!shouldPrune && existingConvProjects !== null) {
        if (!existingConvProjects.has(acpId)) {
          shouldPrune = true;
        } else {
          const projectId = existingConvProjects.get(acpId) ?? "";
          const proj = projectId ? projects.get(projectId) : undefined;
          if (
            projects.size > 0 &&
            projectId &&
            projectId !== "outside-of-project" &&
            !proj
          ) {
            shouldPrune = true;
          }
        }
      }
      if (shouldPrune) {
        this.deleteSession(existing.id, false);
      }
    }

    const recent = readRecentAntigravityConversations(this.config.appDataDir, limit, projects);
    const knownProjectPaths = new Set(
      [...projects.values()]
        .filter((p) => p.primaryPath)
        .map((p) => pathKey(p.primaryPath!)),
    );
    const archivedProjectPaths = new Set(
      [...projects.values()]
        .filter((p) => p.archived && p.primaryPath)
        .map((p) => pathKey(p.primaryPath!)),
    );
    const synced: SessionSummary[] = [];

    for (const meta of recent) {
      const imported = this.importSyncedSession({
        acpSessionId: meta.conversationId,
        workspacePath: meta.workspacePath,
        workspaceName: meta.workspaceName ?? undefined,
        title: meta.title,
        updatedAt: meta.updatedAt,
        archived: meta.archived,
        cwd: meta.cwd,
      });
      if (imported) {
        synced.push(imported);
      }
    }

    // Keep Antigravity's archived flag synced into SQLite workspaces (without deleting them)
    for (const proj of projects.values()) {
      if (!proj.archived || !proj.primaryPath) {
        continue;
      }
      const ws = this.store.upsertWorkspace(proj.primaryPath, proj.name || undefined);
      if (!ws.archived) {
        const updated = this.store.setWorkspaceArchived(ws.id, true);
        if (updated) {
          this.broadcast({ type: "workspace_updated", workspace: updated });
        }
      }
    }

    // Prune empty non-archived workspaces whose conversations were deleted and that are not known projects
    const remainingSessions = this.store.listSessions();
    const wsWithSessions = new Set(remainingSessions.map((s) => s.workspaceId));
    for (const ws of this.store.listWorkspaces()) {
      if (ws.archived || archivedProjectPaths.has(pathKey(ws.path))) continue;
      if (wsWithSessions.has(ws.id)) continue;
      if (knownProjectPaths.has(pathKey(ws.path))) continue;
      if (this.store.deleteWorkspace(ws.id)) {
        this.broadcast({ type: "workspace_deleted", workspaceId: ws.id });
      }
    }
    return synced;
  }

  async syncAcpSessions(fallbackWorkspaceId?: string, limit = 200): Promise<SessionSummary[]> {
    const indexed = this.syncFromAntigravityIndex(limit);
    if (indexed.length > 0) return indexed;

    const fallbackWs = fallbackWorkspaceId
      ? this.store.getWorkspace(fallbackWorkspaceId)
      : this.store.listWorkspaces()[0];
    const listed = await this.listAcpSessions(fallbackWs?.path ?? process.cwd());
    const metaMap = readAntigravityWorkspaceMap(this.config.appDataDir);
    const synced: SessionSummary[] = [];

    for (const item of listed.slice(0, limit)) {
      const meta = metaMap.get(item.sessionId);
      const parsedTs = meta?.updatedAt ?? (item.updatedAt ? Date.parse(item.updatedAt) : undefined);
      const imported = this.importSyncedSession({
        acpSessionId: item.sessionId,
        workspacePath: meta?.workspacePath ?? null,
        title: meta?.title || item.title,
        updatedAt: parsedTs,
        archived: meta?.archived ?? false,
        cwd: meta?.cwd ?? (item.cwd || null),
      });
      if (imported) {
        synced.push(imported);
      }
    }
    return synced;
  }

  private syncModelFromTranscript(sessionId: string, rawModel?: string | null): void {
    if (this.config.mock) {
      return;
    }
    const session = this.store.getSession(sessionId);
    if (!session?.acpSessionId) {
      return;
    }
    const live = this.live.get(sessionId);
    if (live?.pendingConfig && ("model" in live.pendingConfig || "thought_level" in live.pendingConfig)) {
      return;
    }
    const modelStr =
      rawModel ?? readAntigravityTranscriptModel(this.config.appDataDir, session.acpSessionId);
    if (!modelStr) {
      return;
    }
    let base = session.configOptions;
    let applied =
      base.length > 0
        ? applyTranscriptModelToConfigOptions(base, modelStr)
        : { options: base, changed: false };
    if (base.length === 0 || !parseTranscriptModel(modelStr, base).model) {
      const fallback = this.getFallbackConfigOptions();
      if (fallback.length > 0 && parseTranscriptModel(modelStr, fallback).model) {
        base = fallback;
        applied = applyTranscriptModelToConfigOptions(fallback, modelStr);
      }
    }
    if (applied.options.length > 0 && (applied.changed || session.configOptions.length === 0)) {
      this.updateAndBroadcast(sessionId, { configOptions: applied.options });
    }
  }

  ensureHydrated(sessionId: string): void {
    const session = this.store.getSession(sessionId);
    if (!session?.acpSessionId || this.config.mock) {
      return;
    }
    const live = this.live.get(sessionId);
    if (live?.running || live?.spawning) {
      return;
    }

    // Fast path: read & live-tail Antigravity's transcript_full.jsonl / transcript.jsonl directly
    // (no agy acp spawn required just to view or watch a conversation running in Antigravity).
    const prevMtime = this.transcriptMtime.get(sessionId) ?? 0;
    const lastEventTs = this.store.getLastEventTs(sessionId);
    const transcript = readAntigravityTranscript(
      this.config.appDataDir,
      session.acpSessionId,
      lastEventTs > 0 ? prevMtime : 0,
    );

    if (transcript) {
      if (transcript.unchanged) {
        if (session.configOptions.length === 0) {
          this.syncModelFromTranscript(sessionId);
        }
        return;
      }
      this.transcriptMtime.set(sessionId, transcript.mtimeMs);
      if (transcript.events.length > 0) {
        if (live?.handle) {
          // Ignore transcript flushes from our own local turn or background tasks/subagents
          // running inside our active agy acp handle so we don't restart agy acp between rounds.
          if (Date.now() - live.lastLocalTurnAt < 6_000) {
            return;
          }
          let lastTranscriptUser: string | null = null;
          for (let i = transcript.events.length - 1; i >= 0; i--) {
            const ev = transcript.events[i]!;
            if (ev.type === "user_message") {
              lastTranscriptUser = ev.text.trim();
              break;
            }
          }
          if (
            live.lastLocalUserText !== null &&
            lastTranscriptUser === live.lastLocalUserText
          ) {
            return;
          }
          // Conversation genuinely advanced externally in Antigravity Desktop; close stale handle.
          if (prevMtime > 0) {
            live.handle.close();
            live.handle = null;
          }
        }
        if (
          session.configOptions.length === 0 ||
          prevMtime > 0 ||
          transcript.mtimeMs > lastEventTs + 1500
        ) {
          this.syncModelFromTranscript(sessionId, transcript.lastModel);
        }
        this.replaceAndBroadcastEvents(sessionId, transcript.events);
      } else if (session.configOptions.length === 0) {
        this.syncModelFromTranscript(sessionId, transcript.lastModel);
      }
      return;
    }

    const externalUpdatedAt = readAntigravityUpdatedAt(this.config.appDataDir, session.acpSessionId);
    const isStale = Boolean(externalUpdatedAt && externalUpdatedAt > lastEventTs + 1500);

    if (lastEventTs > 0 && !isStale) {
      return;
    }

    // Close stale handle if conversation was updated externally in Antigravity Desktop
    if (isStale && live?.handle && Date.now() - live.lastLocalTurnAt > 10_000) {
      live.handle.close();
      live.handle = null;
    }

    this.hydrateInBackground(sessionId, "ensureHydrated");
  }

  async importAcpSession(
    workspaceId: string,
    acpSessionId: string,
    title: string,
    updatedAt?: string,
  ): Promise<SessionSummary> {
    const parsedTs = updatedAt ? Date.parse(updatedAt) : undefined;
    const session = this.store.importSession(workspaceId, acpSessionId, title, parsedTs);
    const hydrated = this.broadcastSession(session);
    // Hydrate history in the background if we don't have local events yet
    if (this.store.getLastEventTs(session.id) === 0) {
      this.hydrateInBackground(session.id, "importAcpSession hydration");
    }
    return hydrated;
  }

  markRead(sessionId: string): SessionSummary | null {
    return this.updateAndBroadcast(sessionId, { unread: false });
  }

  setArchived(sessionId: string, archived: boolean): SessionSummary | null {
    return this.updateAndBroadcast(sessionId, {
      archived,
      ...(archived ? { unread: false } : {}),
    });
  }

  setResolved(sessionId: string, resolved: boolean): SessionSummary | null {
    return this.updateAndBroadcast(sessionId, { resolved });
  }

  setPinned(sessionId: string, pinned: boolean): SessionSummary | null {
    const updated = this.store.setSessionPinned(sessionId, pinned);
    return updated ? this.broadcastSession(updated) : null;
  }

  reorderPinnedSessions(sessionIds: string[]): SessionSummary[] {
    const updated = this.store.reorderPinnedSessions(sessionIds);
    return updated.map((s) => this.broadcastSession(s));
  }

  renameSession(sessionId: string, title: string): SessionSummary | null {
    const trimmed = title.trim();
    if (!trimmed) {
      return null;
    }
    return this.updateAndBroadcast(sessionId, { title: trimmed, lockTitle: true });
  }

  deleteSession(sessionId: string, rememberDeletedAcp = true): boolean {
    const existing = this.store.getSession(sessionId);
    const live = this.live.get(sessionId);
    if (live) {
      live.handle?.close();
      this.live.delete(sessionId);
    }
    this.transcriptMtime.delete(sessionId);
    const deleted = this.store.deleteSession(sessionId, rememberDeletedAcp);
    if (deleted) {
      if (rememberDeletedAcp && !this.config.mock) {
        if (existing?.acpSessionId) {
          cleanAgyConversation(this.config.agyPath, existing.acpSessionId);
        }
        if (existing?.cwd) {
          const workspace = this.store.getWorkspace(existing.workspaceId);
          const cwdKey = pathKey(existing.cwd);
          const sharedByAnother = this.store
            .listSessions()
            .some((s) => s.cwd && pathKey(s.cwd) === cwdKey);
          if (workspace && cwdKey !== pathKey(workspace.path) && !sharedByAnother) {
            void removeWorkspaceWorktree(workspace.path, existing.cwd).catch(() => {});
          }
        }
      }
      this.broadcast({ type: "session_deleted", sessionId });
    }
    return deleted;
  }

  private emitEvent(sessionId: string, payload: SessionEventPayload): void {
    const event = this.store.appendEvent(sessionId, payload);
    this.broadcast({ type: "session_event", event }, event.sessionId);
  }

  private async ensureHandle(
    sessionId: string,
    loadHistory = false,
    forkFromAcpSessionId?: string | null,
  ): Promise<AcpSessionHandle> {
    const live = this.getLive(sessionId);
    if (live.handle) {
      this.touchLive(live);
      return live.handle;
    }
    if (live.spawning) return live.spawning;

    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const workspace = this.store.getWorkspace(session.workspaceId);
    if (!workspace) {
      throw new Error(`Workspace not found: ${session.workspaceId}`);
    }
    const sessionCwd = resolveSessionCwd(session.cwd, workspace.path);

    let isLoadingHistory = loadHistory;
    let isSpawning = true;
    const historyBuffer: SessionEventPayload[] = [];

    const callbacks: AcpClientCallbacks = {
      onEvent: (ev) => {
        if (isLoadingHistory) {
          // Only persist user/assistant/error transcript events during history hydration
          if (
            ev.type === "user_message" ||
            ev.type === "agent_message_chunk" ||
            ev.type === "tool_call" ||
            ev.type === "tool_call_update" ||
            ev.type === "error"
          ) {
            historyBuffer.push(ev);
          }
          return;
        }

        if (live.autoCompacting) {
          return;
        }

        this.emitEvent(sessionId, ev);

        if (ev.type === "agent_question") {
          live.turnAskedQuestion = true;
        }

        // Track touched files from tool call locations & notify review panel on tool completion
        if (ev.type === "tool_call" || ev.type === "tool_call_update") {
          if (ev.type === "tool_call") {
            const cmdText = toolCommandText(ev);
            const isJjNew = JJ_NEW_CMD_RE.test(cmdText);
            const isMutating =
              isJjNew ||
              JJ_MUTATE_CMD_RE.test(cmdText) ||
              ev.kind === "edit" ||
              ev.kind === "delete";
            if (isMutating) {
              live.mutatingToolCalls.set(ev.toolCallId, isJjNew);
            }
          }
          if (ev.status === "completed" && ev.title && PUSH_CMD_RE.test(ev.title)) {
            live.turnRanPush = true;
          }
          if (ev.locations && ev.locations.length > 0) {
            const current = this.store.getSession(sessionId);
            if (current) {
              const merged = new Set(current.touchedFiles);
              for (const loc of ev.locations) {
                const abs = path.isAbsolute(loc.path)
                  ? path.resolve(loc.path)
                  : path.resolve(sessionCwd, loc.path);
                merged.add(abs);
              }
              this.updateAndBroadcast(sessionId, { touchedFiles: [...merged] });
            }
          }
          if (ev.type === "tool_call_update" && (ev.status === "completed" || ev.status === "failed")) {
            const trackedAllowEmpty = live.mutatingToolCalls.get(ev.toolCallId);
            live.mutatingToolCalls.delete(ev.toolCallId);
            if (ev.status === "completed") {
              const titleIsJjNew = Boolean(ev.title && JJ_NEW_CMD_RE.test(ev.title));
              const titleIsJjMutate = titleIsJjNew || Boolean(ev.title && JJ_MUTATE_CMD_RE.test(ev.title));
              if (trackedAllowEmpty !== undefined || titleIsJjMutate) {
                this.onSessionRepoMutation?.({
                  sessionId,
                  workspaceId: workspace.id,
                  cwd: sessionCwd,
                  allowEmpty: Boolean(trackedAllowEmpty) || titleIsJjNew,
                });
              }
            }
            this.onGitDirty?.({ workspaceId: workspace.id, sessionId });
          }
        }
      },
      onConfigOptions: (options: ConfigOption[]) => {
        if (isSpawning) {
          return;
        }
        this.updateAndBroadcast(sessionId, { configOptions: options });
      },
      onUsageUpdate: (usage) => {
        if (live.compacting) {
          return;
        }
        const current = this.store.getSession(sessionId);
        if (
          current?.contextUsage?.used === usage.used &&
          current?.contextUsage?.size === usage.size
        ) {
          return;
        }
        this.updateAndBroadcast(sessionId, { contextUsage: usage });
      },
      onPermissionRequest: async (approval: PendingApproval): Promise<string> => {
        live.pendingApproval = approval;
        this.emitEvent(sessionId, { type: "permission_request", approval });
        this.updateAndBroadcast(sessionId, { status: "needs_approval", resolved: false });
        return new Promise<string>((resolve) => {
          live.approvalResolver = (optionId: string) => {
            live.pendingApproval = null;
            live.approvalResolver = null;
            this.updateAndBroadcast(sessionId, { status: "running" });
            resolve(optionId);
          };
        });
      },
      onExit: (code) => {
        live.handle = null;
        live.running = false;
        live.pendingApproval = null;
        live.approvalResolver = null;
        if (code && code !== 0) {
          logLine("ERROR", `Agent process exited (session=${sessionId}, code=${code})`);
          this.emitEvent(sessionId, {
            type: "error",
            message: `Agent process exited with code ${code}`,
          });
        }
        this.updateAndBroadcast(sessionId, { status: "idle" });
      },
    };

    const mcpServers: AcpMcpServerConfig[] = [];
    const daemonConn = this.getDaemonConnection?.();
    if (daemonConn) {
      mcpServers.push({
        name: "lagrange",
        command: process.execPath,
        args: ["run", path.join(import.meta.dir, "mcp-server.ts")],
        env: [
          { name: "LAGRANGE_DAEMON_URL", value: daemonConn.url },
          { name: "LAGRANGE_DAEMON_TOKEN", value: daemonConn.token },
          { name: "LAGRANGE_SESSION_ID", value: sessionId },
        ],
      });
    }
    if (!this.config.mock) {
      const existingNames = new Set(mcpServers.map((s) => s.name));
      for (const wsMcp of loadWorkspaceMcpServers([sessionCwd, workspace.path])) {
        if (!existingNames.has(wsMcp.name)) {
          existingNames.add(wsMcp.name);
          mcpServers.push(wsMcp);
        }
      }
    }

    live.spawning = (async () => {
      const handle: AcpSessionHandle = this.createHandleOverride
        ? await this.createHandleOverride({
            sessionId,
            cwd: sessionCwd,
            resumeAcpSessionId: session.acpSessionId,
            forkFromAcpSessionId: forkFromAcpSessionId ?? null,
            loadHistory,
            callbacks,
          })
        : this.config.mock
          ? new MockAcpSession(sessionCwd, callbacks, session.acpSessionId)
          : await AcpClient.spawn({
              agyPath: this.config.agyPath,
              appDataDir: this.config.appDataDir,
              cwd: sessionCwd,
              env: this.config.acpEnv,
              resumeAcpSessionId: session.acpSessionId,
              forkFromAcpSessionId: forkFromAcpSessionId ?? null,
              loadHistory,
              autoApprove: this.config.autoApprove,
              mcpServers,
              systemPromptAppend: daemonConn ? LAGRANGE_SYSTEM_PROMPT_APPEND : undefined,
              callbacks,
            });
      live.handle = handle;
      live.spawning = null;
      this.touchLive(live);
      this.reapIdleHandles();
      if (isLoadingHistory) {
        isLoadingHistory = false;
        if (historyBuffer.length > 0) {
          // Compact consecutive agent_message_chunk items before saving & broadcasting
          const compacted: SessionEventPayload[] = [];
          for (const ev of historyBuffer) {
            const prev = compacted[compacted.length - 1];
            if (
              ev.type === "agent_message_chunk" &&
              prev?.type === "agent_message_chunk"
            ) {
              prev.text += ev.text;
            } else if (ev.type === "user_message" && prev?.type === "user_message") {
              prev.text += ev.text;
            } else {
              compacted.push({ ...ev });
            }
          }
          this.replaceAndBroadcastEvents(sessionId, compacted);
        }
      }
      let effectiveOptions = handle.configOptions;
      const overrides: Record<string, string> = {};
      if (session.acpSessionId && !this.config.mock) {
        const transcriptModel = readAntigravityTranscriptModel(
          this.config.appDataDir,
          session.acpSessionId,
        );
        const parsed = transcriptModel
          ? parseTranscriptModel(transcriptModel, effectiveOptions)
          : {};
        if (parsed.model) {
          overrides.model = parsed.model;
        } else {
          const savedModel = session.configOptions.find((o) => o.id === "model")?.currentValue;
          if (savedModel) {
            overrides.model = savedModel;
          }
        }
        if (parsed.thoughtLevel) {
          overrides.thought_level = parsed.thoughtLevel;
        } else {
          const savedThought = session.configOptions.find(
            (o) => o.id === "thought_level",
          )?.currentValue;
          if (savedThought) {
            overrides.thought_level = savedThought;
          }
        }
      }
      if (live.pendingConfig) {
        Object.assign(overrides, live.pendingConfig);
        live.pendingConfig = null;
      }
      for (const [configId, value] of Object.entries(overrides)) {
        const current = effectiveOptions.find((o) => o.id === configId);
        if (current && current.currentValue !== value) {
          try {
            effectiveOptions = await handle.setConfigOption(configId, value);
          } catch {
            // Ignore unsupported option values
          }
        }
      }
      isSpawning = false;
      this.updateAndBroadcast(sessionId, {
        acpSessionId: handle.acpSessionId,
        configOptions: effectiveOptions.length > 0 ? effectiveOptions : undefined,
      });
      return handle;
    })();

    this.reapIdleHandles();

    try {
      return await live.spawning;
    } finally {
      live.spawning = null;
    }
  }

  async sendPrompt(sessionId: string, payload: PromptPayload): Promise<SessionSummary> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);

    const live = this.getLive(sessionId);
    if (live.running) {
      live.queue.push(payload);
      return this.broadcastSession(session);
    }

    void this.runTurn(sessionId, payload);
    return this.getSession(sessionId)!;
  }

  private async autoNameSession(sessionId: string, promptText: string): Promise<void> {
    const generated = await generateTitleForPrompt({
      agyPath: this.config.agyPath,
      promptText,
      mock: this.config.mock,
    });
    if (!generated || this.store.isTitleLocked(sessionId)) {
      return;
    }
    const current = this.store.getSession(sessionId);
    if (current && current.title !== generated.title) {
      this.updateAndBroadcast(sessionId, { title: generated.title, lockTitle: true });
    }
  }

  private async runTurn(sessionId: string, payload: PromptPayload): Promise<void> {
    const live = this.getLive(sessionId);
    live.running = true;
    live.turnRanPush = false;
    live.turnAskedQuestion = false;
    live.mutatingToolCalls.clear();
    live.lastLocalUserText = payload.text.trim();

    const existing = this.store.getSession(sessionId);
    const isCompact = isCompactPrompt(payload.text);
    live.compacting = isCompact;
    const shouldAutoName = Boolean(
      !live.setupPromise && existing && existing.title === "New session" && payload.text.trim(),
    );
    const titlePatch = shouldAutoName ? { title: deriveTitle(payload.text) } : {};

    this.updateAndBroadcast(sessionId, {
      ...titlePatch,
      status: "running",
      unread: false,
      archived: false,
      resolved: false,
      touchUpdatedAt: true,
    });
    if (shouldAutoName) {
      void this.autoNameSession(sessionId, payload.text);
    }

    this.emitEvent(sessionId, {
      type: "user_message",
      text: payload.text,
      attachments: payload.attachments,
    });
    this.emitEvent(sessionId, { type: "turn_start" });

    let turnStopReason: string | null = null;
    let turnError: string | undefined;
    try {
      if (live.setupPromise) {
        await live.setupPromise;
      }
      const handle = await this.ensureHandle(sessionId);
      const res = await handle.prompt(payload);
      const stopReason = res.stopReason ?? "end_turn";
      turnStopReason = stopReason;
      if (stopReason !== "end_turn") {
        logLine("INFO", `Turn ended with stopReason=${stopReason} (session=${sessionId})`);
      }

      this.emitEvent(sessionId, { type: "turn_end", stopReason });
      const finished = this.updateAndBroadcast(sessionId, {
        ...(isCompact && stopReason === "end_turn" ? this.clearedUsagePatch(existing) : {}),
        status: "idle",
        unread: true,
        resolved: false,
        touchUpdatedAt: true,
      });
      if (finished) {
        this.onGitDirty?.({ workspaceId: finished.workspaceId, sessionId });
      }
    } catch (err) {
      const message = errorMessage(err);
      turnError = message;
      logLine(
        "ERROR",
        `runTurn failed (session=${sessionId}, acp=${existing?.acpSessionId ?? "none"}): ${errorDetail(err)}`,
      );
      this.emitEvent(sessionId, { type: "error", message });
      this.emitEvent(sessionId, { type: "turn_end", stopReason: "error" });
      this.updateAndBroadcast(sessionId, { status: "error" });
    } finally {
      this.onSessionTurnFinished?.({
        sessionId,
        status: turnError ? "error" : "idle",
        error: turnError,
      });
      this.finalizeTurn(sessionId, live, (latest) => {
        const compactReason = this.getAutoCompactReason(live, latest, payload.text, turnStopReason);
        if (compactReason) {
          void this.runAutoCompact(sessionId, compactReason, latest?.contextUsage?.used ?? 0);
          return true;
        }
        return false;
      });
    }
  }

  private clearedUsagePatch(session: SessionSummary | null | undefined) {
    return {
      contextUsage: session?.contextUsage ? { used: 0, size: session.contextUsage.size } : null,
    };
  }

  private finalizeTurn(
    sessionId: string,
    live: LiveSession,
    onQueueEmpty?: (latest: SessionSummary | null) => boolean,
  ): void {
    live.autoCompacting = false;
    live.compacting = false;
    live.lastLocalTurnAt = Date.now();
    this.touchLive(live);
    const latest = this.store.getSession(sessionId);
    if (!this.config.mock && latest?.acpSessionId) {
      const mtime = getAntigravityTranscriptMtime(this.config.appDataDir, latest.acpSessionId);
      if (mtime > 0) {
        this.transcriptMtime.set(sessionId, mtime);
      }
    }
    live.running = false;
    const next = live.queue.shift();
    if (next) {
      void this.runTurn(sessionId, next);
      return;
    }
    if (!onQueueEmpty?.(latest)) {
      this.reapIdleHandles();
      this.onSessionIdle?.();
    }
  }

  private getAutoCompactReason(
    live: LiveSession,
    session: SessionSummary | null,
    promptText: string,
    stopReason: string | null,
  ): "token-threshold" | "post-push" | null {
    const cfg = this.config.autoCompact;
    if (
      !cfg.enabled ||
      stopReason !== "end_turn" ||
      !live.handle ||
      live.turnAskedQuestion ||
      isCompactPrompt(promptText)
    ) {
      return null;
    }
    const used = session?.contextUsage?.used ?? 0;
    if (used >= cfg.tokenThreshold) {
      return "token-threshold";
    }
    if (live.turnRanPush && cfg.postPushTokenThreshold > 0 && used >= cfg.postPushTokenThreshold) {
      return "post-push";
    }
    return null;
  }

  private async runAutoCompact(
    sessionId: string,
    reason: "token-threshold" | "post-push",
    usedTokens: number,
  ): Promise<void> {
    const live = this.getLive(sessionId);
    if (!live.handle || live.running) {
      return;
    }
    live.running = true;
    live.autoCompacting = true;
    live.compacting = true;
    this.updateAndBroadcast(sessionId, { status: "running" });
    logLine(
      "INFO",
      `Auto-compacting session=${sessionId} (reason=${reason}, used=${usedTokens})`,
    );

    try {
      const res = await live.handle.prompt({ text: "/compact" });
      const stopReason = res.stopReason ?? "end_turn";
      if (stopReason === "end_turn") {
        this.emitEvent(sessionId, { type: "turn_end", stopReason: "auto_compact" });
      }
      const current = this.store.getSession(sessionId);
      this.updateAndBroadcast(sessionId, {
        ...(stopReason === "end_turn" ? this.clearedUsagePatch(current) : {}),
        status: "idle",
      });
    } catch (err) {
      logLine(
        "WARN",
        `Auto-compact failed (session=${sessionId}): ${errorDetail(err)}`,
      );
      this.updateAndBroadcast(sessionId, { status: "idle" });
    } finally {
      this.finalizeTurn(sessionId, live);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live) return;
    logLine("INFO", `Cancelling session turn (session=${sessionId})`);
    live.queue = [];
    if (live.handle) {
      await live.handle.cancel();
    }
  }

  private getFallbackConfigOptions(): ConfigOption[] {
    const template = this.store
      .listSessions()
      .find((s) => s.configOptions.length > 0)?.configOptions;
    if (!template) {
      return [];
    }
    return template.map((opt) => {
      if (
        opt.id === "thought_level" &&
        opt.options.some((choice) => choice.value === "medium")
      ) {
        return { ...opt, currentValue: "medium" };
      }
      return { ...opt };
    });
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<ConfigOption[]> {
    const live = this.getLive(sessionId);
    if (live.handle) {
      this.touchLive(live);
      return live.handle.setConfigOption(configId, value);
    }
    live.pendingConfig = { ...(live.pendingConfig ?? {}), [configId]: value };
    const existing = this.store.getSession(sessionId);
    const base =
      existing && existing.configOptions.length > 0
        ? existing.configOptions
        : this.getFallbackConfigOptions();
    const updated = base.map((opt) =>
      opt.id === configId ? { ...opt, currentValue: value } : opt,
    );
    if (updated.length > 0) {
      this.updateAndBroadcast(sessionId, { configOptions: updated });
    }
    return updated;
  }

  resolvePermission(sessionId: string, requestId: string, optionId: string): boolean {
    const live = this.live.get(sessionId);
    if (!live?.approvalResolver || live.pendingApproval?.requestId !== requestId) {
      return false;
    }
    live.approvalResolver(optionId);
    return true;
  }

  closeAll(): void {
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }
    for (const [, live] of this.live) {
      live.handle?.close();
      live.handle = null;
    }
    this.live.clear();
  }
}
