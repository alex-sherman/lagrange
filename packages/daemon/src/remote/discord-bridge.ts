import path from "node:path";
import type { PromptAttachment } from "@lagrange/shared";
import {
  BaseChatBridge,
  type BridgeLogFn,
  chunkMarkdownText,
  handleBridgeCommand,
  makeThreadName,
  matchWorkspaceByChannelName,
  SessionEventRelay,
  type WebSocketLike,
  type WorkspaceProject,
} from "./chat-bridge-core";
import {
  type ChatBindingController,
  DEFAULT_DISCORD_CHAT_MODEL,
  DEFAULT_DISCORD_THREAD_MODEL,
  type DiscordBridgeConfig,
} from "./config";
import { DiscordGatewayClient, DiscordRestClient } from "./discord-gateway";

export type { ChatBindingController, DiscordBridgeConfig, WebSocketLike };

export interface DiscordBridgeOptions {
  daemonUrl: string;
  daemonToken: string;
  dataDir: string;
  config: DiscordBridgeConfig;
  log?: BridgeLogFn;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocketLike;
  sleepImpl?: (ms: number) => Promise<void>;
  throttleMs?: number;
  reconnectBaseMs?: number;
  maxChunkLength?: number;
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
  return chunkMarkdownText(cleanDiscordMarkdown(text), limit);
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

export class DiscordBridge extends BaseChatBridge implements ChatBindingController {
  override readonly platform = "discord" as const;

  private readonly config: DiscordBridgeConfig;
  private readonly rest: DiscordRestClient;
  private readonly gateway: DiscordGatewayClient;

  private channelProjects = new Map<string, WorkspaceProject>();
  private channelCache = new Map<string, CachedChannel>();
  private guildNames = new Map<string, string>();
  private botUserId: string | null = null;

  constructor(options: DiscordBridgeOptions) {
    super({
      platform: "discord",
      daemonUrl: options.daemonUrl,
      daemonToken: options.daemonToken,
      mapPath: path.join(options.dataDir, "discord-map.json"),
      allowedUserIds: options.config.allowedUserIds,
      log: options.log,
      fetchImpl: options.fetchImpl,
      webSocketFactory: options.webSocketFactory,
      reconnectBaseMs: options.reconnectBaseMs,
      defaultChannelName: (channelId) => `#${channelId}`,
      persistGuildName: true,
    });
    this.config = options.config;
    const sleepImpl = options.sleepImpl ?? defaultSleep;
    this.rest = new DiscordRestClient({
      botToken: options.config.botToken,
      fetchImpl: this.fetchImpl,
      sleepImpl,
      log: this.log,
    });
    this.relay = new SessionEventRelay({
      bindingStore: this.bindingStore,
      tasks: this.tasks,
      throttleMs: options.throttleMs ?? DEFAULT_THROTTLE_MS,
      maxChunkLength: options.maxChunkLength ?? DEFAULT_MAX_CHUNK_LENGTH,
      stripPromptPreamble: DISCORD_PREAMBLE,
      formatMarkdown: cleanDiscordMarkdown,
      chunkText: chunkMarkdownText,
      sendMessage: (channelId, text) => this.rest.sendMessage(channelId, text),
      editMessage: (channelId, msgId, text) => this.rest.editMessage(channelId, msgId, text),
    });
    this.gateway = new DiscordGatewayClient({
      botToken: options.config.botToken,
      rest: this.rest,
      webSocketFactory: this.webSocketFactory,
      reconnectBaseMs: this.reconnectBaseMs,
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

  private bindChannelToSession(
    channelId: string,
    sessionId: string,
    authorName?: string,
  ): string | undefined {
    const previous = this.bindingStore.get(channelId);
    const cached = this.channelCache.get(channelId);
    const channelName = formatChannelDisplayName(cached, authorName);
    const guildName = cached?.guildId ? this.guildNames.get(cached.guildId) : previous?.guildName;

    return this.bindTarget(channelId, {
      sessionId,
      channelName:
        cached || !previous?.channelName || previous.channelName === `#${channelId}`
          ? channelName
          : previous.channelName,
      guildName,
      paused: false,
    });
  }

  private unbindChannel(channelId: string): string | undefined {
    this.channelProjects.delete(channelId);
    return this.unbindTargetBase(channelId);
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

  private resolveConfiguredModel(raw: string | undefined, fallback: string): string {
    const effective = raw || fallback;
    return resolveModelId(effective) ?? effective;
  }

  private getModelForChannel(channel: CachedChannel | undefined): string {
    const isThread = channel ? isThreadChannelType(channel.type) : false;
    return isThread
      ? this.resolveConfiguredModel(this.config.threadModel, DEFAULT_DISCORD_THREAD_MODEL)
      : this.resolveConfiguredModel(this.config.chatModel, DEFAULT_DISCORD_CHAT_MODEL);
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
        const chatModel = this.resolveConfiguredModel(
          this.config.chatModel,
          DEFAULT_DISCORD_CHAT_MODEL,
        );
        const threadModel = this.resolveConfiguredModel(
          this.config.threadModel,
          DEFAULT_DISCORD_THREAD_MODEL,
        );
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
        const sessionId = await this.daemon.createSession({
          workspaceId: activeProject?.id ?? null,
          title: describeChannelForSessionTitle(thread, authorName),
          model: resolveModelId(chosenModel),
          createWorktree: true,
        });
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
      const newId = await this.daemon.createSession({
        workspaceId,
        title: describeChannelForSessionTitle(ch, authorName),
        model: resolveModelId(chosenModel),
        createWorktree: options?.createWorktree,
        promptText: prompt,
      });
      this.bindChannelToSession(channelId, newId, authorName);
      return newId;
    };

    try {
      const sessionId =
        this.bindingStore.getChannelSessionId(channelId) ?? (await createFreshSession());
      const effectivePrompt = prompt ? `${DISCORD_PREAMBLE}${prompt}` : DISCORD_PREAMBLE.trim();
      const body: Record<string, unknown> = { text: effectivePrompt };
      if (attachments.length > 0) {
        body.attachments = attachments;
      }

      await this.postPromptWithRetry({
        channelId,
        sessionId,
        body,
        statusMsgId,
        recreateSession: createFreshSession,
        errorPrefix: "Lagrange prompt failed",
      });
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
}

export function startDiscordBridge(options: DiscordBridgeOptions): DiscordBridge {
  const bridge = new DiscordBridge(options);
  bridge.start();
  return bridge;
}
