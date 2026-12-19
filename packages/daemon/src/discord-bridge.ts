import path from "node:path";
import type { ChatBinding, PromptAttachment } from "@lagrange/shared";
import {
  AsyncTaskTracker,
  type BridgeLogFn,
  ChatBindingStore,
  chunkMarkdownText,
  createDefaultBridgeLog,
  DaemonBridgeClient,
  DEFAULT_RECONNECT_BASE_MS,
  formatAgentQuestions,
  handleBridgeCommand,
  isSessionNotFound,
  makeThreadName,
  matchWorkspaceByChannelName,
  type PersistedChatBinding,
  SessionEventRelay,
  slugifyWorkspaceName,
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
export { formatAgentQuestions, makeThreadName, slugifyWorkspaceName };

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

export function hasDiscordBotMention(text: string, botUserId?: string | null): boolean {
  if (!botUserId) {
    return false;
  }
  const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`<@!?${escaped}>`).test(text);
}

export function stripDiscordBotMention(text: string, botUserId?: string | null): string {
  const trimmed = text.trim();
  if (!botUserId) {
    return trimmed;
  }
  const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return trimmed.replace(new RegExp(`<@!?${escaped}>\\s*`, "g"), "").trim();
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
  private readonly relay: SessionEventRelay;

  private channelProjects = new Map<string, WorkspaceProject>();
  private channelCache = new Map<string, CachedChannel>();
  private guildNames = new Map<string, string>();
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
      onSessionEvent: (event) => this.relay.handleEvent(event),
    });
    this.rest = new DiscordRestClient({
      botToken: options.config.botToken,
      fetchImpl: this.fetchImpl,
      sleepImpl,
      log: this.log,
    });
    this.relay = new SessionEventRelay({
      bindingStore: this.bindingStore,
      tasks: this.tasks,
      throttleMs: this.throttleMs,
      maxChunkLength: this.maxChunkLength,
      stripPromptPreamble: DISCORD_PREAMBLE,
      formatMarkdown: cleanDiscordMarkdown,
      chunkText: (text, limit) =>
        chunkMarkdownText(text, limit, { minLen: 50, reserve: 8, trimStart: false }),
      sendMessage: (channelId, text) => this.rest.sendMessage(channelId, text),
      editMessage: (channelId, msgId, text) => this.rest.editMessage(channelId, msgId, text),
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
    this.relay.cancelAll();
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
    this.channelProjects.delete(channelId);
    this.bindingStore.save();
    this.relay.cancelChannel(channelId);
    if (!this.bindingStore.hasSession(previous.sessionId)) {
      this.daemon.unsubscribeSession(previous.sessionId);
    }
    this.bindingStore.emitChanged();
    return previous.sessionId;
  }

  // ------------------------------------------------------------------
  // Discord channel metadata helpers
  // ------------------------------------------------------------------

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

  private async resolveChannelProject(channelId: string): Promise<WorkspaceProject | null> {
    const cachedProj = this.channelProjects.get(channelId);
    if (cachedProj) {
      return cachedProj;
    }
    const boundSessionId = this.bindingStore.getChannelSessionId(channelId);
    if (boundSessionId) {
      const boundProj = await this.daemon.getSessionWorkspace(boundSessionId).catch(() => null);
      if (boundProj) {
        this.channelProjects.set(channelId, boundProj);
        return boundProj;
      }
    }
    const ch = await this.fetchAndCacheChannel(channelId);
    if (!ch) {
      return null;
    }
    if (isTextChannelType(ch.type) && ch.name) {
      const matched = matchWorkspaceByChannelName(await this.daemon.listProjects(), ch.name);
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
    options?: { createWorktree?: boolean; promptText?: string },
  ): Promise<string> {
    return this.daemon.createSession({
      workspaceId,
      title,
      model: resolveModelId(model),
      createWorktree: options?.createWorktree,
      promptText: options?.promptText,
    });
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

    const ch = this.channelCache.get(channelId);
    const isDm = !message.guild_id || ch?.type === CHANNEL_TYPE_DM;
    const rawContent = message.content ?? "";

    // Require @bot mention in channels and threads; DMs do not require a mention.
    if (!isDm && !hasDiscordBotMention(rawContent, this.botUserId)) {
      return;
    }

    const content = stripDiscordBotMention(rawContent, this.botUserId);
    const attachments = await this.extractImageAttachments(message.attachments);
    if (!content && attachments.length === 0) {
      return;
    }

    const isThread = ch ? isThreadChannelType(ch.type) : false;
    const handled = await handleBridgeCommand(content, {
      platformLabel: "Discord",
      targetId: channelId,
      isThread,
      daemon: this.daemon,
      bindingStore: this.bindingStore,
      relay: this.relay,
      onBind: (tid, matched) => {
        this.bindChannelToSession(tid, matched.id, authorName);
        if (matched.workspaceId) {
          this.channelProjects.set(tid, {
            id: matched.workspaceId,
            name: matched.workspaceName,
            folder: matched.workspaceFolder,
          });
        }
      },
      onUnbind: (tid) => this.unbindChannel(tid),
      onNew: (prompt) => this.startNewSession(message, authorName, prompt, attachments),
      getStatusInfo: async (tid) => {
        const channel = this.channelCache.get(tid);
        const activeModel = this.getModelForChannel(channel);
        const surface = channel && isThreadChannelType(channel.type) ? "Thread" : "Channel / DM";
        const workspace = await this.resolveChannelProject(tid).catch(() => null);
        const chatModel =
          resolveModelId(this.config.chatModel || DEFAULT_DISCORD_CHAT_MODEL) ??
          (this.config.chatModel || DEFAULT_DISCORD_CHAT_MODEL);
        const threadModel =
          resolveModelId(this.config.threadModel || DEFAULT_DISCORD_THREAD_MODEL) ??
          (this.config.threadModel || DEFAULT_DISCORD_THREAD_MODEL);
        return {
          surface,
          activeModel,
          workspace,
          extraLines: [`**Chat Model:** \`${chatModel}\``, `**Thread Model:** \`${threadModel}\``],
        };
      },
    });
    if (handled) {
      return;
    }

    // Regular prompt: do not forward if syncing is paused for this channel
    if (this.bindingStore.get(channelId)?.paused) {
      return;
    }

    await this.runPromptInChannel(channelId, authorName, content, null, attachments);
  }

  private async startNewSession(
    message: DiscordMessagePayload,
    authorName: string,
    prompt: string,
    attachments: PromptAttachment[],
  ): Promise<void> {
    const channelId = message.channel_id;
    const ch = await this.fetchAndCacheChannel(channelId);
    const activeProject = await this.resolveChannelProject(channelId).catch(() => null);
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
        await this.runPromptInChannel(thread.id, authorName, prompt, activeProject, attachments, {
          createWorktree: true,
        });
      } else {
        const chosenModel = this.getModelForChannel(thread);
        const sessionId = await this.createLagrangeSession(
          describeChannelForSessionTitle(thread, authorName),
          chosenModel,
          activeProject?.id ?? null,
          { createWorktree: true },
        );
        this.bindChannelToSession(thread.id, sessionId, authorName);
        await this.rest.sendMessage(
          thread.id,
          `🆕 **New thread started${projBanner}!** Mention me here to chat in this session.`,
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
      await this.runPromptInChannel(channelId, authorName, prompt, activeProject, attachments, {
        createWorktree: true,
      });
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
    options?: { createWorktree?: boolean },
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
        { createWorktree: options?.createWorktree, promptText: prompt },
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
        const turn = this.relay.registerTurn(channelId, sessionId, statusMsgId);
        this.relay.markOriginatedPrompt(sessionId);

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
        this.relay.unmarkOriginatedPrompt(sessionId);
        this.relay.removeTurn(channelId, turn);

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

  // ------------------------------------------------------------------
  // Live two-way Lagrange WS event streaming
  // ------------------------------------------------------------------

  handleDaemonWsRaw(raw: string): void {
    this.daemon.handleWsRaw(raw);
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
