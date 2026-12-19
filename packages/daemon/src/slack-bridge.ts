import path from "node:path";
import type { ChatBinding } from "@lagrange/shared";
import {
  AsyncTaskTracker,
  type BridgeLogFn,
  ChatBindingStore,
  chunkMarkdownText,
  computeReconnectDelay,
  createDefaultBridgeLog,
  DaemonBridgeClient,
  DEFAULT_RECONNECT_BASE_MS,
  handleBridgeCommand,
  isSessionNotFound,
  makeThreadName,
  matchWorkspaceByChannelName,
  SessionEventRelay,
  WS_OPEN,
  type WebSocketLike,
  type WorkspaceProject,
} from "./chat-bridge-core";
import { DEFAULT_SLACK_MODEL, type SlackBridgeConfig } from "./config";
import type { ChatBindingController } from "./server";

export type { SlackBridgeConfig, WebSocketLike };

export type SlackBridgeLogFn = BridgeLogFn;

export interface SlackBridgeOptions {
  daemonUrl: string;
  daemonToken: string;
  dataDir: string;
  config: SlackBridgeConfig;
  log?: SlackBridgeLogFn;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocketLike;
  throttleMs?: number;
  reconnectBaseMs?: number;
  maxChunkLength?: number;
}

export interface SlackEventPayload {
  type?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  channel?: string;
  channel_type?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
}

interface SocketModeEnvelope {
  envelope_id?: string;
  type?: string;
  payload?: {
    event?: SlackEventPayload;
  };
}

const SLACK_API_BASE = "https://slack.com/api";
const DEFAULT_THROTTLE_MS = 1500;
const DEFAULT_MAX_CHUNK_LENGTH = 3500;
const MAX_DEDUP_KEYS = 500;

export function parseSlackTarget(targetId: string): { channel: string; threadTs?: string } {
  const sep = targetId.indexOf(":");
  if (sep === -1) {
    return { channel: targetId };
  }
  return {
    channel: targetId.slice(0, sep),
    threadTs: targetId.slice(sep + 1) || undefined,
  };
}

export function stripBotMention(text: string, botUserId?: string | null): string {
  const trimmed = text.trim();
  if (botUserId) {
    const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return trimmed.replace(new RegExp(`<@${escaped}>\\s*`, "gi"), "").trim();
  }
  return trimmed.replace(/^<@[A-Z0-9]+>\s*/i, "").trim();
}

export function markdownToMrkdwn(markdown: string): string {
  if (!markdown) {
    return "";
  }

  const codeBlocks: string[] = [];
  const inlineCodes: string[] = [];

  // 1. Protect fenced code blocks
  let out = markdown.replace(/```[\s\S]*?```/g, (match) => {
    const idx = codeBlocks.length;
    codeBlocks.push(match);
    return `\u0000CB${idx}\u0000`;
  });

  // 2. Protect inline code spans
  out = out.replace(/`[^`\n]+`/g, (match) => {
    const idx = inlineCodes.length;
    inlineCodes.push(match);
    return `\u0000IC${idx}\u0000`;
  });

  // 3. Convert Markdown links [text](url) and images ![alt](url) -> <url|text>
  out = out.replace(/!?\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "<$2|$1>");

  // 4. Convert ATX headings (# Heading) -> *Heading*
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, (_m, heading: string) => {
    const cleaned = heading.replace(/\*\*(.+?)\*\*/g, "$1").trim();
    return `*${cleaned}*`;
  });

  // 5. Convert bold (**text** and __text__) -> *text*
  out = out.replace(/\*\*(.+?)\*\*/g, "*$1*");
  out = out.replace(/__(.+?)__/g, "*$1*");

  // 6. Convert strikethrough (~~text~~) -> ~text~
  out = out.replace(/~~(.+?)~~/g, "~$1~");

  // 7. Restore inline code spans and fenced code blocks
  out = out.replace(/\u0000IC(\d+)\u0000/g, (_m, idx) => inlineCodes[Number(idx)] ?? "");
  out = out.replace(/\u0000CB(\d+)\u0000/g, (_m, idx) => codeBlocks[Number(idx)] ?? "");

  return out;
}

export function chunkSlackText(text: string, maxLen = DEFAULT_MAX_CHUNK_LENGTH): string[] {
  return chunkMarkdownText(text, maxLen, { minLen: 100, reserve: 6, trimStart: true });
}

export class SlackBridge implements ChatBindingController {
  readonly platform = "slack" as const;

  private readonly config: SlackBridgeConfig;
  private readonly log: SlackBridgeLogFn;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly throttleMs: number;
  private readonly reconnectBaseMs: number;
  private readonly maxChunkLength: number;
  private readonly allowedUsers: Set<string>;
  private readonly bindingStore: ChatBindingStore;
  private readonly daemon: DaemonBridgeClient;
  private readonly flushes = new AsyncTaskTracker();
  private readonly relay: SessionEventRelay;

  private channelTitleCache = new Map<string, string>();
  private seenEvents: string[] = [];
  private seenEventSet = new Set<string>();

  private botUserId: string | null = null;
  private configuredWorkspace: WorkspaceProject | null | undefined = undefined;
  private slackWs: WebSocketLike | null = null;
  private slackReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private slackReconnectAttempt = 0;
  private stopped = false;

  constructor(options: SlackBridgeOptions) {
    this.config = options.config;
    this.log = options.log ?? createDefaultBridgeLog("slack-bridge");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.webSocketFactory =
      options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.maxChunkLength = options.maxChunkLength ?? DEFAULT_MAX_CHUNK_LENGTH;
    this.allowedUsers = new Set(
      (options.config.allowedUserIds ?? []).map((id) => id.trim()).filter(Boolean),
    );
    this.bindingStore = new ChatBindingStore({
      platform: "slack",
      mapPath: path.join(options.dataDir, "slack-map.json"),
      log: this.log,
      defaultChannelName: (targetId) => {
        const { channel, threadTs } = parseSlackTarget(targetId);
        if (threadTs) {
          return `Thread (#${channel})`;
        }
        return channel.startsWith("D") ? `DM (${channel})` : `#${channel}`;
      },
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
    this.relay = new SessionEventRelay({
      bindingStore: this.bindingStore,
      tasks: this.flushes,
      throttleMs: this.throttleMs,
      maxChunkLength: this.maxChunkLength,
      formatMarkdown: markdownToMrkdwn,
      chunkText: chunkSlackText,
      sendMessage: (channelId, text) => this.postSlackMessage(channelId, text),
      editMessage: (channelId, ts, text) => this.updateSlackMessage(channelId, ts, text),
    });
    this.bindingStore.load();
  }

  start(): void {
    if (!this.config.appToken || !this.config.botToken) {
      this.log("WARN", "Slack bridge enabled but appToken or botToken is missing; not starting");
      return;
    }
    this.stopped = false;
    this.log("INFO", "Starting Slack Socket Mode bridge");
    const initialSessions = Array.from(this.bindingStore.values(), (b) => b.sessionId);
    void this.resolveBotUserId();
    this.daemon.start(initialSessions);
    void this.connectSlackSocket();
  }

  stop(): void {
    this.stopped = true;
    if (this.slackReconnectTimer) {
      clearTimeout(this.slackReconnectTimer);
      this.slackReconnectTimer = null;
    }
    this.relay.cancelAll();
    if (this.slackWs) {
      try {
        this.slackWs.close();
      } catch {
        // Ignore close errors
      }
      this.slackWs = null;
    }
    this.daemon.stop();
  }

  getChannelSessionId(channelId: string): string | undefined {
    return this.bindingStore.getChannelSessionId(channelId);
  }

  listBindings(): ChatBinding[] {
    return this.bindingStore.listBindings();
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

  private markEventSeen(channel: string, ts?: string): boolean {
    if (!ts) {
      return false;
    }
    const key = `${channel}:${ts}`;
    if (this.seenEventSet.has(key)) {
      return true;
    }
    this.seenEventSet.add(key);
    this.seenEvents.push(key);
    if (this.seenEvents.length > MAX_DEDUP_KEYS) {
      const oldest = this.seenEvents.shift();
      if (oldest) {
        this.seenEventSet.delete(oldest);
      }
    }
    return false;
  }

  private async slackApi<T = Record<string, unknown>>(
    method: string,
    body?: Record<string, unknown>,
    token = this.config.botToken,
  ): Promise<T & { ok: boolean; error?: string }> {
    const res = await this.fetchImpl(`${SLACK_API_BASE}/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: body ? JSON.stringify(body) : "{}",
    });
    return (await res.json()) as T & { ok: boolean; error?: string };
  }

  private async slackApiGet<T = Record<string, unknown>>(
    method: string,
    params: Record<string, string>,
    token = this.config.botToken,
  ): Promise<T & { ok: boolean; error?: string }> {
    const qs = new URLSearchParams(params).toString();
    const res = await this.fetchImpl(`${SLACK_API_BASE}/${method}?${qs}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    return (await res.json()) as T & { ok: boolean; error?: string };
  }

  private async resolveBotUserId(): Promise<void> {
    try {
      const res = await this.slackApi<{ user_id?: string }>("auth.test");
      if (res.ok && res.user_id) {
        this.botUserId = res.user_id;
        this.log("INFO", `Slack bot authenticated as user ${this.botUserId}`);
      } else {
        this.log("WARN", `Slack auth.test failed: ${res.error ?? "unknown error"}`);
      }
    } catch (err) {
      this.log("WARN", `Slack auth.test error: ${String(err)}`);
    }
  }

  private async connectSlackSocket(): Promise<void> {
    if (this.stopped) {
      return;
    }
    try {
      const res = await this.slackApi<{ url?: string }>(
        "apps.connections.open",
        undefined,
        this.config.appToken,
      );
      if (!res.ok || !res.url) {
        this.log("ERROR", `Slack apps.connections.open failed: ${res.error ?? "no url"}`);
        this.scheduleSlackReconnect();
        return;
      }
      if (this.stopped) {
        return;
      }

      const ws = this.webSocketFactory(res.url);
      this.slackWs = ws;

      ws.onopen = () => {
        this.slackReconnectAttempt = 0;
        this.log("INFO", "Slack Socket Mode connected");
      };

      ws.onmessage = (ev) => {
        this.handleSocketModeRaw(String(ev.data));
      };

      ws.onerror = () => {
        // onclose handles reconnect
      };

      ws.onclose = () => {
        if (this.slackWs === ws) {
          this.slackWs = null;
        }
        if (!this.stopped) {
          this.log("WARN", "Slack Socket Mode disconnected; scheduling reconnect");
          this.scheduleSlackReconnect();
        }
      };
    } catch (err) {
      this.log("ERROR", `Slack Socket Mode connect error: ${String(err)}`);
      this.scheduleSlackReconnect();
    }
  }

  private scheduleSlackReconnect(): void {
    if (this.stopped || this.slackReconnectTimer) {
      return;
    }
    const delay = computeReconnectDelay(this.slackReconnectAttempt, this.reconnectBaseMs);
    this.slackReconnectAttempt += 1;
    this.slackReconnectTimer = setTimeout(() => {
      this.slackReconnectTimer = null;
      void this.connectSlackSocket();
    }, delay);
  }

  handleSocketModeRaw(raw: string): void {
    let envelope: SocketModeEnvelope;
    try {
      envelope = JSON.parse(raw) as SocketModeEnvelope;
    } catch {
      return;
    }

    if (envelope.envelope_id && this.slackWs && this.slackWs.readyState === WS_OPEN) {
      try {
        this.slackWs.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
      } catch {
        // Ignore ack send errors
      }
    }

    if (envelope.type === "disconnect") {
      this.log("INFO", "Slack requested Socket Mode disconnect; reconnecting");
      try {
        this.slackWs?.close();
      } catch {
        // Ignore close errors
      }
      return;
    }

    if (envelope.type === "events_api" && envelope.payload?.event) {
      void this.handleSlackEvent(envelope.payload.event);
    }
  }

  private async resolveConfiguredWorkspace(): Promise<WorkspaceProject | null> {
    if (this.configuredWorkspace !== undefined) {
      return this.configuredWorkspace;
    }
    const wsPath = this.config.workspacePath?.trim();
    if (!wsPath) {
      this.configuredWorkspace = null;
      return null;
    }
    const res = await this.daemon.fetch("/workspaces", {
      method: "POST",
      body: JSON.stringify({ path: wsPath }),
    });
    if (!res.ok) {
      throw new Error(`Failed to resolve workspace (${res.status}): ${res.bodyText}`);
    }
    const ws = (res.json as { workspace?: { id?: string; name?: string; path?: string } })
      ?.workspace;
    if (!ws?.id) {
      this.configuredWorkspace = null;
      return null;
    }
    this.configuredWorkspace = {
      id: ws.id,
      name: ws.name || path.basename(wsPath) || wsPath,
      folder: ws.path || wsPath,
    };
    return this.configuredWorkspace;
  }

  private async resolveWorkspaceForChannel(channel: string): Promise<WorkspaceProject | null> {
    const boundSessionId = this.bindingStore.getChannelSessionId(channel);
    if (boundSessionId) {
      const boundProj = await this.daemon.getSessionWorkspace(boundSessionId).catch(() => null);
      if (boundProj) {
        return boundProj;
      }
    }
    if (!channel.startsWith("D")) {
      try {
        const channelTitle = await this.resolveChannelTitle(channel);
        const channelName = channelTitle.replace(/^#/, "");
        const matched = matchWorkspaceByChannelName(await this.daemon.listProjects(), channelName);
        if (matched) {
          return matched;
        }
      } catch {
        // Fall back to configured workspacePath if project listing fails
      }
    }
    return this.resolveConfiguredWorkspace();
  }

  private async resolveChannelTitle(channel: string, userId?: string): Promise<string> {
    const cacheKey = channel.startsWith("D") && userId ? `${channel}:${userId}` : channel;
    const cached = this.channelTitleCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    let title: string;
    if (channel.startsWith("D")) {
      let userName = "";
      if (userId) {
        try {
          const res = await this.slackApiGet<{
            user?: {
              name?: string;
              real_name?: string;
              profile?: { display_name?: string; real_name?: string };
            };
          }>("users.info", { user: userId });
          if (res.ok && res.user) {
            userName = (
              res.user.profile?.display_name ||
              res.user.profile?.real_name ||
              res.user.real_name ||
              res.user.name ||
              ""
            ).trim();
          }
        } catch {
          // Fall back to userId/channel if users:read scope is unavailable
        }
      }
      title = `DM (${userName || userId || channel})`;
    } else {
      let channelName = "";
      try {
        const res = await this.slackApiGet<{ channel?: { name?: string } }>("conversations.info", {
          channel,
        });
        if (res.ok && res.channel?.name) {
          channelName = res.channel.name.trim();
        }
      } catch {
        // Fall back to channel ID if channels:read scope is unavailable
      }
      title = `#${channelName || channel}`;
    }

    this.channelTitleCache.set(cacheKey, title);
    return title;
  }

  private bindTargetToSession(targetId: string, sessionId: string, channelName: string): void {
    const prev = this.bindingStore.get(targetId);
    this.bindingStore.set(targetId, {
      sessionId,
      channelName,
      paused: false,
    });
    this.bindingStore.save();
    this.daemon.subscribeSession(sessionId);
    if (prev && prev.sessionId !== sessionId && !this.bindingStore.hasSession(prev.sessionId)) {
      this.daemon.unsubscribeSession(prev.sessionId);
    }
    this.bindingStore.emitChanged();
  }

  private unbindTarget(targetId: string): string | undefined {
    const prev = this.bindingStore.get(targetId);
    if (!prev) {
      return undefined;
    }
    this.bindingStore.delete(targetId);
    this.bindingStore.save();
    this.relay.cancelChannel(targetId);
    if (!this.bindingStore.hasSession(prev.sessionId)) {
      this.daemon.unsubscribeSession(prev.sessionId);
    }
    this.bindingStore.emitChanged();
    return prev.sessionId;
  }

  private async createLagrangeSession(
    targetId: string,
    userId?: string,
    options?: { explicitTitle?: string; createWorktree?: boolean; promptText?: string },
  ): Promise<string> {
    const { channel, threadTs } = parseSlackTarget(targetId);
    const workspace = await this.resolveWorkspaceForChannel(channel);
    const channelTitle = await this.resolveChannelTitle(channel, userId);
    const title = options?.explicitTitle ?? (threadTs ? `${channelTitle} (thread)` : channelTitle);
    const bindingName = threadTs
      ? `Thread: ${options?.explicitTitle ?? channelTitle}`
      : channelTitle;
    const model = this.config.model?.trim() || DEFAULT_SLACK_MODEL;
    const sessionId = await this.daemon.createSession({
      workspaceId: workspace?.id ?? null,
      title,
      model,
      createWorktree: options?.createWorktree,
      promptText: options?.promptText,
    });
    this.bindTargetToSession(targetId, sessionId, bindingName);
    return sessionId;
  }

  private async getOrCreateSession(targetId: string, userId?: string): Promise<string> {
    const existing = this.bindingStore.getChannelSessionId(targetId);
    if (existing) {
      this.daemon.subscribeSession(existing);
      return existing;
    }
    return this.createLagrangeSession(targetId, userId);
  }

  private async addEyesReaction(channel: string, ts?: string): Promise<void> {
    if (!ts) {
      return;
    }
    try {
      await this.slackApi("reactions.add", {
        channel,
        timestamp: ts,
        name: "eyes",
      });
    } catch {
      // Best-effort; ignore missing scope or reaction errors
    }
  }

  private async postSlackMessage(targetId: string, text: string): Promise<string | null> {
    const { channel, threadTs } = parseSlackTarget(targetId);
    const res = await this.slackApi<{ ts?: string }>("chat.postMessage", {
      channel,
      text,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    });
    if (!res.ok) {
      this.log("WARN", `Slack chat.postMessage failed (${targetId}): ${res.error ?? "unknown"}`);
      return null;
    }
    return res.ts ?? null;
  }

  private async updateSlackMessage(targetId: string, ts: string, text: string): Promise<boolean> {
    const { channel } = parseSlackTarget(targetId);
    const res = await this.slackApi("chat.update", {
      channel,
      ts,
      text,
    });
    if (!res.ok) {
      this.log(
        "WARN",
        `Slack chat.update failed (${targetId}/${ts}): ${res.error ?? "unknown"}`,
      );
      return false;
    }
    return true;
  }

  async handleSlackEvent(event: SlackEventPayload): Promise<void> {
    if (!event || !event.channel || !event.user) {
      return;
    }
    if (event.bot_id || event.subtype) {
      return;
    }
    if (this.botUserId && event.user === this.botUserId) {
      return;
    }
    if (!this.allowedUsers.has(event.user)) {
      return;
    }

    const channel = event.channel;
    const isDm = channel.startsWith("D") || event.channel_type === "im";

    if (isDm) {
      // In DMs, respond to message events and skip app_mention to prevent double-firing.
      if (event.type !== "message") {
        return;
      }
    } else {
      // In channels and threads, only respond when explicitly tagged via app_mention.
      if (event.type !== "app_mention") {
        return;
      }
    }

    if (this.markEventSeen(channel, event.ts)) {
      return;
    }

    const rawText = event.text ?? "";
    const cleaned = isDm
      ? this.botUserId
        ? stripBotMention(rawText, this.botUserId)
        : rawText.trim()
      : stripBotMention(rawText, this.botUserId);

    if (!cleaned) {
      return;
    }

    const threadTs =
      !isDm && event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : undefined;
    const targetId = threadTs ? `${channel}:${threadTs}` : channel;
    const isThread = Boolean(threadTs);

    void this.addEyesReaction(channel, event.ts);

    try {
      const handled = await handleBridgeCommand(cleaned, {
        platformLabel: "Slack",
        targetId,
        isThread,
        daemon: this.daemon,
        bindingStore: this.bindingStore,
        relay: this.relay,
        onBind: (tid, matched) => {
          const existingName = this.bindingStore.get(tid)?.channelName;
          const fallbackName = isThread
            ? `Thread: ${matched.title}`
            : this.channelTitleCache.get(channel) || (isDm ? `DM (${event.user})` : `#${channel}`);
          this.bindTargetToSession(tid, matched.id, existingName || fallbackName);
        },
        onUnbind: (tid) => this.unbindTarget(tid),
        onNew: (prompt) => this.handleNewCommand(channel, isDm, event.ts, prompt, event.user),
        getStatusInfo: async (tid) => {
          const { channel: ch, threadTs: tts } = parseSlackTarget(tid);
          const workspace = await this.resolveWorkspaceForChannel(ch).catch(() => null);
          const model = this.config.model?.trim() || DEFAULT_SLACK_MODEL;
          return {
            surface: tts ? "Thread" : ch.startsWith("D") ? "DM" : "Channel",
            activeModel: model,
            workspace,
          };
        },
      });
      if (handled) {
        return;
      }
      if (this.bindingStore.get(targetId)?.paused) {
        return;
      }
      await this.dispatchPrompt(targetId, cleaned, event.user);
    } catch (err) {
      this.log("ERROR", `Failed handling Slack event in ${targetId}: ${String(err)}`);
      await this.postSlackMessage(
        targetId,
        `Error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async handleNewCommand(
    channel: string,
    isDm: boolean,
    eventTs: string | undefined,
    prompt: string,
    userId?: string,
  ): Promise<void> {
    if (!isDm && eventTs) {
      const workspace = await this.resolveWorkspaceForChannel(channel).catch(() => null);
      const threadName = makeThreadName(prompt, workspace?.name);
      const threadTargetId = `${channel}:${eventTs}`;
      const sessionId = await this.createLagrangeSession(threadTargetId, userId, {
        explicitTitle: threadName,
        createWorktree: true,
        promptText: prompt,
      });
      if (!prompt) {
        const projBanner = workspace ? ` in workspace \`${workspace.name}\`` : "";
        await this.relay.sendChunked(
          threadTargetId,
          `🆕 **New thread started${projBanner}!** Mention me here to chat in this session.`,
        );
        return;
      }
      await this.sendPromptToSession(threadTargetId, sessionId, prompt, false, userId);
      return;
    }

    // DM (or fallback when event.ts is missing): start a fresh session on this channel
    const sessionId = await this.createLagrangeSession(channel, userId, {
      createWorktree: true,
      promptText: prompt,
    });
    if (!prompt) {
      await this.postSlackMessage(channel, "🆕 Started a fresh Lagrange session.");
      return;
    }
    await this.sendPromptToSession(channel, sessionId, prompt, false, userId);
  }

  private async dispatchPrompt(targetId: string, text: string, userId?: string): Promise<void> {
    const sessionId = await this.getOrCreateSession(targetId, userId);
    await this.sendPromptToSession(targetId, sessionId, text, true, userId);
  }

  private async sendPromptToSession(
    targetId: string,
    sessionId: string,
    text: string,
    allowRecreateOnNotFound: boolean,
    userId?: string,
  ): Promise<void> {
    this.daemon.subscribeSession(sessionId);
    const turn = this.relay.registerTurn(targetId, sessionId);
    this.relay.markOriginatedPrompt(sessionId);

    const res = await this.daemon.fetch(`/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text }),
    });

    if (res.ok) {
      return;
    }

    this.relay.unmarkOriginatedPrompt(sessionId);
    this.relay.removeTurn(targetId, turn);

    if (allowRecreateOnNotFound && isSessionNotFound(res.status, res.bodyText)) {
      this.log("INFO", `Session ${sessionId} not found for ${targetId}; creating a new session`);
      const freshSessionId = await this.createLagrangeSession(targetId, userId);
      await this.sendPromptToSession(targetId, freshSessionId, text, false, userId);
      return;
    }

    throw new Error(`Prompt failed (${res.status}): ${res.bodyText}`);
  }

  handleDaemonWsRaw(raw: string): void {
    this.daemon.handleWsRaw(raw);
  }

  /** Resolves once all currently queued Slack message flushes have settled (useful in tests). */
  async waitForIdle(): Promise<void> {
    await this.flushes.waitForIdle();
  }
}

export function startSlackBridge(options: SlackBridgeOptions): SlackBridge {
  const bridge = new SlackBridge(options);
  bridge.start();
  return bridge;
}
