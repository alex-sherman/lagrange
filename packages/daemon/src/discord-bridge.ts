import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentQuestionItem, ChatBinding, PromptAttachment } from "@lagrange/shared";
import {
  DEFAULT_DISCORD_CHAT_MODEL,
  DEFAULT_DISCORD_THREAD_MODEL,
  type DiscordBridgeConfig,
} from "./config";
import type { ChatBindingController } from "./server";
import type { WebSocketLike } from "./slack-bridge";

export type { ChatBindingController, DiscordBridgeConfig, WebSocketLike };

export type DiscordBridgeLogFn = (level: "INFO" | "WARN" | "ERROR", message: string) => void;

export interface DiscordBridgeOptions {
  daemonUrl: string;
  daemonToken: string;
  dataDir: string;
  config: DiscordBridgeConfig;
  log?: DiscordBridgeLogFn;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocketLike;
  sleepImpl?: (ms: number) => Promise<void>;
  throttleMs?: number;
  reconnectBaseMs?: number;
  maxChunkLength?: number;
}

export interface PersistedDiscordBinding {
  sessionId: string;
  channelName: string;
  guildName?: string;
  paused?: boolean;
}

export interface DiscordUserPayload {
  id: string;
  username?: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface DiscordAttachmentPayload {
  id?: string;
  filename: string;
  content_type?: string | null;
  size?: number;
  url: string;
}

export interface DiscordChannelPayload {
  id: string;
  type: number;
  name?: string | null;
  guild_id?: string;
  parent_id?: string | null;
  recipients?: DiscordUserPayload[];
}

export interface DiscordMessagePayload {
  id: string;
  channel_id: string;
  guild_id?: string;
  author?: DiscordUserPayload;
  content?: string;
  attachments?: DiscordAttachmentPayload[];
}

interface DiscordGatewayPayload {
  op: number;
  d: unknown;
  s?: number | null;
  t?: string | null;
}

interface LagrangeSessionEvent {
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

interface LagrangeWsMessage {
  type: string;
  event?: LagrangeSessionEvent;
}

interface WorkspaceProject {
  id: string;
  name: string;
  folder: string;
}

interface EnrichedSession {
  id: string;
  title: string;
  status: string;
  workspaceId: string;
  workspaceName: string;
  workspaceFolder: string;
  updatedAt: number;
}

interface CachedChannel {
  id: string;
  type: number;
  name: string;
  guildId?: string;
  parentId?: string;
}

interface ActiveChannelTurn {
  sessionId: string;
  channelId: string;
  statusMsgId: string | null;
  rawText: string;
  toolStatus: string | null;
  approvalNote: string | null;
  lastEditAt: number;
  lastRendered: string;
  timer: ReturnType<typeof setTimeout> | null;
  finished: boolean;
  flushChain: Promise<void>;
}

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DEFAULT_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
// GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15)
const DISCORD_GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
const DEFAULT_THROTTLE_MS = 1200;
const DEFAULT_RECONNECT_BASE_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const DEFAULT_MAX_CHUNK_LENGTH = 1950;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_429_RETRIES = 3;
const WS_OPEN = 1;

const FATAL_GATEWAY_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const NON_RESUMABLE_CLOSE_CODES = new Set([4007, 4009]);

const CHANNEL_TYPE_GUILD_TEXT = 0;
const CHANNEL_TYPE_DM = 1;
const CHANNEL_TYPE_GUILD_ANNOUNCEMENT = 5;
const CHANNEL_TYPE_ANNOUNCEMENT_THREAD = 10;
const CHANNEL_TYPE_PUBLIC_THREAD = 11;
const CHANNEL_TYPE_PRIVATE_THREAD = 12;

export const DISCORD_PREAMBLE =
  "[Discord chat: respond concisely as in a chatroom — avoid walls of text unless necessary, " +
  "and use inline code (`file.py`) instead of `file://` links.]\n\n";

const MODEL_ALIASES: Record<string, string> = {
  flash: "gemini-4-hydrogen",
  flash_lite: "gemini-4-hydrogen",
  hydrogen: "gemini-4-hydrogen",
  pro: "gemini-4-neon",
  neon: "gemini-4-neon",
  carbon: "gemini-4-carbon",
};

export function resolveModelId(model?: string | null): string | null {
  if (!model) {
    return null;
  }
  const cleaned = model.trim();
  const lower = cleaned.toLowerCase();
  if (!lower || lower === "default" || lower === "inherit" || lower === "auto") {
    return null;
  }
  return MODEL_ALIASES[lower] ?? cleaned;
}

export function cleanDiscordMarkdown(text: string): string {
  if (!text) {
    return text;
  }
  let out = text.replace(/\[`?([^\]`\r\n]+)`?\]\(file:\/\/[^)]*\)/g, "`$1`");
  out = out.replace(/<file:\/\/\/[^>]+>/g, (match) => `\`${match.slice(1, -1)}\``);
  return out;
}

export function splitDiscordMessage(text: string, limit = DEFAULT_MAX_CHUNK_LENGTH): string[] {
  const cleaned = cleanDiscordMarkdown(text);
  const maxLen = Math.max(50, limit);
  if (cleaned.length <= maxLen) {
    return [cleaned];
  }

  const parts: string[] = [];
  let remaining = cleaned;

  while (remaining.length > maxLen) {
    const window = Math.max(1, maxLen - 8);
    const chunk = remaining.slice(0, window);

    let splitAt = chunk.lastIndexOf("\n\n");
    if (splitAt < window * 0.4) {
      splitAt = chunk.lastIndexOf("\n");
    }
    if (splitAt < window * 0.4) {
      splitAt = chunk.lastIndexOf(" ");
    }
    if (splitAt <= 0) {
      splitAt = window;
    }

    let part = remaining.slice(0, splitAt).trimEnd();
    let rest = remaining.slice(splitAt).replace(/^\n+/, "");

    const fenceCount = (part.match(/```/g) ?? []).length;
    if (fenceCount % 2 === 1) {
      part = `${part}\n\`\`\``;
      rest = `\`\`\`\n${rest}`;
    }

    if (part.length > 0) {
      parts.push(part);
    }
    remaining = rest;
  }

  if (remaining.length > 0) {
    parts.push(remaining);
  }
  return parts;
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

export function stripDiscordBotMention(text: string, botUserId?: string | null): string {
  const trimmed = text.trim();
  if (!botUserId) {
    return trimmed;
  }
  const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return trimmed.replace(new RegExp(`^<@!?${escaped}>\\s*`), "").trim();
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
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `${base} — ${months[now.getMonth()]} ${String(now.getDate()).padStart(2, "0")} ${hh}:${mm}`;
}

export function slugifyWorkspaceName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function isThreadChannelType(type: number): boolean {
  return (
    type === CHANNEL_TYPE_ANNOUNCEMENT_THREAD ||
    type === CHANNEL_TYPE_PUBLIC_THREAD ||
    type === CHANNEL_TYPE_PRIVATE_THREAD
  );
}

function isTextChannelType(type: number): boolean {
  return type === CHANNEL_TYPE_GUILD_TEXT || type === CHANNEL_TYPE_GUILD_ANNOUNCEMENT;
}

function formatChannelDisplayName(channel: CachedChannel | undefined, authorName?: string): string {
  if (!channel) {
    return authorName ? `DM (${authorName})` : "Discord Channel";
  }
  if (isThreadChannelType(channel.type)) {
    return channel.name ? `Thread: ${channel.name}` : "Thread";
  }
  if (isTextChannelType(channel.type)) {
    return channel.name ? `#${channel.name}` : `#${channel.id}`;
  }
  if (channel.type === CHANNEL_TYPE_DM) {
    return authorName ? `DM (${authorName})` : channel.name ? `DM (${channel.name})` : "DM";
  }
  return channel.name ? `#${channel.name}` : `Channel ${channel.id}`;
}

function describeChannelForSessionTitle(
  channel: CachedChannel | undefined,
  authorName: string,
): string {
  if (channel && isThreadChannelType(channel.type)) {
    return channel.name || channel.id;
  }
  if (channel && isTextChannelType(channel.type)) {
    return `#${channel.name || channel.id}`;
  }
  return `DM (${authorName})`;
}

function defaultLog(level: "INFO" | "WARN" | "ERROR", message: string): void {
  if (level === "ERROR" || level === "WARN") {
    console.error(`[discord-bridge] ${message}`);
  } else {
    console.log(`[discord-bridge] ${message}`);
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toGatewayUrl(base: string): string {
  const clean = base.replace(/\/+$/, "");
  if (clean.includes("?")) {
    return clean;
  }
  return `${clean}/?v=10&encoding=json`;
}

export class DiscordBridge implements ChatBindingController {
  readonly platform = "discord" as const;

  private readonly daemonUrl: string;
  private readonly daemonToken: string;
  private readonly mapPath: string;
  private readonly config: DiscordBridgeConfig;
  private readonly log: DiscordBridgeLogFn;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly throttleMs: number;
  private readonly reconnectBaseMs: number;
  private readonly maxChunkLength: number;
  private readonly allowedUsers: Set<string>;

  private bindings = new Map<string, PersistedDiscordBinding>();
  private bindingListeners = new Set<(bindings: ChatBinding[]) => void>();
  private channelProjects = new Map<string, WorkspaceProject>();
  private channelCache = new Map<string, CachedChannel>();
  private guildNames = new Map<string, string>();
  private discordOriginatedPrompts = new Map<string, number>();
  private activeTurns = new Map<string, ActiveChannelTurn>();
  private subscribedSessions = new Set<string>();
  private pendingTasks = new Set<Promise<void>>();

  private botUserId: string | null = null;
  private gatewaySessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private lastSeq: number | null = null;
  private heartbeatAcked = true;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  private discordWs: WebSocketLike | null = null;
  private daemonWs: WebSocketLike | null = null;
  private discordReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private daemonReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private discordReconnectAttempt = 0;
  private daemonReconnectAttempt = 0;
  private stopped = false;

  constructor(options: DiscordBridgeOptions) {
    this.daemonUrl = options.daemonUrl.replace(/\/+$/, "");
    this.daemonToken = options.daemonToken;
    this.mapPath = path.join(options.dataDir, "discord-map.json");
    this.config = options.config;
    this.log = options.log ?? defaultLog;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.webSocketFactory =
      options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.maxChunkLength = options.maxChunkLength ?? DEFAULT_MAX_CHUNK_LENGTH;
    this.allowedUsers = new Set(
      (options.config.allowedUserIds ?? []).map((id) => id.trim()).filter(Boolean),
    );
    this.loadChannelMap();
  }

  start(): void {
    if (!this.config.botToken?.trim()) {
      this.log("WARN", "Discord bridge enabled but botToken is missing; not starting");
      return;
    }
    if (this.allowedUsers.size === 0) {
      this.log("WARN", "Discord bridge has empty allowedUserIds; all Discord messages will be ignored");
    }
    this.stopped = false;
    this.log("INFO", "Starting Discord Gateway v10 bridge");
    for (const binding of this.bindings.values()) {
      this.subscribedSessions.add(binding.sessionId);
    }
    this.connectDaemonWs();
    void this.connectDiscordGateway();
  }

  stop(): void {
    this.stopped = true;
    this.clearHeartbeat();
    if (this.discordReconnectTimer) {
      clearTimeout(this.discordReconnectTimer);
      this.discordReconnectTimer = null;
    }
    if (this.daemonReconnectTimer) {
      clearTimeout(this.daemonReconnectTimer);
      this.daemonReconnectTimer = null;
    }
    for (const turn of this.activeTurns.values()) {
      turn.finished = true;
      if (turn.timer) {
        clearTimeout(turn.timer);
        turn.timer = null;
      }
    }
    this.activeTurns.clear();
    if (this.discordWs) {
      try {
        this.discordWs.close();
      } catch {
        // Ignore close errors
      }
      this.discordWs = null;
    }
    if (this.daemonWs) {
      try {
        this.daemonWs.close();
      } catch {
        // Ignore close errors
      }
      this.daemonWs = null;
    }
  }

  // ------------------------------------------------------------------
  // DiscordBindingController implementation
  // ------------------------------------------------------------------

  listBindings(): ChatBinding[] {
    const out: ChatBinding[] = [];
    for (const [channelId, b] of this.bindings.entries()) {
      out.push({
        platform: "discord",
        sessionId: b.sessionId,
        channelId,
        channelName: b.channelName || `#${channelId}`,
        guildName: b.guildName,
        paused: Boolean(b.paused),
      });
    }
    return out;
  }

  getChannelSessionId(channelId: string): string | undefined {
    return this.bindings.get(channelId)?.sessionId;
  }

  setSessionPaused(sessionId: string, paused: boolean): boolean {
    let matched = false;
    for (const [channelId, binding] of this.bindings.entries()) {
      if (binding.sessionId === sessionId) {
        matched = true;
        binding.paused = paused;
        if (paused) {
          this.cancelActiveTurnForChannel(channelId);
        }
      }
    }
    if (!matched) {
      return false;
    }
    this.saveChannelMap();
    this.emitBindingsChanged();
    return true;
  }

  unbindSession(sessionId: string): boolean {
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
      this.cancelActiveTurnForChannel(channelId);
    }
    this.saveChannelMap();
    this.sendDaemonUnsubscribe(sessionId);
    this.emitBindingsChanged();
    return true;
  }

  onBindingsChanged(listener: (bindings: ChatBinding[]) => void): () => void {
    this.bindingListeners.add(listener);
    return () => {
      this.bindingListeners.delete(listener);
    };
  }

  private emitBindingsChanged(): void {
    const snapshot = this.listBindings();
    for (const listener of this.bindingListeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore listener errors
      }
    }
  }

  private cancelActiveTurnForChannel(channelId: string): void {
    const turn = this.activeTurns.get(channelId);
    if (!turn) {
      return;
    }
    this.activeTurns.delete(channelId);
    turn.finished = true;
    if (turn.timer) {
      clearTimeout(turn.timer);
      turn.timer = null;
    }
  }

  // ------------------------------------------------------------------
  // Persistence (~/.lagrange/discord-map.json)
  // ------------------------------------------------------------------

  private loadChannelMap(): void {
    this.bindings.clear();
    if (!existsSync(this.mapPath)) {
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.mapPath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      for (const [channelId, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string" && value.trim()) {
          // Support legacy `{ channelId: sessionId }` format
          this.bindings.set(channelId, {
            sessionId: value.trim(),
            channelName: `#${channelId}`,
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
              : `#${channelId}`;
          const guildName =
            typeof obj.guildName === "string" && obj.guildName.trim()
              ? obj.guildName.trim()
              : undefined;
          this.bindings.set(channelId, {
            sessionId,
            channelName,
            guildName,
            paused: Boolean(obj.paused),
          });
        }
      }
    } catch (err) {
      this.log("WARN", `Failed to read ${this.mapPath}, starting empty: ${String(err)}`);
      this.bindings.clear();
    }
  }

  private saveChannelMap(): void {
    try {
      mkdirSync(path.dirname(this.mapPath), { recursive: true });
      const serializable: Record<string, PersistedDiscordBinding> = {};
      for (const [channelId, binding] of this.bindings.entries()) {
        serializable[channelId] = {
          sessionId: binding.sessionId,
          channelName: binding.channelName,
          ...(binding.guildName ? { guildName: binding.guildName } : {}),
          ...(binding.paused ? { paused: true } : {}),
        };
      }
      writeFileSync(this.mapPath, JSON.stringify(serializable, null, 2), "utf8");
    } catch (err) {
      this.log("ERROR", `Failed to write ${this.mapPath}: ${String(err)}`);
    }
  }

  private hasOtherBindingForSession(sessionId: string): boolean {
    for (const b of this.bindings.values()) {
      if (b.sessionId === sessionId) {
        return true;
      }
    }
    return false;
  }

  private bindChannelToSession(
    channelId: string,
    sessionId: string,
    authorName?: string,
  ): string | undefined {
    const previous = this.bindings.get(channelId);
    const cached = this.channelCache.get(channelId);
    const channelName = formatChannelDisplayName(cached, authorName);
    const guildName = cached?.guildId ? this.guildNames.get(cached.guildId) : previous?.guildName;

    this.bindings.set(channelId, {
      sessionId,
      channelName:
        cached || !previous?.channelName || previous.channelName === `#${channelId}`
          ? channelName
          : previous.channelName,
      guildName,
      paused: false,
    });
    this.saveChannelMap();
    this.sendDaemonSubscribe(sessionId);

    if (previous && previous.sessionId !== sessionId && !this.hasOtherBindingForSession(previous.sessionId)) {
      this.sendDaemonUnsubscribe(previous.sessionId);
    }

    this.emitBindingsChanged();
    return previous?.sessionId;
  }

  private unbindChannel(channelId: string): string | undefined {
    const previous = this.bindings.get(channelId);
    if (!previous) {
      return undefined;
    }
    this.bindings.delete(channelId);
    this.saveChannelMap();
    this.cancelActiveTurnForChannel(channelId);
    if (!this.hasOtherBindingForSession(previous.sessionId)) {
      this.sendDaemonUnsubscribe(previous.sessionId);
    }
    this.emitBindingsChanged();
    return previous.sessionId;
  }

  // ------------------------------------------------------------------
  // Discord REST v10 with 429 retry
  // ------------------------------------------------------------------

  private async discordRest<T = unknown>(
    method: string,
    endpoint: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; ok: boolean; data: T | null; bodyText: string }> {
    const url = `${DISCORD_API_BASE}${endpoint}`;

    for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt += 1) {
      const res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bot ${this.config.botToken}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

      const bodyText = await res.text();
      let parsed: unknown = null;
      try {
        parsed = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        parsed = null;
      }

      if (res.status === 429 && attempt < MAX_429_RETRIES) {
        const bodyRetry =
          parsed && typeof parsed === "object" && typeof (parsed as { retry_after?: unknown }).retry_after === "number"
            ? (parsed as { retry_after: number }).retry_after
            : null;
        const headerRetry = Number(res.headers.get("retry-after") ?? "");
        const retrySec =
          bodyRetry !== null
            ? bodyRetry
            : Number.isFinite(headerRetry) && headerRetry > 0
              ? headerRetry
              : 1;
        const waitMs = Math.min(15_000, Math.max(50, Math.ceil(retrySec * 1000) + 50));
        this.log("WARN", `Discord REST 429 on ${method} ${endpoint}; retrying in ${waitMs}ms`);
        await this.sleepImpl(waitMs);
        continue;
      }

      return { status: res.status, ok: res.ok, data: parsed as T | null, bodyText };
    }

    return { status: 429, ok: false, data: null, bodyText: "Rate limited" };
  }

  private async sendDiscordMessage(channelId: string, content: string): Promise<string | null> {
    const res = await this.discordRest<{ id?: string }>(
      "POST",
      `/channels/${encodeURIComponent(channelId)}/messages`,
      { content },
    );
    if (!res.ok) {
      this.log("WARN", `Discord sendMessage failed (${channelId}, ${res.status}): ${res.bodyText}`);
      return null;
    }
    return res.data?.id ?? null;
  }

  private async editDiscordMessage(
    channelId: string,
    messageId: string,
    content: string,
  ): Promise<boolean> {
    const res = await this.discordRest(
      "PATCH",
      `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
      { content },
    );
    if (!res.ok) {
      this.log(
        "WARN",
        `Discord editMessage failed (${channelId}/${messageId}, ${res.status}): ${res.bodyText}`,
      );
      return false;
    }
    return true;
  }

  private async sendChunkedMessage(channelId: string, text: string): Promise<void> {
    const chunks = splitDiscordMessage(text, this.maxChunkLength);
    for (const chunk of chunks) {
      const id = await this.sendDiscordMessage(channelId, chunk);
      if (!id) {
        break;
      }
    }
  }

  private async fetchAndCacheChannel(channelId: string): Promise<CachedChannel | undefined> {
    const existing = this.channelCache.get(channelId);
    if (existing) {
      return existing;
    }
    const res = await this.discordRest<DiscordChannelPayload>(
      "GET",
      `/channels/${encodeURIComponent(channelId)}`,
    );
    if (!res.ok || !res.data?.id) {
      return undefined;
    }
    return this.cacheChannelPayload(res.data);
  }

  private cacheChannelPayload(payload: DiscordChannelPayload): CachedChannel {
    let name = (payload.name ?? "").trim();
    if (!name && payload.type === CHANNEL_TYPE_DM && payload.recipients?.[0]) {
      const r = payload.recipients[0];
      name = (r.global_name || r.username || "").trim();
    }
    const cached: CachedChannel = {
      id: payload.id,
      type: payload.type,
      name,
      guildId: payload.guild_id,
      parentId: payload.parent_id ?? undefined,
    };
    this.channelCache.set(payload.id, cached);
    this.refreshBindingMetadata(payload.id);
    return cached;
  }

  private refreshBindingMetadata(channelId: string): void {
    const binding = this.bindings.get(channelId);
    const cached = this.channelCache.get(channelId);
    if (!binding || !cached) {
      return;
    }
    const nextName = formatChannelDisplayName(cached);
    const nextGuild = cached.guildId ? this.guildNames.get(cached.guildId) : binding.guildName;
    if (binding.channelName !== nextName || binding.guildName !== nextGuild) {
      binding.channelName = nextName;
      binding.guildName = nextGuild;
      this.saveChannelMap();
      this.emitBindingsChanged();
    }
  }

  private async hydrateBoundChannelMetadata(): Promise<void> {
    for (const [channelId, binding] of this.bindings.entries()) {
      const needsFetch =
        !this.channelCache.has(channelId) &&
        (!binding.channelName || binding.channelName === `#${channelId}`);
      if (needsFetch) {
        await this.fetchAndCacheChannel(channelId);
      } else {
        this.refreshBindingMetadata(channelId);
      }
    }
  }

  // ------------------------------------------------------------------
  // Discord Gateway v10 WebSocket
  // ------------------------------------------------------------------

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private async resolveGatewayUrl(): Promise<string> {
    if (this.gatewaySessionId && this.resumeGatewayUrl) {
      return toGatewayUrl(this.resumeGatewayUrl);
    }
    try {
      const res = await this.discordRest<{ url?: string }>("GET", "/gateway/bot");
      if (res.ok && res.data?.url) {
        return toGatewayUrl(res.data.url);
      }
    } catch {
      // Fall back to default gateway URL
    }
    return DEFAULT_GATEWAY_URL;
  }

  private async connectDiscordGateway(): Promise<void> {
    if (this.stopped) {
      return;
    }
    try {
      const gatewayUrl = await this.resolveGatewayUrl();
      if (this.stopped) {
        return;
      }

      const ws = this.webSocketFactory(gatewayUrl);
      this.discordWs = ws;
      this.heartbeatAcked = true;

      ws.onopen = () => {
        this.discordReconnectAttempt = 0;
        this.log("INFO", "Discord Gateway WebSocket connected");
      };

      ws.onmessage = (ev) => {
        this.handleDiscordGatewayRaw(String(ev.data));
      };

      ws.onerror = () => {
        // onclose handles reconnect
      };

      ws.onclose = (ev) => {
        this.clearHeartbeat();
        if (this.discordWs === ws) {
          this.discordWs = null;
        }
        if (this.stopped) {
          return;
        }
        const code =
          ev && typeof ev === "object" && "code" in ev && typeof (ev as { code: unknown }).code === "number"
            ? (ev as { code: number }).code
            : 0;
        if (FATAL_GATEWAY_CLOSE_CODES.has(code)) {
          this.log(
            "ERROR",
            `Discord Gateway closed with fatal code ${code} (check bot token / Message Content Intent); stopping reconnects`,
          );
          return;
        }
        if (NON_RESUMABLE_CLOSE_CODES.has(code)) {
          this.gatewaySessionId = null;
          this.resumeGatewayUrl = null;
          this.lastSeq = null;
        }
        this.log("WARN", `Discord Gateway disconnected (code=${code}); scheduling reconnect`);
        this.scheduleDiscordReconnect();
      };
    } catch (err) {
      this.log("ERROR", `Discord Gateway connect error: ${String(err)}`);
      this.scheduleDiscordReconnect();
    }
  }

  private scheduleDiscordReconnect(): void {
    if (this.stopped || this.discordReconnectTimer) {
      return;
    }
    const delay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      this.reconnectBaseMs * Math.pow(2, this.discordReconnectAttempt),
    );
    this.discordReconnectAttempt += 1;
    this.discordReconnectTimer = setTimeout(() => {
      this.discordReconnectTimer = null;
      void this.connectDiscordGateway();
    }, delay);
  }

  private sendGatewayPayload(payload: Record<string, unknown>): void {
    if (this.discordWs && this.discordWs.readyState === WS_OPEN) {
      try {
        this.discordWs.send(JSON.stringify(payload));
      } catch {
        // Ignore send errors; onclose will reconnect
      }
    }
  }

  private startHeartbeat(intervalMs: number): void {
    this.clearHeartbeat();
    this.heartbeatAcked = true;
    const safeInterval = Math.max(1000, intervalMs);
    this.heartbeatTimer = setInterval(() => {
      if (!this.heartbeatAcked) {
        this.log("WARN", "Discord Gateway heartbeat ACK missed; closing to reconnect");
        try {
          this.discordWs?.close();
        } catch {
          // Ignore close errors
        }
        return;
      }
      this.heartbeatAcked = false;
      this.sendGatewayPayload({ op: 1, d: this.lastSeq });
    }, safeInterval);
  }

  handleDiscordGatewayRaw(raw: string): void {
    let payload: DiscordGatewayPayload;
    try {
      payload = JSON.parse(raw) as DiscordGatewayPayload;
    } catch {
      return;
    }

    if (typeof payload.s === "number") {
      this.lastSeq = payload.s;
    }

    switch (payload.op) {
      case 10: {
        // HELLO
        const hello = (payload.d ?? {}) as { heartbeat_interval?: number };
        if (typeof hello.heartbeat_interval === "number" && hello.heartbeat_interval > 0) {
          this.startHeartbeat(hello.heartbeat_interval);
        }
        if (this.gatewaySessionId && this.lastSeq !== null) {
          this.sendGatewayPayload({
            op: 6,
            d: {
              token: this.config.botToken,
              session_id: this.gatewaySessionId,
              seq: this.lastSeq,
            },
          });
        } else {
          this.sendGatewayPayload({
            op: 2,
            d: {
              token: this.config.botToken,
              intents: DISCORD_GATEWAY_INTENTS,
              properties: {
                os: process.platform,
                browser: "lagrange",
                device: "lagrange",
              },
            },
          });
        }
        return;
      }
      case 1: {
        // HEARTBEAT request
        this.sendGatewayPayload({ op: 1, d: this.lastSeq });
        return;
      }
      case 11: {
        // HEARTBEAT_ACK
        this.heartbeatAcked = true;
        return;
      }
      case 7: {
        // RECONNECT
        this.log("INFO", "Discord Gateway requested reconnect");
        try {
          this.discordWs?.close();
        } catch {
          // Ignore
        }
        return;
      }
      case 9: {
        // INVALID_SESSION
        const resumable = Boolean(payload.d);
        if (!resumable) {
          this.gatewaySessionId = null;
          this.resumeGatewayUrl = null;
          this.lastSeq = null;
        }
        this.log("WARN", `Discord Gateway invalid session (resumable=${resumable}); reconnecting`);
        try {
          this.discordWs?.close();
        } catch {
          // Ignore
        }
        return;
      }
      case 0: {
        // DISPATCH
        this.handleGatewayDispatch(payload.t ?? "", payload.d);
        return;
      }
      default:
        return;
    }
  }

  private handleGatewayDispatch(eventType: string, data: unknown): void {
    if (!data || typeof data !== "object") {
      return;
    }

    if (eventType === "READY") {
      const ready = data as {
        user?: DiscordUserPayload;
        session_id?: string;
        resume_gateway_url?: string;
      };
      this.botUserId = ready.user?.id ?? null;
      this.gatewaySessionId = ready.session_id ?? null;
      this.resumeGatewayUrl = ready.resume_gateway_url ?? null;
      this.log(
        "INFO",
        `Discord bot ready as ${ready.user?.username ?? this.botUserId ?? "unknown"} (${this.bindings.size} bound channels)`,
      );
      for (const b of this.bindings.values()) {
        this.sendDaemonSubscribe(b.sessionId);
      }
      this.trackTask(this.hydrateBoundChannelMetadata());
      return;
    }

    if (eventType === "RESUMED") {
      this.log("INFO", "Discord Gateway session resumed");
      return;
    }

    if (eventType === "GUILD_CREATE") {
      const guild = data as {
        id?: string;
        name?: string;
        channels?: DiscordChannelPayload[];
        threads?: DiscordChannelPayload[];
      };
      if (guild.id && guild.name) {
        this.guildNames.set(guild.id, guild.name);
      }
      const allChannels = [...(guild.channels ?? []), ...(guild.threads ?? [])];
      for (const ch of allChannels) {
        if (!ch.guild_id && guild.id) {
          ch.guild_id = guild.id;
        }
        this.cacheChannelPayload(ch);
      }
      this.trackTask(this.autoAttachChannels(allChannels));
      return;
    }

    if (
      eventType === "CHANNEL_CREATE" ||
      eventType === "CHANNEL_UPDATE" ||
      eventType === "THREAD_CREATE" ||
      eventType === "THREAD_UPDATE"
    ) {
      const ch = data as DiscordChannelPayload;
      if (!ch.id) {
        return;
      }
      const prev = this.channelCache.get(ch.id);
      const cached = this.cacheChannelPayload(ch);
      if (isTextChannelType(cached.type) && (!prev || prev.name !== cached.name)) {
        this.channelProjects.delete(cached.id);
        this.trackTask(this.resolveChannelProject(cached.id).then(() => undefined));
      }
      return;
    }

    if (eventType === "MESSAGE_CREATE") {
      const msg = data as DiscordMessagePayload;
      this.trackTask(this.handleDiscordMessage(msg));
    }
  }

  private async autoAttachChannels(channels: DiscordChannelPayload[]): Promise<void> {
    for (const ch of channels) {
      if (isTextChannelType(ch.type)) {
        try {
          const proj = await this.resolveChannelProject(ch.id);
          if (proj) {
            this.log("INFO", `Auto-attached #${ch.name ?? ch.id} -> ${proj.name}`);
          }
        } catch {
          // Ignore workspace probe failures on startup
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // Lagrange Daemon WS & REST
  // ------------------------------------------------------------------

  private connectDaemonWs(): void {
    if (this.stopped) {
      return;
    }
    const wsUrl = `${this.daemonUrl.replace(/^http/i, "ws")}/ws?token=${encodeURIComponent(this.daemonToken)}`;
    try {
      const ws = this.webSocketFactory(wsUrl);
      this.daemonWs = ws;

      ws.onopen = () => {
        this.daemonReconnectAttempt = 0;
        for (const sessionId of this.subscribedSessions) {
          this.sendDaemonSubscribe(sessionId);
        }
      };

      ws.onmessage = (ev) => {
        this.handleDaemonWsRaw(String(ev.data));
      };

      ws.onerror = () => {
        // onclose handles reconnect
      };

      ws.onclose = () => {
        if (this.daemonWs === ws) {
          this.daemonWs = null;
        }
        if (!this.stopped) {
          this.scheduleDaemonReconnect();
        }
      };
    } catch (err) {
      this.log("ERROR", `Lagrange WS connect error: ${String(err)}`);
      this.scheduleDaemonReconnect();
    }
  }

  private scheduleDaemonReconnect(): void {
    if (this.stopped || this.daemonReconnectTimer) {
      return;
    }
    const delay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      this.reconnectBaseMs * Math.pow(2, this.daemonReconnectAttempt),
    );
    this.daemonReconnectAttempt += 1;
    this.daemonReconnectTimer = setTimeout(() => {
      this.daemonReconnectTimer = null;
      this.connectDaemonWs();
    }, delay);
  }

  private sendDaemonSubscribe(sessionId: string): void {
    this.subscribedSessions.add(sessionId);
    if (this.daemonWs && this.daemonWs.readyState === WS_OPEN) {
      try {
        this.daemonWs.send(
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

  private sendDaemonUnsubscribe(sessionId: string): void {
    this.subscribedSessions.delete(sessionId);
    if (this.daemonWs && this.daemonWs.readyState === WS_OPEN) {
      try {
        this.daemonWs.send(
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

  private async daemonFetch(
    apiPath: string,
    init?: RequestInit,
  ): Promise<{ status: number; ok: boolean; bodyText: string; json: unknown }> {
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

  private async listProjects(): Promise<WorkspaceProject[]> {
    const res = await this.daemonFetch("/workspaces");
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

  private async findProjectByChannelName(channelName: string): Promise<WorkspaceProject | null> {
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

    const projects = (await this.listProjects()).filter((p) => p.name.toLowerCase() !== "general");

    for (const p of projects) {
      const folderName = p.folder ? path.basename(p.folder).toLowerCase() : "";
      if (p.name.toLowerCase() === raw || (folderName && folderName === raw)) {
        return p;
      }
    }

    for (const p of projects) {
      const nameSlug = slugifyWorkspaceName(p.name);
      const folderSlug = p.folder ? slugifyWorkspaceName(path.basename(p.folder)) : "";
      if (candidates.has(nameSlug) || (folderSlug && candidates.has(folderSlug))) {
        return p;
      }
    }

    return null;
  }

  private async findProject(query: string): Promise<WorkspaceProject | null> {
    const q = query.trim().toLowerCase();
    if (!q) {
      return null;
    }
    const projects = await this.listProjects();

    for (const p of projects) {
      if (p.name.toLowerCase() === q || p.id.toLowerCase() === q) {
        return p;
      }
    }
    for (const p of projects) {
      if (p.folder && path.basename(p.folder).toLowerCase() === q) {
        return p;
      }
    }
    const slug = slugifyWorkspaceName(q);
    for (const p of projects) {
      const nameSlug = slugifyWorkspaceName(p.name);
      const folderSlug = p.folder ? slugifyWorkspaceName(path.basename(p.folder)) : "";
      if (slug && (nameSlug === slug || (folderSlug && folderSlug === slug))) {
        return p;
      }
    }
    for (const p of projects) {
      const folderName = p.folder ? path.basename(p.folder).toLowerCase() : "";
      if (p.name.toLowerCase().includes(q) || (folderName && folderName.includes(q))) {
        return p;
      }
    }
    return null;
  }

  private async resolveChannelProject(channelId: string): Promise<WorkspaceProject | null> {
    const cachedProj = this.channelProjects.get(channelId);
    if (cachedProj) {
      return cachedProj;
    }
    const ch = await this.fetchAndCacheChannel(channelId);
    if (!ch) {
      return null;
    }
    if (isTextChannelType(ch.type) && ch.name) {
      const matched = await this.findProjectByChannelName(ch.name);
      if (matched) {
        this.channelProjects.set(channelId, matched);
        return matched;
      }
    }
    if (isThreadChannelType(ch.type) && ch.parentId) {
      const parentProj = await this.resolveChannelProject(ch.parentId);
      if (parentProj) {
        this.channelProjects.set(channelId, parentProj);
        return parentProj;
      }
    }
    return null;
  }

  private async listEnrichedSessions(
    options: { includeArchived?: boolean; limit?: number } = {},
  ): Promise<EnrichedSession[]> {
    const includeArchived = options.includeArchived ?? false;
    const limit = options.limit ?? 15;
    const [sessRes, projects] = await Promise.all([
      this.daemonFetch("/sessions"),
      this.listProjects(),
    ]);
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
      const ws = wsById.get(wsId);
      result.push({
        id: typeof s.id === "string" ? s.id : "",
        title: typeof s.title === "string" && s.title ? s.title : "Untitled",
        status: typeof s.status === "string" ? s.status : "idle",
        workspaceId: wsId,
        workspaceName: ws?.name ?? "General",
        workspaceFolder: ws?.folder ?? "",
        updatedAt: typeof s.updatedAt === "number" ? s.updatedAt : 0,
      });
    }
    result.sort((a, b) => b.updatedAt - a.updatedAt);
    return limit > 0 ? result.slice(0, limit) : result;
  }

  private async getEnrichedSession(sessionId: string): Promise<EnrichedSession | null> {
    const res = await this.daemonFetch(`/sessions/${encodeURIComponent(sessionId)}`);
    if (res.status === 404 || !res.ok || !res.json || typeof res.json !== "object") {
      return null;
    }
    const s = (res.json as { session?: Record<string, unknown> }).session;
    if (!s || typeof s.id !== "string") {
      return null;
    }
    const projects = await this.listProjects();
    const wsId = typeof s.workspaceId === "string" ? s.workspaceId : "";
    const ws = projects.find((p) => p.id === wsId);
    return {
      id: s.id,
      title: typeof s.title === "string" && s.title ? s.title : "Untitled",
      status: typeof s.status === "string" ? s.status : "idle",
      workspaceId: wsId,
      workspaceName: ws?.name ?? "General",
      workspaceFolder: ws?.folder ?? "",
      updatedAt: typeof s.updatedAt === "number" ? s.updatedAt : 0,
    };
  }

  private async findSession(query: string): Promise<EnrichedSession | null> {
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

  private getModelForChannel(channel: CachedChannel | undefined): string {
    const isThread = channel ? isThreadChannelType(channel.type) : false;
    const raw = isThread
      ? this.config.threadModel || DEFAULT_DISCORD_THREAD_MODEL
      : this.config.chatModel || DEFAULT_DISCORD_CHAT_MODEL;
    return resolveModelId(raw) ?? raw;
  }

  private async createLagrangeSession(
    title: string,
    model: string,
    workspaceId: string | null,
  ): Promise<string> {
    const resolvedModel = resolveModelId(model);
    const payload: Record<string, unknown> = {
      workspaceId,
      title,
      lockTitle: true,
    };
    if (resolvedModel) {
      payload.initialConfig = { model: resolvedModel };
    }
    const res = await this.daemonFetch("/sessions", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`Failed to create Lagrange session (${res.status}): ${res.bodyText}`);
    }
    const sessionId = (res.json as { session?: { id?: string } })?.session?.id;
    if (!sessionId) {
      throw new Error(`Lagrange create session response missing session.id: ${res.bodyText}`);
    }
    return sessionId;
  }

  private isSessionNotFound(status: number, bodyText: string): boolean {
    if (status === 404) {
      return true;
    }
    return status === 500 && /session not found/i.test(bodyText);
  }

  // ------------------------------------------------------------------
  // Image attachment forwarding
  // ------------------------------------------------------------------

  private async extractImageAttachments(
    rawAttachments?: DiscordAttachmentPayload[],
  ): Promise<PromptAttachment[]> {
    if (!rawAttachments || rawAttachments.length === 0) {
      return [];
    }
    const out: PromptAttachment[] = [];
    for (const att of rawAttachments) {
      const ctype = (att.content_type ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (!ctype.startsWith("image/")) {
        continue;
      }
      if (typeof att.size === "number" && att.size > MAX_IMAGE_BYTES) {
        continue;
      }
      try {
        const res = await this.fetchImpl(att.url);
        if (!res.ok) {
          continue;
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > MAX_IMAGE_BYTES) {
          continue;
        }
        out.push({
          type: "image",
          mimeType: ctype,
          data: Buffer.from(buf).toString("base64"),
          name: att.filename,
        });
      } catch {
        continue;
      }
    }
    return out;
  }

  // ------------------------------------------------------------------
  // Incoming Discord message & command handling
  // ------------------------------------------------------------------

  async handleDiscordMessage(message: DiscordMessagePayload): Promise<void> {
    if (!message || !message.channel_id || !message.author?.id) {
      return;
    }
    if (message.author.bot) {
      return;
    }
    if (this.botUserId && message.author.id === this.botUserId) {
      return;
    }
    // Per-user auth: silently ignore unauthorized users (no reply spam)
    if (this.allowedUsers.size === 0 || !this.allowedUsers.has(message.author.id)) {
      return;
    }

    const channelId = message.channel_id;
    const authorName = message.author.global_name || message.author.username || message.author.id;
    if (!this.channelCache.has(channelId)) {
      if (!message.guild_id) {
        this.channelCache.set(channelId, {
          id: channelId,
          type: CHANNEL_TYPE_DM,
          name: authorName,
        });
      } else {
        await this.fetchAndCacheChannel(channelId);
      }
    }

    const content = stripDiscordBotMention(message.content ?? "", this.botUserId);
    const attachments = await this.extractImageAttachments(message.attachments);
    if (!content && attachments.length === 0) {
      return;
    }

    // !help
    if (/^!help(?:\s|$)/i.test(content)) {
      const helpText = [
        "**Lagrange Discord Bridge Commands**",
        "• Each server channel, thread, and DM maps to a Lagrange session and streams **all** outputs live (including prompts sent from Lagrange desktop/mobile).",
        "• `!bind [session_id or title]` — List recent Lagrange sessions, or bind this channel to an existing conversation.",
        "• `!unbind` — Detach this channel from its bound Lagrange conversation.",
        "• `!new [prompt]` — Create a new thread (or reset DM) with a fresh Lagrange session.",
        "• `!project [name] [prompt]` — List workspaces, or start a new session in a specific workspace.",
        "• `!stop` — Cancel the active turn in this channel/thread/DM.",
        "• `!status` — Show the bound Lagrange `session_id` and active workspace.",
      ].join("\n");
      await this.sendDiscordMessage(channelId, helpText);
      return;
    }

    // !bind [query]
    const bindMatch = content.match(/^!bind(?:\s+([\s\S]*))?$/i);
    if (bindMatch) {
      await this.handleBindCommand(channelId, (bindMatch[1] ?? "").trim(), authorName);
      return;
    }

    // !unbind
    if (/^!unbind(?:\s|$)/i.test(content)) {
      const previous = this.unbindChannel(channelId);
      if (previous) {
        await this.sendDiscordMessage(
          channelId,
          `🔓 Unbound this channel from Lagrange session \`${previous}\`.`,
        );
      } else {
        await this.sendDiscordMessage(
          channelId,
          "This channel is not currently bound to a Lagrange session.",
        );
      }
      return;
    }

    // !status
    if (/^!status(?:\s|$)/i.test(content)) {
      await this.handleStatusCommand(channelId);
      return;
    }

    // !stop
    if (/^!stop(?:\s|$)/i.test(content)) {
      await this.handleStopCommand(channelId);
      return;
    }

    // !project [name] [prompt]
    const projectMatch = content.match(/^!project(?:\s+([\s\S]*))?$/i);
    if (projectMatch) {
      await this.handleProjectCommand(
        message,
        authorName,
        (projectMatch[1] ?? "").trim(),
        attachments,
      );
      return;
    }

    // !new [prompt]
    const newMatch = content.match(/^!new(?:\s+([\s\S]*))?$/i);
    if (newMatch) {
      await this.startNewSession(
        message,
        authorName,
        (newMatch[1] ?? "").trim(),
        null,
        attachments,
      );
      return;
    }

    // Regular prompt: do not forward if syncing is paused for this channel
    const existingBinding = this.bindings.get(channelId);
    if (existingBinding?.paused) {
      return;
    }

    await this.runPromptInChannel(channelId, authorName, content, null, attachments);
  }

  private formatSessionsList(sessions: EnrichedSession[]): string {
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

  private formatProjectsList(projects: WorkspaceProject[]): string {
    if (projects.length === 0) {
      return "No workspaces found in Lagrange.";
    }
    const lines = ["📁 **Available Lagrange Workspaces**"];
    for (const p of projects) {
      const folderInfo = p.folder ? ` — \`${p.folder}\`` : "";
      lines.push(`• \`${p.name}\`${folderInfo}`);
    }
    lines.push("\n**Usage:** `!project <name> [prompt]`");
    return lines.join("\n");
  }

  private async handleBindCommand(
    channelId: string,
    query: string,
    authorName: string,
  ): Promise<void> {
    try {
      if (!query) {
        const sessions = await this.listEnrichedSessions({ limit: 15 });
        await this.sendChunkedMessage(channelId, this.formatSessionsList(sessions));
        return;
      }

      const matched = await this.findSession(query);
      if (!matched) {
        const sessions = await this.listEnrichedSessions({ limit: 10 });
        await this.sendChunkedMessage(
          channelId,
          `⚠️ No Lagrange session matched \`${query}\`.\n\n${this.formatSessionsList(sessions)}`,
        );
        return;
      }

      this.bindChannelToSession(channelId, matched.id, authorName);
      if (matched.workspaceId) {
        this.channelProjects.set(channelId, {
          id: matched.workspaceId,
          name: matched.workspaceName,
          folder: matched.workspaceFolder,
        });
      }
      await this.sendDiscordMessage(
        channelId,
        `🔗 Bound this channel to **${matched.title}** (\`${matched.id}\`) in workspace \`${matched.workspaceName}\`.\n` +
          "All prompts and outputs from this Lagrange conversation will now stream here live.",
      );
    } catch (err) {
      await this.sendDiscordMessage(
        channelId,
        `❌ Failed to bind session: \`${err instanceof Error ? err.message : String(err)}\``,
      );
    }
  }

  private async handleStopCommand(channelId: string): Promise<void> {
    const binding = this.bindings.get(channelId);
    if (!binding) {
      await this.sendDiscordMessage(channelId, "No active Lagrange session for this channel.");
      return;
    }
    try {
      const res = await this.daemonFetch(`/sessions/${encodeURIComponent(binding.sessionId)}/cancel`, {
        method: "POST",
      });
      if (res.ok) {
        await this.sendDiscordMessage(channelId, "🛑 Cancelled the active turn.");
      } else {
        await this.sendDiscordMessage(
          channelId,
          "⚠️ Could not cancel turn (session may be idle).",
        );
      }
    } catch (err) {
      await this.sendDiscordMessage(
        channelId,
        `❌ Failed to cancel turn: \`${err instanceof Error ? err.message : String(err)}\``,
      );
    }
  }

  private async handleStatusCommand(channelId: string): Promise<void> {
    const binding = this.bindings.get(channelId);
    const sessionId = binding?.sessionId ?? "(None yet — will be created on your next message)";
    let sessionTitle = "";
    if (binding) {
      try {
        const info = await this.getEnrichedSession(binding.sessionId);
        if (info) {
          sessionTitle = ` — **${info.title}** (${info.status})`;
        }
      } catch {
        // Ignore lookup error
      }
    }
    const ch = this.channelCache.get(channelId);
    const activeModel = this.getModelForChannel(ch);
    const surface = ch && isThreadChannelType(ch.type) ? "Thread" : "Channel / DM";
    const proj = await this.resolveChannelProject(channelId).catch(() => null);
    let projStr = "`General`";
    if (proj) {
      const folderSuffix = proj.folder ? ` — \`${proj.folder}\`` : "";
      projStr = `\`${proj.name}\` (\`${proj.id}\`)${folderSuffix}`;
    }
    const syncStatus = binding ? (binding.paused ? "Paused" : "Active") : "Unbound";
    const chatModel =
      resolveModelId(this.config.chatModel || DEFAULT_DISCORD_CHAT_MODEL) ??
      (this.config.chatModel || DEFAULT_DISCORD_CHAT_MODEL);
    const threadModel =
      resolveModelId(this.config.threadModel || DEFAULT_DISCORD_THREAD_MODEL) ??
      (this.config.threadModel || DEFAULT_DISCORD_THREAD_MODEL);

    await this.sendDiscordMessage(
      channelId,
      [
        `**Sync:** ${syncStatus}`,
        `**Surface:** ${surface} (uses \`${activeModel}\`)`,
        `**Workspace:** ${projStr}`,
        `**Session ID:** \`${sessionId}\`${sessionTitle}`,
        `**Chat Model:** \`${chatModel}\``,
        `**Thread Model:** \`${threadModel}\``,
      ].join("\n"),
    );
  }

  private async handleProjectCommand(
    message: DiscordMessagePayload,
    authorName: string,
    rawArgs: string,
    attachments: PromptAttachment[],
  ): Promise<void> {
    let projects: WorkspaceProject[];
    try {
      projects = await this.listProjects();
    } catch (err) {
      await this.sendDiscordMessage(
        message.channel_id,
        `❌ Failed to list workspaces: \`${err instanceof Error ? err.message : String(err)}\``,
      );
      return;
    }

    if (!rawArgs) {
      await this.sendChunkedMessage(message.channel_id, this.formatProjectsList(projects));
      return;
    }

    let matchedProject: WorkspaceProject | null = null;
    let prompt = "";
    const sorted = [...projects].sort((a, b) => b.name.length - a.name.length);
    for (const p of sorted) {
      const lowerArgs = rawArgs.toLowerCase();
      const lowerName = p.name.toLowerCase();
      if (lowerArgs === lowerName || lowerArgs.startsWith(`${lowerName} `)) {
        matchedProject = p;
        prompt = rawArgs.slice(p.name.length).trim();
        break;
      }
    }

    if (!matchedProject) {
      const match = rawArgs.match(/^(\S+)(?:\s+([\s\S]*))?$/);
      const query = match?.[1] ?? rawArgs;
      prompt = (match?.[2] ?? "").trim();
      matchedProject = await this.findProject(query);
    }

    if (!matchedProject) {
      const firstToken = rawArgs.split(/\s+/)[0] ?? rawArgs;
      await this.sendChunkedMessage(
        message.channel_id,
        `⚠️ Workspace \`${firstToken}\` not found.\n\n${this.formatProjectsList(projects)}`,
      );
      return;
    }

    await this.startNewSession(message, authorName, prompt, matchedProject, attachments);
  }

  private async startNewSession(
    message: DiscordMessagePayload,
    authorName: string,
    prompt: string,
    project: WorkspaceProject | null,
    attachments: PromptAttachment[],
  ): Promise<void> {
    const channelId = message.channel_id;
    const ch = await this.fetchAndCacheChannel(channelId);
    const activeProject = project ?? (await this.resolveChannelProject(channelId).catch(() => null));
    const threadName = makeThreadName(prompt, activeProject?.name);
    const projBanner = activeProject
      ? activeProject.folder
        ? ` in workspace \`${activeProject.name}\` (\`${activeProject.folder}\`)`
        : ` in workspace \`${activeProject.name}\``
      : "";

    if (ch && isTextChannelType(ch.type)) {
      const threadRes = await this.discordRest<DiscordChannelPayload>(
        "POST",
        `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(message.id)}/threads`,
        { name: threadName },
      );
      if (threadRes.status === 403) {
        await this.sendDiscordMessage(
          channelId,
          "⚠️ I don't have permission to create threads in this channel. Please grant the bot **Create Public Threads** and **Send Messages in Threads** permissions.",
        );
        return;
      }
      if (!threadRes.ok || !threadRes.data?.id) {
        await this.sendDiscordMessage(
          channelId,
          `❌ Failed to create thread (${threadRes.status}): \`${threadRes.bodyText}\``,
        );
        return;
      }
      const thread = this.cacheChannelPayload(threadRes.data);
      if (activeProject) {
        this.channelProjects.set(thread.id, activeProject);
      }
      if (prompt || attachments.length > 0) {
        await this.runPromptInChannel(thread.id, authorName, prompt, activeProject, attachments);
      } else {
        await this.sendDiscordMessage(
          thread.id,
          `🆕 **New thread started${projBanner}!** Send a message here to start this thread's Lagrange session.`,
        );
      }
      return;
    }

    if (ch && isThreadChannelType(ch.type) && ch.parentId) {
      const threadRes = await this.discordRest<DiscordChannelPayload>(
        "POST",
        `/channels/${encodeURIComponent(ch.parentId)}/threads`,
        { name: threadName, type: CHANNEL_TYPE_PUBLIC_THREAD },
      );
      if (threadRes.status === 403) {
        await this.sendDiscordMessage(
          channelId,
          "⚠️ I don't have permission to create threads in the parent channel.",
        );
        return;
      }
      if (!threadRes.ok || !threadRes.data?.id) {
        await this.sendDiscordMessage(
          channelId,
          `❌ Failed to create thread (${threadRes.status}): \`${threadRes.bodyText}\``,
        );
        return;
      }
      const thread = this.cacheChannelPayload(threadRes.data);
      if (activeProject) {
        this.channelProjects.set(thread.id, activeProject);
      }
      await this.sendDiscordMessage(channelId, `🆕 Created new thread${projBanner}: <#${thread.id}>`);
      if (prompt || attachments.length > 0) {
        await this.runPromptInChannel(thread.id, authorName, prompt, activeProject, attachments);
      } else {
        await this.sendDiscordMessage(
          thread.id,
          `🆕 **New thread started${projBanner}!** Send a message here to start this thread's Lagrange session.`,
        );
      }
      return;
    }

    // DM (or fallback): unbind and start fresh in this channel
    this.unbindChannel(channelId);
    if (activeProject) {
      this.channelProjects.set(channelId, activeProject);
    } else {
      this.channelProjects.delete(channelId);
    }
    if (prompt || attachments.length > 0) {
      await this.runPromptInChannel(channelId, authorName, prompt, activeProject, attachments);
    } else {
      await this.sendDiscordMessage(
        channelId,
        `🆕 Started a fresh Lagrange session${projBanner} for this DM. Send your next message!`,
      );
    }
  }

  private async runPromptInChannel(
    channelId: string,
    authorName: string,
    prompt: string,
    project: WorkspaceProject | null,
    attachments: PromptAttachment[],
  ): Promise<void> {
    if (project) {
      this.channelProjects.set(channelId, project);
    }
    const activeProject = await this.resolveChannelProject(channelId).catch(() => project);
    const workspaceId = activeProject?.id ?? null;
    const ch = this.channelCache.get(channelId);
    const chosenModel = this.getModelForChannel(ch);

    const statusMsgId = await this.sendDiscordMessage(channelId, "⏳ *Sending to Lagrange...*");

    const createFreshSession = async (): Promise<string> => {
      const projLabel = activeProject ? ` in \`${activeProject.name}\`` : "";
      if (statusMsgId) {
        await this.editDiscordMessage(
          channelId,
          statusMsgId,
          `🚀 *Starting new Lagrange session${projLabel} (\`${chosenModel}\`)...*`,
        );
      }
      const newId = await this.createLagrangeSession(
        describeChannelForSessionTitle(ch, authorName),
        chosenModel,
        workspaceId,
      );
      this.bindChannelToSession(channelId, newId, authorName);
      return newId;
    };

    try {
      let sessionId = this.bindings.get(channelId)?.sessionId;
      if (!sessionId) {
        sessionId = await createFreshSession();
      } else {
        this.sendDaemonSubscribe(sessionId);
      }

      const effectivePrompt = prompt ? `${DISCORD_PREAMBLE}${prompt}` : DISCORD_PREAMBLE.trim();

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const turn: ActiveChannelTurn = {
          sessionId,
          channelId,
          statusMsgId,
          rawText: "",
          toolStatus: null,
          approvalNote: null,
          lastEditAt: 0,
          lastRendered: "",
          timer: null,
          finished: false,
          flushChain: Promise.resolve(),
        };
        this.activeTurns.set(channelId, turn);
        this.discordOriginatedPrompts.set(
          sessionId,
          (this.discordOriginatedPrompts.get(sessionId) ?? 0) + 1,
        );

        const body: Record<string, unknown> = { text: effectivePrompt };
        if (attachments.length > 0) {
          body.attachments = attachments;
        }
        const res = await this.daemonFetch(`/sessions/${encodeURIComponent(sessionId)}/prompt`, {
          method: "POST",
          body: JSON.stringify(body),
        });

        if (res.ok) {
          return;
        }

        // Roll back optimistic state
        this.decrementDiscordOriginated(sessionId);
        if (this.activeTurns.get(channelId) === turn) {
          this.activeTurns.delete(channelId);
        }

        if (attempt === 0 && this.isSessionNotFound(res.status, res.bodyText)) {
          this.log("INFO", `Session ${sessionId} not found for ${channelId}; creating fresh session`);
          sessionId = await createFreshSession();
          continue;
        }

        throw new Error(`Lagrange prompt failed (${res.status}): ${res.bodyText}`);
      }
    } catch (err) {
      const msg = `❌ **Error communicating with Lagrange:** \`${err instanceof Error ? err.message : String(err)}\``;
      if (statusMsgId) {
        const edited = await this.editDiscordMessage(channelId, statusMsgId, msg);
        if (!edited) {
          await this.sendDiscordMessage(channelId, msg);
        }
      } else {
        await this.sendDiscordMessage(channelId, msg);
      }
    }
  }

  private decrementDiscordOriginated(sessionId: string): boolean {
    const pending = this.discordOriginatedPrompts.get(sessionId) ?? 0;
    if (pending <= 0) {
      return false;
    }
    if (pending === 1) {
      this.discordOriginatedPrompts.delete(sessionId);
    } else {
      this.discordOriginatedPrompts.set(sessionId, pending - 1);
    }
    return true;
  }

  // ------------------------------------------------------------------
  // Live two-way Lagrange WS event streaming
  // ------------------------------------------------------------------

  handleDaemonWsRaw(raw: string): void {
    let msg: LagrangeWsMessage;
    try {
      msg = JSON.parse(raw) as LagrangeWsMessage;
    } catch {
      return;
    }
    if (msg.type !== "session_event" || !msg.event) {
      return;
    }
    this.handleSessionEvent(msg.event);
  }

  private getActiveBoundChannelIds(sessionId: string): string[] {
    const ids: string[] = [];
    for (const [channelId, binding] of this.bindings.entries()) {
      if (binding.sessionId === sessionId && !binding.paused) {
        ids.push(channelId);
      }
    }
    return ids;
  }

  private getOrCreateActiveTurn(channelId: string, sessionId: string): ActiveChannelTurn {
    const existing = this.activeTurns.get(channelId);
    if (existing && !existing.finished && existing.sessionId === sessionId) {
      return existing;
    }
    const turn: ActiveChannelTurn = {
      sessionId,
      channelId,
      statusMsgId: null,
      rawText: "",
      toolStatus: null,
      approvalNote: null,
      lastEditAt: 0,
      lastRendered: "",
      timer: null,
      finished: false,
      flushChain: Promise.resolve(),
    };
    this.activeTurns.set(channelId, turn);
    return turn;
  }

  private handleSessionEvent(event: LagrangeSessionEvent): void {
    const boundChannelIds = this.getActiveBoundChannelIds(event.sessionId);
    if (boundChannelIds.length === 0) {
      return;
    }

    if (event.type === "user_message") {
      if (this.decrementDiscordOriginated(event.sessionId)) {
        return;
      }
      let text = (event.text ?? "").trim();
      if (!text) {
        return;
      }
      if (text.startsWith(DISCORD_PREAMBLE)) {
        text = text.slice(DISCORD_PREAMBLE.length).trim();
      }
      const quoted = text
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join("\n");
      const formatted = `💬 **Prompt (Lagrange):**\n${quoted}`;
      for (const cid of boundChannelIds) {
        this.trackTask(this.sendChunkedMessage(cid, formatted));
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
        this.scheduleTurnFlush(turn);
      }
      return;
    }

    if (event.type === "tool_call") {
      const rawLabel = (event.title || event.kind || "tool").split(/\s+/).filter(Boolean).join(" ");
      const label = rawLabel.length > 100 ? `${rawLabel.slice(0, 97)}...` : rawLabel || "tool";
      for (const cid of boundChannelIds) {
        const turn = this.getOrCreateActiveTurn(cid, event.sessionId);
        turn.toolStatus = label;
        this.scheduleTurnFlush(turn);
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
          this.scheduleTurnFlush(turn);
        }
      } else if (event.title) {
        const rawLabel = event.title.split(/\s+/).filter(Boolean).join(" ");
        const label = rawLabel.length > 100 ? `${rawLabel.slice(0, 97)}...` : rawLabel || "tool";
        for (const cid of boundChannelIds) {
          const turn = this.getOrCreateActiveTurn(cid, event.sessionId);
          turn.toolStatus = label;
          this.scheduleTurnFlush(turn);
        }
      }
      return;
    }

    if (event.type === "agent_question" && Array.isArray(event.questions) && event.questions.length > 0) {
      const formatted = formatAgentQuestions(event.questions);
      if (formatted) {
        for (const cid of boundChannelIds) {
          const turn = this.getOrCreateActiveTurn(cid, event.sessionId);
          turn.rawText = turn.rawText.trim()
            ? `${turn.rawText.trimEnd()}\n\n${formatted}`
            : formatted;
          this.scheduleTurnFlush(turn);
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
        this.scheduleTurnFlush(turn);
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

  private renderStreamingPreview(turn: ActiveChannelTurn): string {
    const body = cleanDiscordMarkdown(turn.rawText.trim());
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
      combined = "⏳ *Thinking...*";
    }

    if (combined.length > this.maxChunkLength) {
      combined = `${combined.slice(0, this.maxChunkLength - 3)}...`;
    }
    return combined;
  }

  private scheduleTurnFlush(turn: ActiveChannelTurn): void {
    if (turn.finished) {
      return;
    }
    const now = Date.now();
    const elapsed = now - turn.lastEditAt;
    if (elapsed >= this.throttleMs) {
      if (turn.timer) {
        clearTimeout(turn.timer);
        turn.timer = null;
      }
      this.enqueueStreamingFlush(turn);
      return;
    }
    if (!turn.timer) {
      const waitMs = Math.max(20, this.throttleMs - elapsed);
      turn.timer = setTimeout(() => {
        turn.timer = null;
        if (!turn.finished) {
          this.enqueueStreamingFlush(turn);
        }
      }, waitMs);
    }
  }

  private trackTask(promise: Promise<void>): Promise<void> {
    const tracked = promise.finally(() => {
      this.pendingTasks.delete(tracked);
    });
    this.pendingTasks.add(tracked);
    return tracked;
  }

  private enqueueStreamingFlush(turn: ActiveChannelTurn): void {
    turn.lastEditAt = Date.now();
    turn.flushChain = this.trackTask(
      turn.flushChain.then(async () => {
        if (turn.finished) {
          return;
        }
        const preview = this.renderStreamingPreview(turn);
        if (!preview || preview === turn.lastRendered) {
          return;
        }
        turn.lastRendered = preview;
        if (!turn.statusMsgId) {
          turn.statusMsgId = await this.sendDiscordMessage(turn.channelId, preview);
        } else {
          await this.editDiscordMessage(turn.channelId, turn.statusMsgId, preview);
        }
      }),
    );
  }

  private finalizeTurn(
    turn: ActiveChannelTurn,
    opts: { errorText?: string; stopReason?: string },
  ): void {
    if (turn.finished) {
      return;
    }
    turn.finished = true;
    if (turn.timer) {
      clearTimeout(turn.timer);
      turn.timer = null;
    }
    if (this.activeTurns.get(turn.channelId) === turn) {
      this.activeTurns.delete(turn.channelId);
    }

    turn.flushChain = this.trackTask(
      turn.flushChain.then(async () => {
        const body = turn.rawText.trim();
        let finalText: string;
        if (opts.errorText) {
          const errBlock = `⚠️ ${opts.errorText}`;
          finalText = body ? `${body}\n\n${errBlock}` : errBlock;
        } else if (!body) {
          if (opts.stopReason === "cancelled") {
            finalText = "_Stopped._";
          } else if (turn.statusMsgId) {
            finalText = "_Done._";
          } else {
            return;
          }
        } else if (opts.stopReason === "cancelled") {
          finalText = `${body}\n\n_Stopped._`;
        } else {
          finalText = body;
        }

        const chunks = splitDiscordMessage(finalText, this.maxChunkLength);
        const first = chunks[0];
        if (!first) {
          return;
        }

        if (turn.statusMsgId) {
          const edited =
            first === turn.lastRendered
              ? true
              : await this.editDiscordMessage(turn.channelId, turn.statusMsgId, first);
          if (!edited) {
            for (const chunk of chunks) {
              await this.sendDiscordMessage(turn.channelId, chunk);
            }
            return;
          }
          for (let i = 1; i < chunks.length; i += 1) {
            await this.sendDiscordMessage(turn.channelId, chunks[i]!);
          }
        } else {
          for (const chunk of chunks) {
            await this.sendDiscordMessage(turn.channelId, chunk);
          }
        }
      }),
    );
  }

  /** Resolves once all currently queued async tasks & Discord flushes have settled (useful in tests). */
  async waitForIdle(): Promise<void> {
    while (this.pendingTasks.size > 0) {
      await Promise.all([...this.pendingTasks]);
    }
  }
}

export function startDiscordBridge(options: DiscordBridgeOptions): DiscordBridge {
  const bridge = new DiscordBridge(options);
  bridge.start();
  return bridge;
}
