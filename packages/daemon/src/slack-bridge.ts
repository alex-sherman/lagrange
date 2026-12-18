import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ChatBinding } from "@lagrange/shared";
import { DEFAULT_SLACK_MODEL, type SlackBridgeConfig } from "./config";
import type { ChatBindingController } from "./server";

export type { SlackBridgeConfig };

export type SlackBridgeLogFn = (level: "INFO" | "WARN" | "ERROR", message: string) => void;

export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
}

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

interface LagrangeSessionEvent {
  type: string;
  sessionId: string;
  text?: string;
  title?: string;
  kind?: string;
  status?: string;
  stopReason?: string;
  message?: string;
}

interface LagrangeWsMessage {
  type: string;
  event?: LagrangeSessionEvent;
}

interface ActiveTurn {
  channel: string;
  rawText: string;
  toolStatus: string | null;
  error: string | null;
  messageTs: string | null;
  lastFlushAt: number;
  lastRenderedText: string;
  timer: ReturnType<typeof setTimeout> | null;
  finished: boolean;
  flushChain: Promise<void>;
}

export type ParsedSlackCommand =
  | { kind: "new"; prompt: string }
  | { kind: "stop" }
  | { kind: "prompt"; text: string };

const SLACK_API_BASE = "https://slack.com/api";
const DEFAULT_THROTTLE_MS = 1500;
const DEFAULT_RECONNECT_BASE_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const DEFAULT_MAX_CHUNK_LENGTH = 3500;
const MAX_DEDUP_KEYS = 500;
const WS_OPEN = 1;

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
  if (/^!stop$/i.test(trimmed)) {
    return { kind: "stop" };
  }
  const newMatch = trimmed.match(/^!new(?:\s+([\s\S]*))?$/i);
  if (newMatch) {
    return { kind: "new", prompt: (newMatch[1] ?? "").trim() };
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
  const limit = Math.max(100, maxLen);
  if (text.length <= limit) {
    return [text];
  }

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > limit) {
    // Reserve space in case we need to close an open fenced code block.
    const reserve = 6;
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
    let rest = remaining.slice(splitAt).trimStart();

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

function defaultLog(level: "INFO" | "WARN" | "ERROR", message: string): void {
  if (level === "ERROR" || level === "WARN") {
    console.error(`[slack-bridge] ${message}`);
  } else {
    console.log(`[slack-bridge] ${message}`);
  }
}

interface PersistedSlackBinding {
  sessionId: string;
  channelName: string;
  paused?: boolean;
}

export class SlackBridge implements ChatBindingController {
  readonly platform = "slack" as const;

  private readonly daemonUrl: string;
  private readonly daemonToken: string;
  private readonly mapPath: string;
  private readonly config: SlackBridgeConfig;
  private readonly log: SlackBridgeLogFn;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly throttleMs: number;
  private readonly reconnectBaseMs: number;
  private readonly maxChunkLength: number;
  private readonly allowedUsers: Set<string>;

  private bindings = new Map<string, PersistedSlackBinding>();
  private bindingListeners = new Set<(bindings: ChatBinding[]) => void>();
  private channelTitleCache = new Map<string, string>();
  private seenEvents: string[] = [];
  private seenEventSet = new Set<string>();
  private activeTurns = new Map<string, ActiveTurn[]>();
  private subscribedSessions = new Set<string>();
  private pendingFlushes = new Set<Promise<void>>();

  private botUserId: string | null = null;
  private workspaceId: string | null | undefined = undefined;
  private slackWs: WebSocketLike | null = null;
  private daemonWs: WebSocketLike | null = null;
  private slackReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private daemonReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private slackReconnectAttempt = 0;
  private daemonReconnectAttempt = 0;
  private stopped = false;

  constructor(options: SlackBridgeOptions) {
    this.daemonUrl = options.daemonUrl.replace(/\/+$/, "");
    this.daemonToken = options.daemonToken;
    this.mapPath = path.join(options.dataDir, "slack-map.json");
    this.config = options.config;
    this.log = options.log ?? defaultLog;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.webSocketFactory =
      options.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.maxChunkLength = options.maxChunkLength ?? DEFAULT_MAX_CHUNK_LENGTH;
    this.allowedUsers = new Set(
      (options.config.allowedUserIds ?? []).map((id) => id.trim()).filter(Boolean),
    );
    this.loadChannelMap();
  }

  start(): void {
    if (!this.config.appToken || !this.config.botToken) {
      this.log("WARN", "Slack bridge enabled but appToken or botToken is missing; not starting");
      return;
    }
    this.stopped = false;
    this.log("INFO", "Starting Slack Socket Mode bridge");
    for (const binding of this.bindings.values()) {
      this.subscribedSessions.add(binding.sessionId);
    }
    void this.resolveBotUserId();
    this.connectDaemonWs();
    void this.connectSlackSocket();
  }

  stop(): void {
    this.stopped = true;
    if (this.slackReconnectTimer) {
      clearTimeout(this.slackReconnectTimer);
      this.slackReconnectTimer = null;
    }
    if (this.daemonReconnectTimer) {
      clearTimeout(this.daemonReconnectTimer);
      this.daemonReconnectTimer = null;
    }
    for (const queue of this.activeTurns.values()) {
      for (const turn of queue) {
        if (turn.timer) {
          clearTimeout(turn.timer);
          turn.timer = null;
        }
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
    if (this.daemonWs) {
      try {
        this.daemonWs.close();
      } catch {
        // Ignore close errors
      }
      this.daemonWs = null;
    }
  }

  getChannelSessionId(channelId: string): string | undefined {
    return this.bindings.get(channelId)?.sessionId;
  }

  listBindings(): ChatBinding[] {
    const out: ChatBinding[] = [];
    for (const [channelId, b] of this.bindings.entries()) {
      out.push({
        platform: "slack",
        sessionId: b.sessionId,
        channelId,
        channelName: b.channelName || (channelId.startsWith("D") ? `DM (${channelId})` : `#${channelId}`),
        paused: Boolean(b.paused),
      });
    }
    return out;
  }

  setSessionPaused(sessionId: string, paused: boolean): boolean {
    let matched = false;
    for (const [channelId, b] of this.bindings.entries()) {
      if (b.sessionId === sessionId) {
        matched = true;
        b.paused = paused;
        if (paused) {
          this.cancelActiveTurnsForChannel(sessionId, channelId);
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
    for (const [channelId, b] of this.bindings.entries()) {
      if (b.sessionId === sessionId) {
        toRemove.push(channelId);
      }
    }
    if (toRemove.length === 0) {
      return false;
    }
    for (const channelId of toRemove) {
      this.bindings.delete(channelId);
      this.cancelActiveTurnsForChannel(sessionId, channelId);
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

  private cancelActiveTurnsForChannel(sessionId: string, channelId: string): void {
    const queue = this.activeTurns.get(sessionId);
    if (!queue) {
      return;
    }
    const remaining: ActiveTurn[] = [];
    for (const turn of queue) {
      if (turn.channel === channelId) {
        turn.finished = true;
        if (turn.timer) {
          clearTimeout(turn.timer);
          turn.timer = null;
        }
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

  private loadChannelMap(): void {
    this.bindings.clear();
    if (!existsSync(this.mapPath)) {
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.mapPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "string" && v.trim()) {
            this.bindings.set(k, {
              sessionId: v.trim(),
              channelName: k.startsWith("D") ? `DM (${k})` : `#${k}`,
              paused: false,
            });
          } else if (v && typeof v === "object" && !Array.isArray(v)) {
            const obj = v as Record<string, unknown>;
            const sid = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
            if (!sid) {
              continue;
            }
            const channelName =
              typeof obj.channelName === "string" && obj.channelName.trim()
                ? obj.channelName.trim()
                : k.startsWith("D")
                  ? `DM (${k})`
                  : `#${k}`;
            this.bindings.set(k, {
              sessionId: sid,
              channelName,
              paused: Boolean(obj.paused),
            });
          }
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
      const serializable: Record<string, PersistedSlackBinding> = {};
      for (const [channelId, b] of this.bindings.entries()) {
        serializable[channelId] = {
          sessionId: b.sessionId,
          channelName: b.channelName,
          ...(b.paused ? { paused: true } : {}),
        };
      }
      writeFileSync(this.mapPath, JSON.stringify(serializable, null, 2), "utf8");
    } catch (err) {
      this.log("ERROR", `Failed to write ${this.mapPath}: ${String(err)}`);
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
    const data = (await res.json()) as T & { ok: boolean; error?: string };
    return data;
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
    const data = (await res.json()) as T & { ok: boolean; error?: string };
    return data;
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
    const delay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      this.reconnectBaseMs * Math.pow(2, this.slackReconnectAttempt),
    );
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

  private async resolveWorkspaceId(): Promise<string | null> {
    if (this.workspaceId !== undefined) {
      return this.workspaceId;
    }
    const wsPath = this.config.workspacePath?.trim();
    if (!wsPath) {
      this.workspaceId = null;
      return null;
    }
    const res = await this.daemonFetch("/workspaces", {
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
    const res = await this.daemonFetch("/sessions", {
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
    const prev = this.bindings.get(channel);
    this.bindings.set(channel, {
      sessionId,
      channelName: title,
      paused: false,
    });
    this.saveChannelMap();
    this.sendDaemonSubscribe(sessionId);
    if (prev && prev.sessionId !== sessionId) {
      let stillUsed = false;
      for (const b of this.bindings.values()) {
        if (b.sessionId === prev.sessionId) {
          stillUsed = true;
          break;
        }
      }
      if (!stillUsed) {
        this.sendDaemonUnsubscribe(prev.sessionId);
      }
    }
    this.emitBindingsChanged();
    return sessionId;
  }

  private async getOrCreateSession(channel: string, userId?: string): Promise<string> {
    const existing = this.bindings.get(channel)?.sessionId;
    if (existing) {
      this.sendDaemonSubscribe(existing);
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

  private async updateSlackMessage(channel: string, ts: string, text: string): Promise<void> {
    const res = await this.slackApi("chat.update", {
      channel,
      ts,
      text,
    });
    if (!res.ok) {
      this.log("WARN", `Slack chat.update failed (${channel}/${ts}): ${res.error ?? "unknown"}`);
    }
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
      if (this.bindings.get(channel)?.paused) {
        return;
      }
      await this.dispatchPrompt(channel, cmd.text, event.user);
    } catch (err) {
      this.log("ERROR", `Failed handling Slack event in ${channel}: ${String(err)}`);
      await this.postSlackMessage(channel, `Error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleStopCommand(channel: string): Promise<void> {
    const sessionId = this.bindings.get(channel)?.sessionId;
    if (!sessionId) {
      await this.postSlackMessage(channel, "No active Lagrange session for this channel.");
      return;
    }
    const res = await this.daemonFetch(`/sessions/${encodeURIComponent(sessionId)}/cancel`, {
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

  private registerTurn(sessionId: string, channel: string): ActiveTurn {
    const turn: ActiveTurn = {
      channel,
      rawText: "",
      toolStatus: null,
      error: null,
      messageTs: null,
      lastFlushAt: 0,
      lastRenderedText: "",
      timer: null,
      finished: false,
      flushChain: Promise.resolve(),
    };
    const queue = this.activeTurns.get(sessionId) ?? [];
    queue.push(turn);
    this.activeTurns.set(sessionId, queue);
    return turn;
  }

  private removeTurn(sessionId: string, turn: ActiveTurn): void {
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

  private isSessionNotFound(status: number, bodyText: string): boolean {
    if (status === 404) {
      return true;
    }
    return status === 500 && /session not found/i.test(bodyText);
  }

  private async sendPromptToSession(
    channel: string,
    sessionId: string,
    text: string,
    allowRecreateOnNotFound: boolean,
    userId?: string,
  ): Promise<void> {
    this.sendDaemonSubscribe(sessionId);
    const turn = this.registerTurn(sessionId, channel);

    const res = await this.daemonFetch(`/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text }),
    });

    if (res.ok) {
      return;
    }

    this.removeTurn(sessionId, turn);

    if (allowRecreateOnNotFound && this.isSessionNotFound(res.status, res.bodyText)) {
      this.log("INFO", `Session ${sessionId} not found for ${channel}; creating a new session`);
      const freshSessionId = await this.createLagrangeSession(channel, userId);
      await this.sendPromptToSession(channel, freshSessionId, text, false, userId);
      return;
    }

    throw new Error(`Prompt failed (${res.status}): ${res.bodyText}`);
  }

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

  private handleSessionEvent(event: LagrangeSessionEvent): void {
    const queue = this.activeTurns.get(event.sessionId);
    const turn = queue?.[0];
    if (!turn || turn.finished) {
      return;
    }
    if (this.bindings.get(turn.channel)?.paused) {
      return;
    }

    if (event.type === "agent_message_chunk" && typeof event.text === "string") {
      turn.rawText += event.text;
      turn.toolStatus = null;
      this.scheduleTurnFlush(turn);
      return;
    }

    if (event.type === "tool_call") {
      const label = (event.title || event.kind || "Working").trim();
      turn.toolStatus = label;
      this.scheduleTurnFlush(turn);
      return;
    }

    if (event.type === "tool_call_update") {
      if (event.status === "completed" || event.status === "failed") {
        turn.toolStatus = null;
      } else if (event.title) {
        turn.toolStatus = event.title.trim();
      }
      this.scheduleTurnFlush(turn);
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

  private formatStreamingPreview(turn: ActiveTurn): string {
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

  private scheduleTurnFlush(turn: ActiveTurn): void {
    if (turn.finished) {
      return;
    }
    const now = Date.now();
    const elapsed = now - turn.lastFlushAt;
    if (elapsed >= this.throttleMs) {
      if (turn.timer) {
        clearTimeout(turn.timer);
        turn.timer = null;
      }
      this.enqueueStreamingFlush(turn);
      return;
    }
    if (!turn.timer) {
      const waitMs = Math.max(10, this.throttleMs - elapsed);
      turn.timer = setTimeout(() => {
        turn.timer = null;
        if (!turn.finished) {
          this.enqueueStreamingFlush(turn);
        }
      }, waitMs);
    }
  }

  private trackFlush(promise: Promise<void>): Promise<void> {
    const tracked = promise.finally(() => {
      this.pendingFlushes.delete(tracked);
    });
    this.pendingFlushes.add(tracked);
    return tracked;
  }

  private enqueueStreamingFlush(turn: ActiveTurn): void {
    turn.lastFlushAt = Date.now();
    turn.flushChain = this.trackFlush(
      turn.flushChain.then(async () => {
        if (turn.finished) {
          return;
        }
        const preview = this.formatStreamingPreview(turn);
        if (!preview || preview === turn.lastRenderedText) {
          return;
        }
        turn.lastRenderedText = preview;
        if (!turn.messageTs) {
          turn.messageTs = await this.postSlackMessage(turn.channel, preview);
        } else {
          await this.updateSlackMessage(turn.channel, turn.messageTs, preview);
        }
      }),
    );
  }

  private finalizeTurn(sessionId: string, turn: ActiveTurn, stopReason?: string): void {
    if (turn.finished) {
      return;
    }
    turn.finished = true;
    if (turn.timer) {
      clearTimeout(turn.timer);
      turn.timer = null;
    }
    this.removeTurn(sessionId, turn);

    turn.flushChain = this.trackFlush(
      turn.flushChain.then(async () => {
        let finalText = markdownToMrkdwn(turn.rawText.trim());
        if (turn.error) {
          const errBlock = `*Error:* ${turn.error}`;
          finalText = finalText ? `${finalText}\n\n${errBlock}` : errBlock;
        } else if (!finalText) {
          if (stopReason === "cancelled") {
            finalText = "_Stopped._";
          } else if (turn.messageTs) {
            finalText = "_Done._";
          } else {
            return;
          }
        }

        const chunks = chunkSlackText(finalText, this.maxChunkLength);
        const first = chunks[0];
        if (!first) {
          return;
        }

        if (turn.messageTs) {
          if (first !== turn.lastRenderedText) {
            await this.updateSlackMessage(turn.channel, turn.messageTs, first);
          }
        } else {
          turn.messageTs = await this.postSlackMessage(turn.channel, first);
        }

        for (let i = 1; i < chunks.length; i += 1) {
          await this.postSlackMessage(turn.channel, chunks[i]!);
        }
      }),
    );
  }

  /** Resolves once all currently queued Slack message flushes have settled (useful in tests). */
  async waitForIdle(): Promise<void> {
    while (this.pendingFlushes.size > 0) {
      await Promise.all([...this.pendingFlushes]);
    }
  }
}

export function startSlackBridge(options: SlackBridgeOptions): SlackBridge {
  const bridge = new SlackBridge(options);
  bridge.start();
  return bridge;
}
