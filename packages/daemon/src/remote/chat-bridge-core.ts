import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentQuestionItem, ChatBinding, ChatPlatform } from "@lagrange/shared";

export type BridgeLogFn = (level: "INFO" | "WARN" | "ERROR", message: string) => void;

export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
}

export interface LagrangeSessionEvent {
  type: string;
  sessionId: string;
  text?: string;
  title?: string;
  kind?: string;
  status?: string;
  stopReason?: string;
  message?: string;
  questions?: AgentQuestionItem[];
  approval?: { title?: string };
}

export interface LagrangeWsMessage {
  type: string;
  event?: LagrangeSessionEvent;
}

export interface WorkspaceProject {
  id: string;
  name: string;
  folder: string;
}

export interface EnrichedSession {
  id: string;
  title: string;
  status: string;
  workspaceId: string;
  workspaceName: string;
  workspaceFolder: string;
  updatedAt: number;
}

export interface PersistedChatBinding {
  sessionId: string;
  channelName: string;
  guildName?: string;
  paused?: boolean;
}

export const WS_OPEN = 1;
export const DEFAULT_RECONNECT_BASE_MS = 1000;
export const MAX_RECONNECT_DELAY_MS = 30_000;

export function createDefaultBridgeLog(prefix: string): BridgeLogFn {
  return (level, message) => {
    if (level === "ERROR" || level === "WARN") {
      console.error(`[${prefix}] ${message}`);
    } else {
      console.log(`[${prefix}] ${message}`);
    }
  };
}

export function computeReconnectDelay(
  attempt: number,
  baseMs = DEFAULT_RECONNECT_BASE_MS,
  maxMs = MAX_RECONNECT_DELAY_MS,
): number {
  return Math.min(maxMs, baseMs * Math.pow(2, attempt));
}

export function isSessionNotFound(status: number, bodyText: string): boolean {
  if (status === 404) {
    return true;
  }
  return status === 500 && /session not found/i.test(bodyText);
}

// ------------------------------------------------------------------
// Command, text, question & workspace helpers
// ------------------------------------------------------------------

export interface ParsedBangCommand {
  command: string;
  args: string;
}

export function parseBangCommand(text: string): ParsedBangCommand | null {
  const trimmed = text.trim();
  const match = trimmed.match(/^!([a-z]+)(?:\s+([\s\S]*))?$/i);
  if (!match) {
    return null;
  }
  return {
    command: match[1]!.toLowerCase(),
    args: (match[2] ?? "").trim(),
  };
}

export interface ChunkMarkdownOptions {
  minLen?: number;
  reserve?: number;
  trimStart?: boolean;
}

export function chunkMarkdownText(
  text: string,
  maxLen: number,
  options: ChunkMarkdownOptions = {},
): string[] {
  const minLen = options.minLen ?? 50;
  const reserve = options.reserve ?? 8;
  const trimStart = options.trimStart ?? false;
  const limit = Math.max(minLen, maxLen);

  if (text.length <= limit) {
    return [text];
  }

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > limit) {
    // Reserve space in case we need to close an open fenced code block.
    const windowLimit = Math.max(1, limit - reserve);
    const slice = remaining.slice(0, windowLimit);

    let splitAt = slice.lastIndexOf("\n\n");
    if (splitAt < windowLimit * 0.4) {
      splitAt = slice.lastIndexOf("\n");
    }
    if (splitAt < windowLimit * 0.4) {
      splitAt = slice.lastIndexOf(" ");
    }
    if (splitAt <= 0) {
      splitAt = windowLimit;
    }

    let part = remaining.slice(0, splitAt).trimEnd();
    let rest = trimStart
      ? remaining.slice(splitAt).trimStart()
      : remaining.slice(splitAt).replace(/^\n+/, "");

    // If splitting inside an unclosed fenced code block, close it and reopen in the next chunk.
    const fenceCount = (part.match(/```/g) ?? []).length;
    if (fenceCount % 2 === 1) {
      part = `${part}\n\`\`\``;
      rest = `\`\`\`\n${rest}`;
    }

    if (part.length > 0) {
      chunks.push(part);
    }
    remaining = rest;
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }

  return chunks;
}

export function formatAgentQuestions(questions: AgentQuestionItem[]): string {
  const blocks: string[] = [];
  for (const item of questions) {
    const qText = (item.question ?? "").trim();
    if (!qText) {
      continue;
    }
    const options = (item.options ?? []).map((o) => String(o).trim()).filter(Boolean);
    const lines = [`**${qText}**`];
    options.forEach((opt, idx) => {
      lines.push(`${idx + 1}. ${opt}`);
    });
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n");
}

export function slugifyWorkspaceName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function matchWorkspaceByChannelName(
  projects: WorkspaceProject[],
  channelName: string,
): WorkspaceProject | null {
  const raw = channelName.trim().toLowerCase();
  if (!raw || raw === "general") {
    return null;
  }
  const slug = slugifyWorkspaceName(raw);
  const strippedSlug = slug.replace(/^(?:proj|project)-/, "");
  const candidates = new Set<string>([slug]);
  if (strippedSlug) {
    candidates.add(strippedSlug);
  }

  const eligible = projects.filter((p) => p.name.toLowerCase() !== "general");

  for (const p of eligible) {
    const folderName = p.folder ? path.basename(p.folder).toLowerCase() : "";
    if (p.name.toLowerCase() === raw || (folderName && folderName === raw)) {
      return p;
    }
  }

  for (const p of eligible) {
    const nameSlug = slugifyWorkspaceName(p.name);
    const folderSlug = p.folder ? slugifyWorkspaceName(path.basename(p.folder)) : "";
    if (candidates.has(nameSlug) || (folderSlug && candidates.has(folderSlug))) {
      return p;
    }
  }

  return null;
}

export function makeThreadName(prompt: string, projectName?: string | null): string {
  const cleaned = prompt.split(/\s+/).filter(Boolean).join(" ").trim();
  const prefix = projectName ? `[${projectName}] ` : "";
  if (cleaned) {
    const full = `${prefix}${cleaned}`;
    return full.length > 95 ? `${full.slice(0, 95)}...` : full;
  }
  const base = projectName || "Lagrange";
  const now = new Date();
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `${base} — ${months[now.getMonth()]} ${String(now.getDate()).padStart(2, "0")} ${hh}:${mm}`;
}

// ------------------------------------------------------------------
// Async task tracking & streaming turn accumulator / throttling
// ------------------------------------------------------------------

export class AsyncTaskTracker {
  private pending = new Set<Promise<void>>();

  track(promise: Promise<void>): Promise<void> {
    const tracked = promise.finally(() => {
      this.pending.delete(tracked);
    });
    this.pending.add(tracked);
    return tracked;
  }

  async waitForIdle(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
  }
}

export interface StreamingTurnState {
  channelId: string;
  sessionId: string;
  messageId: string | null;
  rawText: string;
  toolStatus: string | null;
  approvalNote: string | null;
  lastFlushAt: number;
  lastRendered: string;
  timer: ReturnType<typeof setTimeout> | null;
  finished: boolean;
  flushChain: Promise<void>;
}

export function createStreamingTurnState(
  channelId: string,
  sessionId: string,
  messageId: string | null = null,
): StreamingTurnState {
  return {
    channelId,
    sessionId,
    messageId,
    rawText: "",
    toolStatus: null,
    approvalNote: null,
    lastFlushAt: 0,
    lastRendered: "",
    timer: null,
    finished: false,
    flushChain: Promise.resolve(),
  };
}

export function cancelStreamingTurn(turn: StreamingTurnState): void {
  turn.finished = true;
  if (turn.timer) {
    clearTimeout(turn.timer);
    turn.timer = null;
  }
}

export function scheduleTurnFlush(
  turn: StreamingTurnState,
  throttleMs: number,
  minWaitMs: number,
  onFlush: () => void,
): void {
  if (turn.finished) {
    return;
  }
  const elapsed = Date.now() - turn.lastFlushAt;
  if (elapsed >= throttleMs) {
    if (turn.timer) {
      clearTimeout(turn.timer);
      turn.timer = null;
    }
    onFlush();
    return;
  }
  if (!turn.timer) {
    const waitMs = Math.max(minWaitMs, throttleMs - elapsed);
    turn.timer = setTimeout(() => {
      turn.timer = null;
      if (!turn.finished) {
        onFlush();
      }
    }, waitMs);
  }
}

export function enqueueStreamingPreviewFlush(
  turn: StreamingTurnState,
  tracker: AsyncTaskTracker,
  renderPreview: () => string,
  send: (text: string) => Promise<string | null>,
  edit: (messageId: string, text: string) => Promise<unknown>,
): void {
  turn.lastFlushAt = Date.now();
  turn.flushChain = tracker.track(
    turn.flushChain.then(async () => {
      if (turn.finished) {
        return;
      }
      const preview = renderPreview();
      if (!preview || preview === turn.lastRendered) {
        return;
      }
      turn.lastRendered = preview;
      if (!turn.messageId) {
        turn.messageId = await send(preview);
      } else {
        await edit(turn.messageId, preview);
      }
    }),
  );
}

export async function deliverFinalTurnChunks(
  turn: StreamingTurnState,
  chunks: string[],
  send: (text: string) => Promise<string | null>,
  edit: (messageId: string, text: string) => Promise<boolean>,
  fallbackSendAllOnEditFail = false,
): Promise<void> {
  const first = chunks[0];
  if (!first) {
    return;
  }

  if (turn.messageId) {
    const edited =
      first === turn.lastRendered ? true : await edit(turn.messageId, first);
    if (!edited && fallbackSendAllOnEditFail) {
      for (const chunk of chunks) {
        await send(chunk);
      }
      return;
    }
  } else {
    turn.messageId = await send(first);
  }
  for (let i = 1; i < chunks.length; i += 1) {
    await send(chunks[i]!);
  }
}

// ------------------------------------------------------------------
// Persisted channel-to-session binding store
// ------------------------------------------------------------------

export interface ChatBindingStoreOptions {
  platform: ChatPlatform;
  mapPath: string;
  log: BridgeLogFn;
  defaultChannelName: (channelId: string) => string;
  persistGuildName?: boolean;
}

export class ChatBindingStore {
  private bindings = new Map<string, PersistedChatBinding>();
  private listeners = new Set<(bindings: ChatBinding[]) => void>();

  constructor(private readonly options: ChatBindingStoreOptions) {}

  get size(): number {
    return this.bindings.size;
  }

  get(channelId: string): PersistedChatBinding | undefined {
    return this.bindings.get(channelId);
  }

  getChannelSessionId(channelId: string): string | undefined {
    return this.bindings.get(channelId)?.sessionId;
  }

  entries(): IterableIterator<[string, PersistedChatBinding]> {
    return this.bindings.entries();
  }

  values(): IterableIterator<PersistedChatBinding> {
    return this.bindings.values();
  }

  set(channelId: string, binding: PersistedChatBinding): void {
    this.bindings.set(channelId, binding);
  }

  delete(channelId: string): boolean {
    return this.bindings.delete(channelId);
  }

  hasSession(sessionId: string): boolean {
    for (const b of this.bindings.values()) {
      if (b.sessionId === sessionId) {
        return true;
      }
    }
    return false;
  }

  getActiveChannelIdsForSession(sessionId: string): string[] {
    const ids: string[] = [];
    for (const [channelId, binding] of this.bindings.entries()) {
      if (binding.sessionId === sessionId && !binding.paused) {
        ids.push(channelId);
      }
    }
    return ids;
  }

  listBindings(): ChatBinding[] {
    const out: ChatBinding[] = [];
    for (const [channelId, b] of this.bindings.entries()) {
      out.push({
        platform: this.options.platform,
        sessionId: b.sessionId,
        channelId,
        channelName: b.channelName || this.options.defaultChannelName(channelId),
        ...(b.guildName !== undefined ? { guildName: b.guildName } : {}),
        paused: Boolean(b.paused),
      });
    }
    return out;
  }

  setSessionPaused(
    sessionId: string,
    paused: boolean,
    onChannelPaused?: (channelId: string) => void,
  ): boolean {
    let matched = false;
    for (const [channelId, binding] of this.bindings.entries()) {
      if (binding.sessionId === sessionId) {
        matched = true;
        binding.paused = paused;
        if (paused) {
          onChannelPaused?.(channelId);
        }
      }
    }
    if (!matched) {
      return false;
    }
    this.save();
    this.emitChanged();
    return true;
  }

  unbindSession(
    sessionId: string,
    onChannelUnbound?: (channelId: string) => void,
  ): boolean {
    const toRemove: string[] = [];
    for (const [channelId, binding] of this.bindings.entries()) {
      if (binding.sessionId === sessionId) {
        toRemove.push(channelId);
      }
    }
    if (toRemove.length === 0) {
      return false;
    }
    for (const channelId of toRemove) {
      this.bindings.delete(channelId);
      onChannelUnbound?.(channelId);
    }
    this.save();
    this.emitChanged();
    return true;
  }

  onBindingsChanged(listener: (bindings: ChatBinding[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emitChanged(): void {
    const snapshot = this.listBindings();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore listener errors
      }
    }
  }

  load(): void {
    this.bindings.clear();
    if (!existsSync(this.options.mapPath)) {
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.options.mapPath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      for (const [channelId, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string" && value.trim()) {
          this.bindings.set(channelId, {
            sessionId: value.trim(),
            channelName: this.options.defaultChannelName(channelId),
            paused: false,
          });
        } else if (value && typeof value === "object" && !Array.isArray(value)) {
          const obj = value as Record<string, unknown>;
          const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
          if (!sessionId) {
            continue;
          }
          const channelName =
            typeof obj.channelName === "string" && obj.channelName.trim()
              ? obj.channelName.trim()
              : this.options.defaultChannelName(channelId);
          const guildName =
            this.options.persistGuildName &&
            typeof obj.guildName === "string" &&
            obj.guildName.trim()
              ? obj.guildName.trim()
              : undefined;
          this.bindings.set(channelId, {
            sessionId,
            channelName,
            ...(guildName !== undefined ? { guildName } : {}),
            paused: Boolean(obj.paused),
          });
        }
      }
    } catch (err) {
      this.options.log(
        "WARN",
        `Failed to read ${this.options.mapPath}, starting empty: ${String(err)}`,
      );
      this.bindings.clear();
    }
  }

  save(): void {
    try {
      mkdirSync(path.dirname(this.options.mapPath), { recursive: true });
      const serializable: Record<string, PersistedChatBinding> = {};
      for (const [channelId, binding] of this.bindings.entries()) {
        serializable[channelId] = {
          sessionId: binding.sessionId,
          channelName: binding.channelName,
          ...(this.options.persistGuildName && binding.guildName
            ? { guildName: binding.guildName }
            : {}),
          ...(binding.paused ? { paused: true } : {}),
        };
      }
      writeFileSync(this.options.mapPath, JSON.stringify(serializable, null, 2), "utf8");
    } catch (err) {
      this.options.log("ERROR", `Failed to write ${this.options.mapPath}: ${String(err)}`);
    }
  }
}

// ------------------------------------------------------------------
// Lagrange daemon HTTP + WebSocket client
// ------------------------------------------------------------------

export interface DaemonFetchResult {
  status: number;
  ok: boolean;
  bodyText: string;
  json: unknown;
}

export interface DaemonBridgeClientOptions {
  daemonUrl: string;
  daemonToken: string;
  fetchImpl: typeof fetch;
  webSocketFactory: (url: string) => WebSocketLike;
  reconnectBaseMs: number;
  log: BridgeLogFn;
  onSessionEvent: (event: LagrangeSessionEvent) => void;
}

export class DaemonBridgeClient {
  private readonly daemonUrl: string;
  private readonly daemonToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly reconnectBaseMs: number;
  private readonly log: BridgeLogFn;
  private readonly onSessionEvent: (event: LagrangeSessionEvent) => void;

  private subscribedSessions = new Set<string>();
  private ws: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;

  constructor(options: DaemonBridgeClientOptions) {
    this.daemonUrl = options.daemonUrl.replace(/\/+$/, "");
    this.daemonToken = options.daemonToken;
    this.fetchImpl = options.fetchImpl;
    this.webSocketFactory = options.webSocketFactory;
    this.reconnectBaseMs = options.reconnectBaseMs;
    this.log = options.log;
    this.onSessionEvent = options.onSessionEvent;
  }

  start(initialSessionIds: Iterable<string>): void {
    this.stopped = false;
    for (const sessionId of initialSessionIds) {
      this.subscribedSessions.add(sessionId);
    }
    this.connectWs();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
  }

  subscribeSession(sessionId: string): void {
    this.subscribedSessions.add(sessionId);
    if (this.ws && this.ws.readyState === WS_OPEN) {
      try {
        this.ws.send(
          JSON.stringify({
            type: "subscribe_session",
            sessionId,
            sinceSeq: 0,
            limit: 1,
          }),
        );
      } catch {
        // Will re-subscribe on reconnect
      }
    }
  }

  unsubscribeSession(sessionId: string): void {
    this.subscribedSessions.delete(sessionId);
    if (this.ws && this.ws.readyState === WS_OPEN) {
      try {
        this.ws.send(
          JSON.stringify({
            type: "unsubscribe_session",
            sessionId,
          }),
        );
      } catch {
        // Ignore
      }
    }
  }

  handleWsRaw(raw: string): void {
    let msg: LagrangeWsMessage;
    try {
      msg = JSON.parse(raw) as LagrangeWsMessage;
    } catch {
      return;
    }
    if (msg.type !== "session_event" || !msg.event) {
      return;
    }
    this.onSessionEvent(msg.event);
  }

  async fetch(apiPath: string, init?: RequestInit): Promise<DaemonFetchResult> {
    const res = await this.fetchImpl(`${this.daemonUrl}${apiPath}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.daemonToken}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    const bodyText = await res.text();
    let parsed: unknown = null;
    try {
      parsed = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, ok: res.ok, bodyText, json: parsed };
  }

  async createSession(options: {
    workspaceId: string | null;
    title: string;
    model?: string | null;
    createWorktree?: boolean;
    promptText?: string;
  }): Promise<string> {
    const basePayload: Record<string, unknown> = {
      workspaceId: options.workspaceId,
      title: options.title,
      lockTitle: true,
    };
    if (options.model) {
      basePayload.initialConfig = { model: options.model };
    }

    const wantWorktree = Boolean(options.createWorktree && options.workspaceId);
    const payload = wantWorktree
      ? {
          ...basePayload,
          createWorktree: true,
          ...(options.promptText?.trim() ? { promptText: options.promptText.trim() } : {}),
        }
      : basePayload;

    let res = await this.fetch("/sessions", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    if (!res.ok && wantWorktree && /not a git or jj repository/i.test(res.bodyText)) {
      this.log(
        "INFO",
        `Workspace ${options.workspaceId} is not a git/jj repo; creating session without worktree`,
      );
      res = await this.fetch("/sessions", {
        method: "POST",
        body: JSON.stringify(basePayload),
      });
    }

    if (!res.ok) {
      throw new Error(`Failed to create Lagrange session (${res.status}): ${res.bodyText}`);
    }
    const sessionId = (res.json as { session?: { id?: string } })?.session?.id;
    if (!sessionId) {
      throw new Error(`Lagrange create session response missing session.id: ${res.bodyText}`);
    }
    return sessionId;
  }

  async listProjects(): Promise<WorkspaceProject[]> {
    const res = await this.fetch("/workspaces");
    if (!res.ok || !res.json || typeof res.json !== "object") {
      throw new Error(`Failed to list Lagrange workspaces (${res.status}): ${res.bodyText}`);
    }
    const rawList = (res.json as { workspaces?: unknown[] }).workspaces ?? [];
    const projects: WorkspaceProject[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const ws = item as Record<string, unknown>;
      const id = typeof ws.id === "string" ? ws.id : "";
      const name = typeof ws.name === "string" ? ws.name : "";
      if (!id || !name) {
        continue;
      }
      projects.push({
        id,
        name,
        folder: typeof ws.path === "string" ? ws.path : "",
      });
    }
    return projects;
  }

  async listEnrichedSessions(
    options: { includeArchived?: boolean; limit?: number } = {},
  ): Promise<EnrichedSession[]> {
    const includeArchived = options.includeArchived ?? false;
    const limit = options.limit ?? 15;
    const [sessRes, projects] = await Promise.all([this.fetch("/sessions"), this.listProjects()]);
    if (!sessRes.ok || !sessRes.json || typeof sessRes.json !== "object") {
      throw new Error(`Failed to list Lagrange sessions (${sessRes.status}): ${sessRes.bodyText}`);
    }
    const wsById = new Map(projects.map((p) => [p.id, p]));
    const rawSessions = (sessRes.json as { sessions?: unknown[] }).sessions ?? [];
    const result: EnrichedSession[] = [];
    for (const item of rawSessions) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const s = item as Record<string, unknown>;
      if (!includeArchived && s.archived) {
        continue;
      }
      const wsId = typeof s.workspaceId === "string" ? s.workspaceId : "";
      result.push(this.toEnrichedSession(s, wsById.get(wsId)));
    }
    result.sort((a, b) => b.updatedAt - a.updatedAt);
    return limit > 0 ? result.slice(0, limit) : result;
  }

  private toEnrichedSession(
    s: Record<string, unknown>,
    ws: WorkspaceProject | undefined,
  ): EnrichedSession {
    return {
      id: typeof s.id === "string" ? s.id : "",
      title: typeof s.title === "string" && s.title ? s.title : "Untitled",
      status: typeof s.status === "string" ? s.status : "idle",
      workspaceId: typeof s.workspaceId === "string" ? s.workspaceId : "",
      workspaceName: ws?.name ?? "General",
      workspaceFolder: ws?.folder ?? "",
      updatedAt: typeof s.updatedAt === "number" ? s.updatedAt : 0,
    };
  }

  async getEnrichedSession(sessionId: string): Promise<EnrichedSession | null> {
    const res = await this.fetch(`/sessions/${encodeURIComponent(sessionId)}`);
    if (res.status === 404 || !res.ok || !res.json || typeof res.json !== "object") {
      return null;
    }
    const s = (res.json as { session?: Record<string, unknown> }).session;
    if (!s || typeof s.id !== "string") {
      return null;
    }
    const projects = await this.listProjects();
    const wsId = typeof s.workspaceId === "string" ? s.workspaceId : "";
    return this.toEnrichedSession(s, projects.find((p) => p.id === wsId));
  }

  async getSessionWorkspace(sessionId: string): Promise<WorkspaceProject | null> {
    const info = await this.getEnrichedSession(sessionId);
    if (!info || !info.workspaceId || info.workspaceName.toLowerCase() === "general") {
      return null;
    }
    return {
      id: info.workspaceId,
      name: info.workspaceName,
      folder: info.workspaceFolder,
    };
  }

  async findSession(query: string): Promise<EnrichedSession | null> {
    const trimmed = query.trim();
    const q = trimmed.toLowerCase();
    if (!q) {
      return null;
    }
    const exact = await this.getEnrichedSession(trimmed);
    if (exact) {
      return exact;
    }
    const sessions = await this.listEnrichedSessions({ includeArchived: true, limit: 0 });
    for (const s of sessions) {
      if (s.id.toLowerCase().startsWith(q)) {
        return s;
      }
    }
    for (const s of sessions) {
      if (s.title.toLowerCase() === q) {
        return s;
      }
    }
    for (const s of sessions) {
      if (s.title.toLowerCase().includes(q)) {
        return s;
      }
    }
    return null;
  }

  private connectWs(): void {
    if (this.stopped) {
      return;
    }
    const wsUrl = `${this.daemonUrl.replace(/^http/i, "ws")}/ws?token=${encodeURIComponent(this.daemonToken)}`;
    try {
      const ws = this.webSocketFactory(wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        this.reconnectAttempt = 0;
        for (const sessionId of this.subscribedSessions) {
          this.subscribeSession(sessionId);
        }
      };

      ws.onmessage = (ev) => {
        this.handleWsRaw(String(ev.data));
      };

      ws.onerror = () => {
        // onclose handles reconnect
      };

      ws.onclose = () => {
        if (this.ws === ws) {
          this.ws = null;
        }
        if (!this.stopped) {
          this.scheduleReconnect();
        }
      };
    } catch (err) {
      this.log("ERROR", `Lagrange WS connect error: ${String(err)}`);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return;
    }
    const delay = computeReconnectDelay(this.reconnectAttempt, this.reconnectBaseMs);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWs();
    }, delay);
  }
}

// ------------------------------------------------------------------
// Shared two-way session event relay (streaming turns + local echo)
// ------------------------------------------------------------------

export interface SessionEventRelayOptions {
  bindingStore: ChatBindingStore;
  tasks: AsyncTaskTracker;
  throttleMs: number;
  maxChunkLength: number;
  stripPromptPreamble?: string;
  formatMarkdown: (markdown: string) => string;
  chunkText: (formattedText: string, maxLen: number) => string[];
  sendMessage: (channelId: string, text: string) => Promise<string | null>;
  editMessage: (channelId: string, messageId: string, text: string) => Promise<boolean>;
}

function normalizeToolLabel(raw: string): string {
  const cleaned = raw.split(/\s+/).filter(Boolean).join(" ");
  if (!cleaned) {
    return "tool";
  }
  return cleaned.length > 100 ? `${cleaned.slice(0, 97)}...` : cleaned;
}

export class SessionEventRelay {
  private activeTurns = new Map<string, StreamingTurnState>();
  private originatedPrompts = new Map<string, number>();

  constructor(private readonly options: SessionEventRelayOptions) {}

  markOriginatedPrompt(sessionId: string): void {
    this.originatedPrompts.set(sessionId, (this.originatedPrompts.get(sessionId) ?? 0) + 1);
  }

  unmarkOriginatedPrompt(sessionId: string): boolean {
    const pending = this.originatedPrompts.get(sessionId) ?? 0;
    if (pending <= 0) {
      return false;
    }
    if (pending === 1) {
      this.originatedPrompts.delete(sessionId);
    } else {
      this.originatedPrompts.set(sessionId, pending - 1);
    }
    return true;
  }

  registerTurn(
    channelId: string,
    sessionId: string,
    messageId: string | null = null,
  ): StreamingTurnState {
    const turn = createStreamingTurnState(channelId, sessionId, messageId);
    this.activeTurns.set(channelId, turn);
    return turn;
  }

  removeTurn(channelId: string, turn: StreamingTurnState): void {
    if (this.activeTurns.get(channelId) === turn) {
      this.activeTurns.delete(channelId);
    }
  }

  cancelChannel(channelId: string): void {
    const turn = this.activeTurns.get(channelId);
    if (!turn) {
      return;
    }
    this.activeTurns.delete(channelId);
    cancelStreamingTurn(turn);
  }

  cancelAll(): void {
    for (const turn of this.activeTurns.values()) {
      cancelStreamingTurn(turn);
    }
    this.activeTurns.clear();
  }

  async sendChunked(channelId: string, markdown: string): Promise<void> {
    const formatted = this.options.formatMarkdown(markdown);
    const chunks = this.options.chunkText(formatted, this.options.maxChunkLength);
    for (const chunk of chunks) {
      const id = await this.options.sendMessage(channelId, chunk);
      if (!id) {
        break;
      }
    }
  }

  private getOrCreateActiveTurn(channelId: string, sessionId: string): StreamingTurnState {
    const existing = this.activeTurns.get(channelId);
    if (existing && !existing.finished && existing.sessionId === sessionId) {
      return existing;
    }
    return this.registerTurn(channelId, sessionId);
  }

  handleEvent(event: LagrangeSessionEvent): void {
    const boundChannelIds = this.options.bindingStore.getActiveChannelIdsForSession(event.sessionId);
    if (boundChannelIds.length === 0) {
      return;
    }

    if (event.type === "user_message") {
      if (this.unmarkOriginatedPrompt(event.sessionId)) {
        return;
      }
      let text = (event.text ?? "").trim();
      if (!text) {
        return;
      }
      const preamble = this.options.stripPromptPreamble;
      if (preamble && text.startsWith(preamble)) {
        text = text.slice(preamble.length).trim();
      }
      const quoted = text
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join("\n");
      const formatted = `💬 **Prompt (Lagrange):**\n${quoted}`;
      for (const cid of boundChannelIds) {
        this.options.tasks.track(this.sendChunked(cid, formatted));
      }
      return;
    }

    if (event.type === "turn_start") {
      for (const cid of boundChannelIds) {
        this.getOrCreateActiveTurn(cid, event.sessionId);
      }
      return;
    }

    if (event.type === "agent_message_chunk" && typeof event.text === "string" && event.text) {
      for (const cid of boundChannelIds) {
        const turn = this.getOrCreateActiveTurn(cid, event.sessionId);
        turn.rawText += event.text;
        turn.toolStatus = null;
        turn.approvalNote = null;
        this.scheduleFlush(turn);
      }
      return;
    }

    if (event.type === "tool_call") {
      const label = normalizeToolLabel(event.title || event.kind || "tool");
      for (const cid of boundChannelIds) {
        const turn = this.getOrCreateActiveTurn(cid, event.sessionId);
        turn.toolStatus = label;
        this.scheduleFlush(turn);
      }
      return;
    }

    if (event.type === "tool_call_update") {
      const st = (event.status ?? "").toLowerCase();
      if (st === "completed" || st === "failed") {
        for (const cid of boundChannelIds) {
          const turn = this.getOrCreateActiveTurn(cid, event.sessionId);
          turn.toolStatus = null;
          turn.approvalNote = null;
          this.scheduleFlush(turn);
        }
      } else if (event.title) {
        const label = normalizeToolLabel(event.title);
        for (const cid of boundChannelIds) {
          const turn = this.getOrCreateActiveTurn(cid, event.sessionId);
          turn.toolStatus = label;
          this.scheduleFlush(turn);
        }
      }
      return;
    }

    if (
      event.type === "agent_question" &&
      Array.isArray(event.questions) &&
      event.questions.length > 0
    ) {
      const formatted = formatAgentQuestions(event.questions);
      if (formatted) {
        for (const cid of boundChannelIds) {
          const turn = this.getOrCreateActiveTurn(cid, event.sessionId);
          turn.rawText = turn.rawText.trim()
            ? `${turn.rawText.trimEnd()}\n\n${formatted}`
            : formatted;
          this.scheduleFlush(turn);
        }
      }
      return;
    }

    if (event.type === "permission_request") {
      const title = (event.approval?.title || "Action").trim();
      const note = `Waiting for approval in Lagrange: \`${title}\``;
      for (const cid of boundChannelIds) {
        const turn = this.getOrCreateActiveTurn(cid, event.sessionId);
        turn.approvalNote = note;
        this.scheduleFlush(turn);
      }
      return;
    }

    if (event.type === "error") {
      const errMsg = event.message || "Unknown Lagrange agent error";
      for (const cid of boundChannelIds) {
        const turn = this.getOrCreateActiveTurn(cid, event.sessionId);
        this.finalizeTurn(turn, { errorText: errMsg });
      }
      return;
    }

    if (event.type === "turn_end") {
      for (const cid of boundChannelIds) {
        const turn = this.activeTurns.get(cid);
        if (turn && !turn.finished && turn.sessionId === event.sessionId) {
          this.finalizeTurn(turn, { stopReason: event.stopReason });
        }
      }
    }
  }

  private renderStreamingPreview(turn: StreamingTurnState): string {
    const body = this.options.formatMarkdown(turn.rawText.trim());
    let statusLine = "";
    if (turn.approvalNote) {
      statusLine = `⏳ ${turn.approvalNote}`;
    } else if (turn.toolStatus) {
      statusLine = `🔧 \`${turn.toolStatus}\``;
    }

    let combined: string;
    if (body && statusLine) {
      combined = `${body}\n\n${statusLine}`;
    } else if (body) {
      combined = body;
    } else if (statusLine) {
      combined = statusLine;
    } else {
      combined = "⏳ _Thinking..._";
    }

    if (combined.length > this.options.maxChunkLength) {
      combined = `${combined.slice(0, this.options.maxChunkLength - 3)}...`;
    }
    return combined;
  }

  private scheduleFlush(turn: StreamingTurnState): void {
    scheduleTurnFlush(turn, this.options.throttleMs, 20, () => {
      enqueueStreamingPreviewFlush(
        turn,
        this.options.tasks,
        () => this.renderStreamingPreview(turn),
        (text) => this.options.sendMessage(turn.channelId, text),
        (msgId, text) => this.options.editMessage(turn.channelId, msgId, text),
      );
    });
  }

  private finalizeTurn(
    turn: StreamingTurnState,
    opts: { errorText?: string; stopReason?: string },
  ): void {
    if (turn.finished) {
      return;
    }
    cancelStreamingTurn(turn);
    this.removeTurn(turn.channelId, turn);

    turn.flushChain = this.options.tasks.track(
      turn.flushChain.then(async () => {
        const body = turn.rawText.trim();
        let finalText: string;
        if (opts.errorText) {
          const errBlock = `⚠️ ${opts.errorText}`;
          finalText = body ? `${body}\n\n${errBlock}` : errBlock;
        } else if (!body) {
          if (opts.stopReason === "cancelled") {
            finalText = "_Stopped._";
          } else if (turn.messageId) {
            finalText = "_Done._";
          } else {
            return;
          }
        } else if (opts.stopReason === "cancelled") {
          finalText = `${body}\n\n_Stopped._`;
        } else {
          finalText = body;
        }

        const formatted = this.options.formatMarkdown(finalText);
        const chunks = this.options.chunkText(formatted, this.options.maxChunkLength);
        await deliverFinalTurnChunks(
          turn,
          chunks,
          (text) => this.options.sendMessage(turn.channelId, text),
          (msgId, text) => this.options.editMessage(turn.channelId, msgId, text),
          true,
        );
      }),
    );
  }
}

// ------------------------------------------------------------------
// Shared !command dispatch (!help, !bind, !unbind, !status, !stop, !new)
// ------------------------------------------------------------------

export interface BridgeCommandStatusInfo {
  surface: string;
  activeModel: string;
  workspace: WorkspaceProject | null;
  extraLines?: string[];
}

export interface BridgeCommandContext {
  platformLabel: string;
  targetId: string;
  isThread: boolean;
  daemon: DaemonBridgeClient;
  bindingStore: ChatBindingStore;
  relay: SessionEventRelay;
  onBind: (targetId: string, session: EnrichedSession) => void | Promise<void>;
  onUnbind: (targetId: string) => string | undefined;
  onNew: (prompt: string) => Promise<void>;
  getStatusInfo: (targetId: string) => Promise<BridgeCommandStatusInfo>;
}

function formatSessionsList(sessions: EnrichedSession[]): string {
  if (sessions.length === 0) {
    return "No Lagrange sessions found.";
  }
  const lines = ["🔗 **Recent Lagrange Sessions**"];
  for (const s of sessions) {
    const badge = s.status !== "idle" ? ` _(${s.status})_` : "";
    lines.push(`• \`${s.id.slice(0, 8)}\` — **${s.workspaceName}** · ${s.title}${badge}`);
  }
  lines.push("\n**Usage:** `!bind <session_id or title>`");
  return lines.join("\n");
}

export async function handleBridgeCommand(
  text: string,
  ctx: BridgeCommandContext,
): Promise<boolean> {
  const parsed = parseBangCommand(text);
  if (!parsed) {
    return false;
  }

  switch (parsed.command) {
    case "help": {
      const helpText = [
        `**Lagrange ${ctx.platformLabel} Bridge Commands**`,
        "• Mention the bot in any channel or thread (or message directly in a DM) to chat with Lagrange. All prompts and outputs sync two-way with Lagrange desktop/mobile.",
        "• `!new [prompt]` — Start a new thread (or reset DM) with a fresh Lagrange session. Only works in channels and DMs.",
        "• `!bind [session_id or title]` — List recent Lagrange sessions, or bind this channel/thread/DM to an existing conversation.",
        "• `!unbind` — Detach this channel/thread/DM from its bound Lagrange conversation.",
        "• `!stop` — Cancel the active turn in this channel/thread/DM.",
        "• `!status` — Show the bound Lagrange `session_id` and active workspace.",
      ].join("\n");
      await ctx.relay.sendChunked(ctx.targetId, helpText);
      return true;
    }

    case "bind": {
      try {
        if (!parsed.args) {
          const sessions = await ctx.daemon.listEnrichedSessions({ limit: 15 });
          await ctx.relay.sendChunked(ctx.targetId, formatSessionsList(sessions));
          return true;
        }
        const matched = await ctx.daemon.findSession(parsed.args);
        if (!matched) {
          const sessions = await ctx.daemon.listEnrichedSessions({ limit: 10 });
          await ctx.relay.sendChunked(
            ctx.targetId,
            `⚠️ No Lagrange session matched \`${parsed.args}\`.\n\n${formatSessionsList(sessions)}`,
          );
          return true;
        }
        await ctx.onBind(ctx.targetId, matched);
        await ctx.relay.sendChunked(
          ctx.targetId,
          `🔗 Bound this channel to **${matched.title}** (\`${matched.id}\`) in workspace \`${matched.workspaceName}\`.\n` +
            "All prompts and outputs from this Lagrange conversation will now stream here live.",
        );
      } catch (err) {
        await ctx.relay.sendChunked(
          ctx.targetId,
          `❌ Failed to bind session: \`${err instanceof Error ? err.message : String(err)}\``,
        );
      }
      return true;
    }

    case "unbind": {
      const previous = ctx.onUnbind(ctx.targetId);
      if (previous) {
        await ctx.relay.sendChunked(
          ctx.targetId,
          `🔓 Unbound this channel from Lagrange session \`${previous}\`.`,
        );
      } else {
        await ctx.relay.sendChunked(
          ctx.targetId,
          "This channel is not currently bound to a Lagrange session.",
        );
      }
      return true;
    }

    case "stop": {
      const binding = ctx.bindingStore.get(ctx.targetId);
      if (!binding) {
        await ctx.relay.sendChunked(ctx.targetId, "No active Lagrange session for this channel.");
        return true;
      }
      try {
        const res = await ctx.daemon.fetch(
          `/sessions/${encodeURIComponent(binding.sessionId)}/cancel`,
          { method: "POST" },
        );
        if (res.ok) {
          await ctx.relay.sendChunked(ctx.targetId, "🛑 Cancelled the active turn.");
        } else {
          await ctx.relay.sendChunked(
            ctx.targetId,
            "⚠️ Could not cancel turn (session may be idle).",
          );
        }
      } catch (err) {
        await ctx.relay.sendChunked(
          ctx.targetId,
          `❌ Failed to cancel turn: \`${err instanceof Error ? err.message : String(err)}\``,
        );
      }
      return true;
    }

    case "status": {
      const binding = ctx.bindingStore.get(ctx.targetId);
      const sessionId = binding?.sessionId ?? "(None yet — will be created on your next message)";
      let sessionTitle = "";
      if (binding) {
        try {
          const info = await ctx.daemon.getEnrichedSession(binding.sessionId);
          if (info) {
            sessionTitle = ` — **${info.title}** (${info.status})`;
          }
        } catch {
          // Ignore lookup error
        }
      }
      const statusInfo = await ctx.getStatusInfo(ctx.targetId);
      let projStr = "`General`";
      if (statusInfo.workspace) {
        const folderSuffix = statusInfo.workspace.folder
          ? ` — \`${statusInfo.workspace.folder}\``
          : "";
        projStr = `\`${statusInfo.workspace.name}\` (\`${statusInfo.workspace.id}\`)${folderSuffix}`;
      }
      const syncStatus = binding ? (binding.paused ? "Paused" : "Active") : "Unbound";
      const lines = [
        `**Sync:** ${syncStatus}`,
        `**Surface:** ${statusInfo.surface} (uses \`${statusInfo.activeModel}\`)`,
        `**Workspace:** ${projStr}`,
        `**Session ID:** \`${sessionId}\`${sessionTitle}`,
        ...(statusInfo.extraLines ?? []),
      ];
      await ctx.relay.sendChunked(ctx.targetId, lines.join("\n"));
      return true;
    }

    case "new": {
      if (ctx.isThread) {
        await ctx.relay.sendChunked(
          ctx.targetId,
          "⚠️ `!new` can only be used in a channel or DM, not inside a thread.",
        );
        return true;
      }
      await ctx.onNew(parsed.args);
      return true;
    }

    default:
      return false;
  }
}

// ------------------------------------------------------------------
// Shared base class for chat platform bridges (Discord, Slack)
// ------------------------------------------------------------------

export interface BaseChatBridgeOptions {
  platform: ChatPlatform;
  daemonUrl: string;
  daemonToken: string;
  mapPath: string;
  allowedUserIds?: string[];
  log?: BridgeLogFn;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocketLike;
  reconnectBaseMs?: number;
  defaultChannelName: (channelId: string) => string;
  persistGuildName?: boolean;
}

export abstract class BaseChatBridge {
  readonly platform: ChatPlatform;

  protected readonly log: BridgeLogFn;
  protected readonly fetchImpl: typeof fetch;
  protected readonly webSocketFactory: (url: string) => WebSocketLike;
  protected readonly reconnectBaseMs: number;
  protected readonly allowedUsers: Set<string>;
  protected readonly bindingStore: ChatBindingStore;
  protected readonly daemon: DaemonBridgeClient;
  protected readonly tasks = new AsyncTaskTracker();
  protected relay!: SessionEventRelay;

  constructor(options: BaseChatBridgeOptions) {
    this.platform = options.platform;
    this.log = options.log ?? createDefaultBridgeLog(`${options.platform}-bridge`);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.webSocketFactory =
      options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.allowedUsers = new Set(
      (options.allowedUserIds ?? []).map((id) => id.trim()).filter(Boolean),
    );
    this.bindingStore = new ChatBindingStore({
      platform: options.platform,
      mapPath: options.mapPath,
      log: this.log,
      defaultChannelName: options.defaultChannelName,
      persistGuildName: options.persistGuildName,
    });
    this.daemon = new DaemonBridgeClient({
      daemonUrl: options.daemonUrl,
      daemonToken: options.daemonToken,
      fetchImpl: this.fetchImpl,
      webSocketFactory: this.webSocketFactory,
      reconnectBaseMs: this.reconnectBaseMs,
      log: this.log,
      onSessionEvent: (event) => this.relay.handleEvent(event),
    });
  }

  listBindings(): ChatBinding[] {
    return this.bindingStore.listBindings();
  }

  getChannelSessionId(channelId: string): string | undefined {
    return this.bindingStore.getChannelSessionId(channelId);
  }

  setSessionPaused(sessionId: string, paused: boolean): boolean {
    return this.bindingStore.setSessionPaused(sessionId, paused, (channelId) => {
      this.relay.cancelChannel(channelId);
    });
  }

  unbindSession(sessionId: string): boolean {
    const removed = this.bindingStore.unbindSession(sessionId, (channelId) => {
      this.relay.cancelChannel(channelId);
    });
    if (removed) {
      this.daemon.unsubscribeSession(sessionId);
    }
    return removed;
  }

  onBindingsChanged(listener: (bindings: ChatBinding[]) => void): () => void {
    return this.bindingStore.onBindingsChanged(listener);
  }

  protected bindTarget(channelId: string, binding: PersistedChatBinding): string | undefined {
    const previous = this.bindingStore.get(channelId);
    this.bindingStore.set(channelId, binding);
    this.bindingStore.save();
    this.daemon.subscribeSession(binding.sessionId);
    if (
      previous &&
      previous.sessionId !== binding.sessionId &&
      !this.bindingStore.hasSession(previous.sessionId)
    ) {
      this.daemon.unsubscribeSession(previous.sessionId);
    }
    this.bindingStore.emitChanged();
    return previous?.sessionId;
  }

  protected unbindTargetBase(channelId: string): string | undefined {
    const previous = this.bindingStore.get(channelId);
    if (!previous) {
      return undefined;
    }
    this.bindingStore.delete(channelId);
    this.bindingStore.save();
    this.relay.cancelChannel(channelId);
    if (!this.bindingStore.hasSession(previous.sessionId)) {
      this.daemon.unsubscribeSession(previous.sessionId);
    }
    this.bindingStore.emitChanged();
    return previous.sessionId;
  }

  protected async postPromptWithRetry(params: {
    channelId: string;
    sessionId: string;
    body: Record<string, unknown>;
    statusMsgId?: string | null;
    recreateSession?: () => Promise<string>;
    errorPrefix?: string;
  }): Promise<void> {
    let sessionId = params.sessionId;
    const maxAttempts = params.recreateSession ? 2 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      this.daemon.subscribeSession(sessionId);
      const turn = this.relay.registerTurn(params.channelId, sessionId, params.statusMsgId ?? null);
      this.relay.markOriginatedPrompt(sessionId);

      const res = await this.daemon.fetch(`/sessions/${encodeURIComponent(sessionId)}/prompt`, {
        method: "POST",
        body: JSON.stringify(params.body),
      });

      if (res.ok) {
        return;
      }

      this.relay.unmarkOriginatedPrompt(sessionId);
      this.relay.removeTurn(params.channelId, turn);

      if (attempt === 0 && params.recreateSession && isSessionNotFound(res.status, res.bodyText)) {
        this.log(
          "INFO",
          `Session ${sessionId} not found for ${params.channelId}; creating fresh session`,
        );
        sessionId = await params.recreateSession();
        continue;
      }

      throw new Error(`${params.errorPrefix ?? "Prompt failed"} (${res.status}): ${res.bodyText}`);
    }
  }

  handleDaemonWsRaw(raw: string): void {
    this.daemon.handleWsRaw(raw);
  }

  async waitForIdle(): Promise<void> {
    await this.tasks.waitForIdle();
  }
}
