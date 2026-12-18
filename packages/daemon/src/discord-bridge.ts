import path from "node:path";
import type { ChatBinding, PromptAttachment } from "@lagrange/shared";
import {
  AsyncTaskTracker,
  type BridgeLogFn,
  cancelStreamingTurn,
  ChatBindingStore,
  chunkMarkdownText,
  createDefaultBridgeLog,
  createStreamingTurnState,
  DaemonBridgeClient,
  DEFAULT_RECONNECT_BASE_MS,
  deliverFinalTurnChunks,
  enqueueStreamingPreviewFlush,
  formatAgentQuestions,
  isSessionNotFound,
  type LagrangeSessionEvent,
  matchWorkspaceByChannelName,
  matchWorkspaceByQuery,
  parseBangCommand,
  type PersistedChatBinding,
  scheduleTurnFlush,
  slugifyWorkspaceName,
  type StreamingTurnState,
  type WebSocketLike,
  type WorkspaceProject,
} from "./chat-bridge-core";
import {
  DEFAULT_DISCORD_CHAT_MODEL,
  DEFAULT_DISCORD_THREAD_MODEL,
  type DiscordBridgeConfig,
} from "./config";
import { DiscordGatewayClient, DiscordRestClient } from "./discord-gateway";
import type { ChatBindingController } from "./server";

export type { ChatBindingController, DiscordBridgeConfig, WebSocketLike };
export { formatAgentQuestions, slugifyWorkspaceName };

export type DiscordBridgeLogFn = BridgeLogFn;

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

export type PersistedDiscordBinding = PersistedChatBinding;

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

const DEFAULT_THROTTLE_MS = 1200;
const DEFAULT_MAX_CHUNK_LENGTH = 1950;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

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
  return chunkMarkdownText(cleanDiscordMarkdown(text), limit, {
    minLen: 50,
    reserve: 8,
    trimStart: false,
  });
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

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class DiscordBridge implements ChatBindingController {
  readonly platform = "discord" as const;

  private readonly config: DiscordBridgeConfig;
  private readonly log: DiscordBridgeLogFn;
  private readonly fetchImpl: typeof fetch;
  private readonly throttleMs: number;
  private readonly maxChunkLength: number;
  private readonly allowedUsers: Set<string>;
  private readonly bindingStore: ChatBindingStore;
  private readonly daemon: DaemonBridgeClient;
  private readonly rest: DiscordRestClient;
  private readonly gateway: DiscordGatewayClient;
  private readonly tasks = new AsyncTaskTracker();

  private channelProjects = new Map<string, WorkspaceProject>();
  private channelCache = new Map<string, CachedChannel>();
  private guildNames = new Map<string, string>();
  private discordOriginatedPrompts = new Map<string, number>();
  private activeTurns = new Map<string, StreamingTurnState>();
  private botUserId: string | null = null;

  constructor(options: DiscordBridgeOptions) {
    this.config = options.config;
    this.log = options.log ?? createDefaultBridgeLog("discord-bridge");
    this.fetchImpl = options.fetchImpl ?? fetch;
    const webSocketFactory =
      options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    const sleepImpl = options.sleepImpl ?? defaultSleep;
    const reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.maxChunkLength = options.maxChunkLength ?? DEFAULT_MAX_CHUNK_LENGTH;
    this.allowedUsers = new Set(
      (options.config.allowedUserIds ?? []).map((id) => id.trim()).filter(Boolean),
    );
    this.bindingStore = new ChatBindingStore({
      platform: "discord",
      mapPath: path.join(options.dataDir, "discord-map.json"),
      log: this.log,
      defaultChannelName: (channelId) => `#${channelId}`,
      persistGuildName: true,
    });
    this.daemon = new DaemonBridgeClient({
      daemonUrl: options.daemonUrl,
      daemonToken: options.daemonToken,
      fetchImpl: this.fetchImpl,
      webSocketFactory,
      reconnectBaseMs,
      log: this.log,
      onSessionEvent: (event) => this.handleSessionEvent(event),
    });
    this.rest = new DiscordRestClient({
      botToken: options.config.botToken,
      fetchImpl: this.fetchImpl,
      sleepImpl,
      log: this.log,
    });
    this.gateway = new DiscordGatewayClient({
      botToken: options.config.botToken,
      rest: this.rest,
      webSocketFactory,
      reconnectBaseMs,
      log: this.log,
      onDispatch: (eventType, data) => this.handleGatewayDispatch(eventType, data),
    });
    this.bindingStore.load();
  }

  start(): void {
    if (!this.config.botToken?.trim()) {
      this.log("WARN", "Discord bridge enabled but botToken is missing; not starting");
      return;
    }
    if (this.allowedUsers.size === 0) {
      this.log("WARN", "Discord bridge has empty allowedUserIds; all Discord messages will be ignored");
    }
    this.log("INFO", "Starting Discord Gateway v10 bridge");
    const initialSessions = Array.from(this.bindingStore.values(), (b) => b.sessionId);
    this.daemon.start(initialSessions);
    this.gateway.start();
  }

  stop(): void {
    for (const turn of this.activeTurns.values()) {
      cancelStreamingTurn(turn);
    }
    this.activeTurns.clear();
    this.gateway.stop();
    this.daemon.stop();
  }

  // ------------------------------------------------------------------
  // ChatBindingController implementation
  // ------------------------------------------------------------------

  listBindings(): ChatBinding[] {
    return this.bindingStore.listBindings();
  }

  getChannelSessionId(channelId: string): string | undefined {
    return this.bindingStore.getChannelSessionId(channelId);
  }

  setSessionPaused(sessionId: string, paused: boolean): boolean {
    return this.bindingStore.setSessionPaused(sessionId, paused, (channelId) => {
      this.cancelActiveTurnForChannel(channelId);
    });
  }

  unbindSession(sessionId: string): boolean {
    const removed = this.bindingStore.unbindSession(sessionId, (channelId) => {
      this.cancelActiveTurnForChannel(channelId);
    });
    if (removed) {
      this.daemon.unsubscribeSession(sessionId);
    }
    return removed;
  }

  onBindingsChanged(listener: (bindings: ChatBinding[]) => void): () => void {
    return this.bindingStore.onBindingsChanged(listener);
  }

  private cancelActiveTurnForChannel(channelId: string): void {
    const turn = this.activeTurns.get(channelId);
    if (!turn) {
      return;
    }
    this.activeTurns.delete(channelId);
    cancelStreamingTurn(turn);
  }

  private bindChannelToSession(
    channelId: string,
    sessionId: string,
    authorName?: string,
  ): string | undefined {
    const previous = this.bindingStore.get(channelId);
    const cached = this.channelCache.get(channelId);
    const channelName = formatChannelDisplayName(cached, authorName);
    const guildName = cached?.guildId ? this.guildNames.get(cached.guildId) : previous?.guildName;

    this.bindingStore.set(channelId, {
      sessionId,
      channelName:
        cached || !previous?.channelName || previous.channelName === `#${channelId}`
          ? channelName
          : previous.channelName,
      guildName,
      paused: false,
    });
    this.bindingStore.save();
    this.daemon.subscribeSession(sessionId);

    if (previous && previous.sessionId !== sessionId && !this.bindingStore.hasSession(previous.sessionId)) {
      this.daemon.unsubscribeSession(previous.sessionId);
    }

    this.bindingStore.emitChanged();
    return previous?.sessionId;
  }

  private unbindChannel(channelId: string): string | undefined {
    const previous = this.bindingStore.get(channelId);
    if (!previous) {
      return undefined;
    }
    this.bindingStore.delete(channelId);
    this.bindingStore.save();
    this.cancelActiveTurnForChannel(channelId);
    if (!this.bindingStore.hasSession(previous.sessionId)) {
      this.daemon.unsubscribeSession(previous.sessionId);
    }
    this.bindingStore.emitChanged();
    return previous.sessionId;
  }

  // ------------------------------------------------------------------
  // Discord channel metadata & messaging helpers
  // ------------------------------------------------------------------

  private async sendChunkedMessage(channelId: string, text: string): Promise<void> {
    const chunks = splitDiscordMessage(text, this.maxChunkLength);
    for (const chunk of chunks) {
      const id = await this.rest.sendMessage(channelId, chunk);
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
    const res = await this.rest.request<DiscordChannelPayload>(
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
    const binding = this.bindingStore.get(channelId);
    const cached = this.channelCache.get(channelId);
    if (!binding || !cached) {
      return;
    }
    const nextName = formatChannelDisplayName(cached);
    const nextGuild = cached.guildId ? this.guildNames.get(cached.guildId) : binding.guildName;
    if (binding.channelName !== nextName || binding.guildName !== nextGuild) {
      binding.channelName = nextName;
      binding.guildName = nextGuild;
      this.bindingStore.save();
      this.bindingStore.emitChanged();
    }
  }

  private async hydrateBoundChannelMetadata(): Promise<void> {
    for (const [channelId, binding] of this.bindingStore.entries()) {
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
  // Discord Gateway dispatch handling
  // ------------------------------------------------------------------

  handleDiscordGatewayRaw(raw: string): void {
    this.gateway.handleRaw(raw);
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
      this.gateway.setSessionInfo(ready.session_id ?? null, ready.resume_gateway_url ?? null);
      this.log(
        "INFO",
        `Discord bot ready as ${ready.user?.username ?? this.botUserId ?? "unknown"} (${this.bindingStore.size} bound channels)`,
      );
      for (const b of this.bindingStore.values()) {
        this.daemon.subscribeSession(b.sessionId);
      }
      this.tasks.track(this.hydrateBoundChannelMetadata());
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
      this.tasks.track(this.autoAttachChannels(allChannels));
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
        this.tasks.track(this.resolveChannelProject(cached.id).then(() => undefined));
      }
      return;
    }

    if (eventType === "MESSAGE_CREATE") {
      const msg = data as DiscordMessagePayload;
      this.tasks.track(this.handleDiscordMessage(msg));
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
  // Lagrange workspace & session lookup
  // ------------------------------------------------------------------

  private async listProjects(): Promise<WorkspaceProject[]> {
    const res = await this.daemon.fetch("/workspaces");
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
      const matched = matchWorkspaceByChannelName(await this.listProjects(), ch.name);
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
      this.daemon.fetch("/sessions"),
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
    const res = await this.daemon.fetch(`/sessions/${encodeURIComponent(sessionId)}`);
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
    const res = await this.daemon.fetch("/sessions", {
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

    const parsedCmd = parseBangCommand(content);
    switch (parsedCmd?.command) {
      case "help": {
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
        await this.rest.sendMessage(channelId, helpText);
        return;
      }
      case "bind": {
        await this.handleBindCommand(channelId, parsedCmd.args, authorName);
        return;
      }
      case "unbind": {
        const previous = this.unbindChannel(channelId);
        if (previous) {
          await this.rest.sendMessage(
            channelId,
            `🔓 Unbound this channel from Lagrange session \`${previous}\`.`,
          );
        } else {
          await this.rest.sendMessage(
            channelId,
            "This channel is not currently bound to a Lagrange session.",
          );
        }
        return;
      }
      case "status": {
        await this.handleStatusCommand(channelId);
        return;
      }
      case "stop": {
        await this.handleStopCommand(channelId);
        return;
      }
      case "project": {
        await this.handleProjectCommand(message, authorName, parsedCmd.args, attachments);
        return;
      }
      case "new": {
        await this.startNewSession(message, authorName, parsedCmd.args, null, attachments);
        return;
      }
      default:
        break;
    }

    // Regular prompt: do not forward if syncing is paused for this channel
    if (this.bindingStore.get(channelId)?.paused) {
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
      await this.rest.sendMessage(
        channelId,
        `🔗 Bound this channel to **${matched.title}** (\`${matched.id}\`) in workspace \`${matched.workspaceName}\`.\n` +
          "All prompts and outputs from this Lagrange conversation will now stream here live.",
      );
    } catch (err) {
      await this.rest.sendMessage(
        channelId,
        `❌ Failed to bind session: \`${err instanceof Error ? err.message : String(err)}\``,
      );
    }
  }

  private async handleStopCommand(channelId: string): Promise<void> {
    const binding = this.bindingStore.get(channelId);
    if (!binding) {
      await this.rest.sendMessage(channelId, "No active Lagrange session for this channel.");
      return;
    }
    try {
      const res = await this.daemon.fetch(`/sessions/${encodeURIComponent(binding.sessionId)}/cancel`, {
        method: "POST",
      });
      if (res.ok) {
        await this.rest.sendMessage(channelId, "🛑 Cancelled the active turn.");
      } else {
        await this.rest.sendMessage(
          channelId,
          "⚠️ Could not cancel turn (session may be idle).",
        );
      }
    } catch (err) {
      await this.rest.sendMessage(
        channelId,
        `❌ Failed to cancel turn: \`${err instanceof Error ? err.message : String(err)}\``,
      );
    }
  }

  private async handleStatusCommand(channelId: string): Promise<void> {
    const binding = this.bindingStore.get(channelId);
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

    await this.rest.sendMessage(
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
      await this.rest.sendMessage(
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
      matchedProject = matchWorkspaceByQuery(projects, query);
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
      const threadRes = await this.rest.request<DiscordChannelPayload>(
        "POST",
        `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(message.id)}/threads`,
        { name: threadName },
      );
      if (threadRes.status === 403) {
        await this.rest.sendMessage(
          channelId,
          "⚠️ I don't have permission to create threads in this channel. Please grant the bot **Create Public Threads** and **Send Messages in Threads** permissions.",
        );
        return;
      }
      if (!threadRes.ok || !threadRes.data?.id) {
        await this.rest.sendMessage(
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
        await this.rest.sendMessage(
          thread.id,
          `🆕 **New thread started${projBanner}!** Send a message here to start this thread's Lagrange session.`,
        );
      }
      return;
    }

    if (ch && isThreadChannelType(ch.type) && ch.parentId) {
      const threadRes = await this.rest.request<DiscordChannelPayload>(
        "POST",
        `/channels/${encodeURIComponent(ch.parentId)}/threads`,
        { name: threadName, type: CHANNEL_TYPE_PUBLIC_THREAD },
      );
      if (threadRes.status === 403) {
        await this.rest.sendMessage(
          channelId,
          "⚠️ I don't have permission to create threads in the parent channel.",
        );
        return;
      }
      if (!threadRes.ok || !threadRes.data?.id) {
        await this.rest.sendMessage(
          channelId,
          `❌ Failed to create thread (${threadRes.status}): \`${threadRes.bodyText}\``,
        );
        return;
      }
      const thread = this.cacheChannelPayload(threadRes.data);
      if (activeProject) {
        this.channelProjects.set(thread.id, activeProject);
      }
      await this.rest.sendMessage(channelId, `🆕 Created new thread${projBanner}: <#${thread.id}>`);
      if (prompt || attachments.length > 0) {
        await this.runPromptInChannel(thread.id, authorName, prompt, activeProject, attachments);
      } else {
        await this.rest.sendMessage(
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
      await this.rest.sendMessage(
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

    const statusMsgId = await this.rest.sendMessage(channelId, "⏳ *Sending to Lagrange...*");

    const createFreshSession = async (): Promise<string> => {
      const projLabel = activeProject ? ` in \`${activeProject.name}\`` : "";
      if (statusMsgId) {
        await this.rest.editMessage(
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
      let sessionId = this.bindingStore.getChannelSessionId(channelId);
      if (!sessionId) {
        sessionId = await createFreshSession();
      } else {
        this.daemon.subscribeSession(sessionId);
      }

      const effectivePrompt = prompt ? `${DISCORD_PREAMBLE}${prompt}` : DISCORD_PREAMBLE.trim();

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const turn = createStreamingTurnState(channelId, sessionId, statusMsgId);
        this.activeTurns.set(channelId, turn);
        this.discordOriginatedPrompts.set(
          sessionId,
          (this.discordOriginatedPrompts.get(sessionId) ?? 0) + 1,
        );

        const body: Record<string, unknown> = { text: effectivePrompt };
        if (attachments.length > 0) {
          body.attachments = attachments;
        }
        const res = await this.daemon.fetch(`/sessions/${encodeURIComponent(sessionId)}/prompt`, {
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

        if (attempt === 0 && isSessionNotFound(res.status, res.bodyText)) {
          this.log("INFO", `Session ${sessionId} not found for ${channelId}; creating fresh session`);
          sessionId = await createFreshSession();
          continue;
        }

        throw new Error(`Lagrange prompt failed (${res.status}): ${res.bodyText}`);
      }
    } catch (err) {
      const msg = `❌ **Error communicating with Lagrange:** \`${err instanceof Error ? err.message : String(err)}\``;
      if (statusMsgId) {
        const edited = await this.rest.editMessage(channelId, statusMsgId, msg);
        if (!edited) {
          await this.rest.sendMessage(channelId, msg);
        }
      } else {
        await this.rest.sendMessage(channelId, msg);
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
    this.daemon.handleWsRaw(raw);
  }

  private getOrCreateActiveTurn(channelId: string, sessionId: string): StreamingTurnState {
    const existing = this.activeTurns.get(channelId);
    if (existing && !existing.finished && existing.sessionId === sessionId) {
      return existing;
    }
    const turn = createStreamingTurnState(channelId, sessionId);
    this.activeTurns.set(channelId, turn);
    return turn;
  }

  private handleSessionEvent(event: LagrangeSessionEvent): void {
    const boundChannelIds = this.bindingStore.getActiveChannelIdsForSession(event.sessionId);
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
        this.tasks.track(this.sendChunkedMessage(cid, formatted));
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
      const rawLabel = (event.title || event.kind || "tool").split(/\s+/).filter(Boolean).join(" ");
      const label = rawLabel.length > 100 ? `${rawLabel.slice(0, 97)}...` : rawLabel || "tool";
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
        const rawLabel = event.title.split(/\s+/).filter(Boolean).join(" ");
        const label = rawLabel.length > 100 ? `${rawLabel.slice(0, 97)}...` : rawLabel || "tool";
        for (const cid of boundChannelIds) {
          const turn = this.getOrCreateActiveTurn(cid, event.sessionId);
          turn.toolStatus = label;
          this.scheduleFlush(turn);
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

  private scheduleFlush(turn: StreamingTurnState): void {
    scheduleTurnFlush(turn, this.throttleMs, 20, () => {
      enqueueStreamingPreviewFlush(
        turn,
        this.tasks,
        () => this.renderStreamingPreview(turn),
        (text) => this.rest.sendMessage(turn.channelId, text),
        (msgId, text) => this.rest.editMessage(turn.channelId, msgId, text),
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
    if (this.activeTurns.get(turn.channelId) === turn) {
      this.activeTurns.delete(turn.channelId);
    }

    turn.flushChain = this.tasks.track(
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

        const chunks = splitDiscordMessage(finalText, this.maxChunkLength);
        await deliverFinalTurnChunks(
          turn,
          chunks,
          (text) => this.rest.sendMessage(turn.channelId, text),
          (msgId, text) => this.rest.editMessage(turn.channelId, msgId, text),
          true,
        );
      }),
    );
  }

  /** Resolves once all currently queued async tasks & Discord flushes have settled (useful in tests). */
  async waitForIdle(): Promise<void> {
    await this.tasks.waitForIdle();
  }
}

export function startDiscordBridge(options: DiscordBridgeOptions): DiscordBridge {
  const bridge = new DiscordBridge(options);
  bridge.start();
  return bridge;
}
