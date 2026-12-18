import path from "node:path";
import type { ChatBinding } from "@lagrange/shared";
import {
  AsyncTaskTracker,
  type BridgeLogFn,
  cancelStreamingTurn,
  ChatBindingStore,
  chunkMarkdownText,
  computeReconnectDelay,
  createDefaultBridgeLog,
  createStreamingTurnState,
  DaemonBridgeClient,
  DEFAULT_RECONNECT_BASE_MS,
  deliverFinalTurnChunks,
  enqueueStreamingPreviewFlush,
  isSessionNotFound,
  type LagrangeSessionEvent,
  parseBangCommand,
  scheduleTurnFlush,
  type StreamingTurnState,
  WS_OPEN,
  type WebSocketLike,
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
}

interface SocketModeEnvelope {
  envelope_id?: string;
  type?: string;
  payload?: {
    event?: SlackEventPayload;
  };
}

export type ParsedSlackCommand =
  | { kind: "new"; prompt: string }
  | { kind: "stop" }
  | { kind: "prompt"; text: string };

const SLACK_API_BASE = "https://slack.com/api";
const DEFAULT_THROTTLE_MS = 1500;
const DEFAULT_MAX_CHUNK_LENGTH = 3500;
const MAX_DEDUP_KEYS = 500;

export function stripBotMention(text: string, botUserId?: string | null): string {
  const trimmed = text.trim();
  if (botUserId) {
    const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return trimmed.replace(new RegExp(`^<@${escaped}>\\s*`, "i"), "").trim();
  }
  return trimmed.replace(/^<@[A-Z0-9]+>\s*/i, "").trim();
}

export function parseSlackCommand(text: string): ParsedSlackCommand {
  const trimmed = text.trim();
  const parsed = parseBangCommand(trimmed);
  if (parsed?.command === "stop" && !parsed.args) {
    return { kind: "stop" };
  }
  if (parsed?.command === "new") {
    return { kind: "new", prompt: parsed.args };
  }
  return { kind: "prompt", text: trimmed };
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

  private channelTitleCache = new Map<string, string>();
  private seenEvents: string[] = [];
  private seenEventSet = new Set<string>();
  private activeTurns = new Map<string, StreamingTurnState[]>();

  private botUserId: string | null = null;
  private workspaceId: string | null | undefined = undefined;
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
      defaultChannelName: (channelId) =>
        channelId.startsWith("D") ? `DM (${channelId})` : `#${channelId}`,
    });
    this.daemon = new DaemonBridgeClient({
      daemonUrl: options.daemonUrl,
      daemonToken: options.daemonToken,
      fetchImpl: this.fetchImpl,
      webSocketFactory: this.webSocketFactory,
      reconnectBaseMs: this.reconnectBaseMs,
      log: this.log,
      onSessionEvent: (event) => this.handleSessionEvent(event),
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
    for (const queue of this.activeTurns.values()) {
      for (const turn of queue) {
        cancelStreamingTurn(turn);
      }
    }
    this.activeTurns.clear();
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
      this.cancelActiveTurnsForChannel(sessionId, channelId);
    });
  }

  unbindSession(sessionId: string): boolean {
    const removed = this.bindingStore.unbindSession(sessionId, (channelId) => {
      this.cancelActiveTurnsForChannel(sessionId, channelId);
    });
    if (removed) {
      this.daemon.unsubscribeSession(sessionId);
    }
    return removed;
  }

  onBindingsChanged(listener: (bindings: ChatBinding[]) => void): () => void {
    return this.bindingStore.onBindingsChanged(listener);
  }

  private cancelActiveTurnsForChannel(sessionId: string, channelId: string): void {
    const queue = this.activeTurns.get(sessionId);
    if (!queue) {
      return;
    }
    const remaining: StreamingTurnState[] = [];
    for (const turn of queue) {
      if (turn.channelId === channelId) {
        cancelStreamingTurn(turn);
      } else {
        remaining.push(turn);
      }
    }
    if (remaining.length === 0) {
      this.activeTurns.delete(sessionId);
    } else {
      this.activeTurns.set(sessionId, remaining);
    }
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

  private async resolveWorkspaceId(): Promise<string | null> {
    if (this.workspaceId !== undefined) {
      return this.workspaceId;
    }
    const wsPath = this.config.workspacePath?.trim();
    if (!wsPath) {
      this.workspaceId = null;
      return null;
    }
    const res = await this.daemon.fetch("/workspaces", {
      method: "POST",
      body: JSON.stringify({ path: wsPath }),
    });
    if (!res.ok) {
      throw new Error(`Failed to resolve workspace (${res.status}): ${res.bodyText}`);
    }
    const id = (res.json as { workspace?: { id?: string } })?.workspace?.id ?? null;
    this.workspaceId = id;
    return id;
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

  private async createLagrangeSession(channel: string, userId?: string): Promise<string> {
    const workspaceId = await this.resolveWorkspaceId();
    const title = await this.resolveChannelTitle(channel, userId);
    const model = this.config.model?.trim() || DEFAULT_SLACK_MODEL;
    const res = await this.daemon.fetch("/sessions", {
      method: "POST",
      body: JSON.stringify({
        workspaceId,
        title,
        lockTitle: true,
        initialConfig: { model },
      }),
    });
    if (!res.ok) {
      throw new Error(`Failed to create session (${res.status}): ${res.bodyText}`);
    }
    const sessionId = (res.json as { session?: { id?: string } })?.session?.id;
    if (!sessionId) {
      throw new Error("Create session response missing session.id");
    }
    const prev = this.bindingStore.get(channel);
    this.bindingStore.set(channel, {
      sessionId,
      channelName: title,
      paused: false,
    });
    this.bindingStore.save();
    this.daemon.subscribeSession(sessionId);
    if (prev && prev.sessionId !== sessionId && !this.bindingStore.hasSession(prev.sessionId)) {
      this.daemon.unsubscribeSession(prev.sessionId);
    }
    this.bindingStore.emitChanged();
    return sessionId;
  }

  private async getOrCreateSession(channel: string, userId?: string): Promise<string> {
    const existing = this.bindingStore.getChannelSessionId(channel);
    if (existing) {
      this.daemon.subscribeSession(existing);
      return existing;
    }
    return this.createLagrangeSession(channel, userId);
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

  private async postSlackMessage(channel: string, text: string): Promise<string | null> {
    const res = await this.slackApi<{ ts?: string }>("chat.postMessage", {
      channel,
      text,
    });
    if (!res.ok) {
      this.log("WARN", `Slack chat.postMessage failed (${channel}): ${res.error ?? "unknown"}`);
      return null;
    }
    return res.ts ?? null;
  }

  private async updateSlackMessage(channel: string, ts: string, text: string): Promise<boolean> {
    const res = await this.slackApi("chat.update", {
      channel,
      ts,
      text,
    });
    if (!res.ok) {
      this.log("WARN", `Slack chat.update failed (${channel}/${ts}): ${res.error ?? "unknown"}`);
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
      // In channels, only respond when explicitly tagged via app_mention.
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

    void this.addEyesReaction(channel, event.ts);

    const cmd = parseSlackCommand(cleaned);
    try {
      if (cmd.kind === "stop") {
        await this.handleStopCommand(channel);
        return;
      }
      if (cmd.kind === "new") {
        await this.handleNewCommand(channel, cmd.prompt, event.user);
        return;
      }
      if (this.bindingStore.get(channel)?.paused) {
        return;
      }
      await this.dispatchPrompt(channel, cmd.text, event.user);
    } catch (err) {
      this.log("ERROR", `Failed handling Slack event in ${channel}: ${String(err)}`);
      await this.postSlackMessage(
        channel,
        `Error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async handleStopCommand(channel: string): Promise<void> {
    const sessionId = this.bindingStore.getChannelSessionId(channel);
    if (!sessionId) {
      await this.postSlackMessage(channel, "No active Lagrange session for this channel.");
      return;
    }
    const res = await this.daemon.fetch(`/sessions/${encodeURIComponent(sessionId)}/cancel`, {
      method: "POST",
    });
    if (!res.ok) {
      await this.postSlackMessage(channel, `Failed to cancel turn (${res.status}).`);
      return;
    }
    await this.postSlackMessage(channel, "Cancelled the active turn.");
  }

  private async handleNewCommand(channel: string, prompt: string, userId?: string): Promise<void> {
    const sessionId = await this.createLagrangeSession(channel, userId);
    if (!prompt) {
      await this.postSlackMessage(channel, "Started a new Lagrange session.");
      return;
    }
    await this.sendPromptToSession(channel, sessionId, prompt, false, userId);
  }

  private async dispatchPrompt(channel: string, text: string, userId?: string): Promise<void> {
    const sessionId = await this.getOrCreateSession(channel, userId);
    await this.sendPromptToSession(channel, sessionId, text, true, userId);
  }

  private registerTurn(sessionId: string, channel: string): StreamingTurnState {
    const turn = createStreamingTurnState(channel, sessionId);
    const queue = this.activeTurns.get(sessionId) ?? [];
    queue.push(turn);
    this.activeTurns.set(sessionId, queue);
    return turn;
  }

  private removeTurn(sessionId: string, turn: StreamingTurnState): void {
    const queue = this.activeTurns.get(sessionId);
    if (!queue) {
      return;
    }
    const idx = queue.indexOf(turn);
    if (idx !== -1) {
      queue.splice(idx, 1);
    }
    if (queue.length === 0) {
      this.activeTurns.delete(sessionId);
    }
  }

  private async sendPromptToSession(
    channel: string,
    sessionId: string,
    text: string,
    allowRecreateOnNotFound: boolean,
    userId?: string,
  ): Promise<void> {
    this.daemon.subscribeSession(sessionId);
    const turn = this.registerTurn(sessionId, channel);

    const res = await this.daemon.fetch(`/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text }),
    });

    if (res.ok) {
      return;
    }

    this.removeTurn(sessionId, turn);

    if (allowRecreateOnNotFound && isSessionNotFound(res.status, res.bodyText)) {
      this.log("INFO", `Session ${sessionId} not found for ${channel}; creating a new session`);
      const freshSessionId = await this.createLagrangeSession(channel, userId);
      await this.sendPromptToSession(channel, freshSessionId, text, false, userId);
      return;
    }

    throw new Error(`Prompt failed (${res.status}): ${res.bodyText}`);
  }

  handleDaemonWsRaw(raw: string): void {
    this.daemon.handleWsRaw(raw);
  }

  private handleSessionEvent(event: LagrangeSessionEvent): void {
    const queue = this.activeTurns.get(event.sessionId);
    const turn = queue?.[0];
    if (!turn || turn.finished) {
      return;
    }
    if (this.bindingStore.get(turn.channelId)?.paused) {
      return;
    }

    if (event.type === "agent_message_chunk" && typeof event.text === "string") {
      turn.rawText += event.text;
      turn.toolStatus = null;
      this.scheduleFlush(turn);
      return;
    }

    if (event.type === "tool_call") {
      const label = (event.title || event.kind || "Working").trim();
      turn.toolStatus = label;
      this.scheduleFlush(turn);
      return;
    }

    if (event.type === "tool_call_update") {
      if (event.status === "completed" || event.status === "failed") {
        turn.toolStatus = null;
      } else if (event.title) {
        turn.toolStatus = event.title.trim();
      }
      this.scheduleFlush(turn);
      return;
    }

    if (event.type === "error") {
      turn.error = event.message || "Unknown agent error";
      this.finalizeTurn(event.sessionId, turn);
      return;
    }

    if (event.type === "turn_end") {
      this.finalizeTurn(event.sessionId, turn, event.stopReason);
    }
  }

  private formatStreamingPreview(turn: StreamingTurnState): string {
    const body = markdownToMrkdwn(turn.rawText.trim());
    const statusLine = turn.toolStatus ? `_Running: ${turn.toolStatus}..._` : "";
    let combined = body;
    if (statusLine) {
      combined = combined ? `${combined}\n\n${statusLine}` : statusLine;
    }
    if (combined.length > this.maxChunkLength) {
      return `${combined.slice(0, this.maxChunkLength - 1)}…`;
    }
    return combined;
  }

  private scheduleFlush(turn: StreamingTurnState): void {
    scheduleTurnFlush(turn, this.throttleMs, 10, () => {
      enqueueStreamingPreviewFlush(
        turn,
        this.flushes,
        () => this.formatStreamingPreview(turn),
        (text) => this.postSlackMessage(turn.channelId, text),
        (ts, text) => this.updateSlackMessage(turn.channelId, ts, text),
      );
    });
  }

  private finalizeTurn(sessionId: string, turn: StreamingTurnState, stopReason?: string): void {
    if (turn.finished) {
      return;
    }
    cancelStreamingTurn(turn);
    this.removeTurn(sessionId, turn);

    turn.flushChain = this.flushes.track(
      turn.flushChain.then(async () => {
        let finalText = markdownToMrkdwn(turn.rawText.trim());
        if (turn.error) {
          const errBlock = `*Error:* ${turn.error}`;
          finalText = finalText ? `${finalText}\n\n${errBlock}` : errBlock;
        } else if (!finalText) {
          if (stopReason === "cancelled") {
            finalText = "_Stopped._";
          } else if (turn.messageId) {
            finalText = "_Done._";
          } else {
            return;
          }
        }

        const chunks = chunkSlackText(finalText, this.maxChunkLength);
        await deliverFinalTurnChunks(
          turn,
          chunks,
          (text) => this.postSlackMessage(turn.channelId, text),
          (ts, text) => this.updateSlackMessage(turn.channelId, ts, text),
        );
      }),
    );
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
