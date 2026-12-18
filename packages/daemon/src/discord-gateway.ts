import {
  type BridgeLogFn,
  computeReconnectDelay,
  WS_OPEN,
  type WebSocketLike,
} from "./chat-bridge-core";

export interface DiscordRestResult<T = unknown> {
  status: number;
  ok: boolean;
  data: T | null;
  bodyText: string;
}

interface DiscordGatewayPayload {
  op: number;
  d: unknown;
  s?: number | null;
  t?: string | null;
}

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DEFAULT_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
// GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15)
const DISCORD_GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
const MAX_429_RETRIES = 3;

const FATAL_GATEWAY_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const NON_RESUMABLE_CLOSE_CODES = new Set([4007, 4009]);

function toGatewayUrl(base: string): string {
  const clean = base.replace(/\/+$/, "");
  if (clean.includes("?")) {
    return clean;
  }
  return `${clean}/?v=10&encoding=json`;
}

export interface DiscordRestClientOptions {
  botToken: string;
  fetchImpl: typeof fetch;
  sleepImpl: (ms: number) => Promise<void>;
  log: BridgeLogFn;
}

export class DiscordRestClient {
  private readonly botToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly log: BridgeLogFn;

  constructor(options: DiscordRestClientOptions) {
    this.botToken = options.botToken;
    this.fetchImpl = options.fetchImpl;
    this.sleepImpl = options.sleepImpl;
    this.log = options.log;
  }

  async request<T = unknown>(
    method: string,
    endpoint: string,
    body?: Record<string, unknown>,
  ): Promise<DiscordRestResult<T>> {
    const url = `${DISCORD_API_BASE}${endpoint}`;

    for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt += 1) {
      const res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bot ${this.botToken}`,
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
          parsed &&
          typeof parsed === "object" &&
          typeof (parsed as { retry_after?: unknown }).retry_after === "number"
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

  async sendMessage(channelId: string, content: string): Promise<string | null> {
    const res = await this.request<{ id?: string }>(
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

  async editMessage(channelId: string, messageId: string, content: string): Promise<boolean> {
    const res = await this.request(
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
}

export interface DiscordGatewayClientOptions {
  botToken: string;
  rest: DiscordRestClient;
  webSocketFactory: (url: string) => WebSocketLike;
  reconnectBaseMs: number;
  log: BridgeLogFn;
  onDispatch: (eventType: string, data: unknown) => void;
}

export class DiscordGatewayClient {
  private readonly botToken: string;
  private readonly rest: DiscordRestClient;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly reconnectBaseMs: number;
  private readonly log: BridgeLogFn;
  private readonly onDispatch: (eventType: string, data: unknown) => void;

  private gatewaySessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private lastSeq: number | null = null;
  private heartbeatAcked = true;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  private ws: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;

  constructor(options: DiscordGatewayClientOptions) {
    this.botToken = options.botToken;
    this.rest = options.rest;
    this.webSocketFactory = options.webSocketFactory;
    this.reconnectBaseMs = options.reconnectBaseMs;
    this.log = options.log;
    this.onDispatch = options.onDispatch;
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearHeartbeat();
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

  setSessionInfo(sessionId: string | null, resumeGatewayUrl: string | null): void {
    this.gatewaySessionId = sessionId;
    this.resumeGatewayUrl = resumeGatewayUrl;
  }

  handleRaw(raw: string): void {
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
          this.sendPayload({
            op: 6,
            d: {
              token: this.botToken,
              session_id: this.gatewaySessionId,
              seq: this.lastSeq,
            },
          });
        } else {
          this.sendPayload({
            op: 2,
            d: {
              token: this.botToken,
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
        this.sendPayload({ op: 1, d: this.lastSeq });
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
          this.ws?.close();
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
          this.ws?.close();
        } catch {
          // Ignore
        }
        return;
      }
      case 0: {
        // DISPATCH
        this.onDispatch(payload.t ?? "", payload.d);
        return;
      }
      default:
        return;
    }
  }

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
      const res = await this.rest.request<{ url?: string }>("GET", "/gateway/bot");
      if (res.ok && res.data?.url) {
        return toGatewayUrl(res.data.url);
      }
    } catch {
      // Fall back to default gateway URL
    }
    return DEFAULT_GATEWAY_URL;
  }

  private async connect(): Promise<void> {
    if (this.stopped) {
      return;
    }
    try {
      const gatewayUrl = await this.resolveGatewayUrl();
      if (this.stopped) {
        return;
      }

      const ws = this.webSocketFactory(gatewayUrl);
      this.ws = ws;
      this.heartbeatAcked = true;

      ws.onopen = () => {
        this.reconnectAttempt = 0;
        this.log("INFO", "Discord Gateway WebSocket connected");
      };

      ws.onmessage = (ev) => {
        this.handleRaw(String(ev.data));
      };

      ws.onerror = () => {
        // onclose handles reconnect
      };

      ws.onclose = (ev) => {
        this.clearHeartbeat();
        if (this.ws === ws) {
          this.ws = null;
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
        this.scheduleReconnect();
      };
    } catch (err) {
      this.log("ERROR", `Discord Gateway connect error: ${String(err)}`);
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
      void this.connect();
    }, delay);
  }

  private sendPayload(payload: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WS_OPEN) {
      try {
        this.ws.send(JSON.stringify(payload));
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
          this.ws?.close();
        } catch {
          // Ignore close errors
        }
        return;
      }
      this.heartbeatAcked = false;
      this.sendPayload({ op: 1, d: this.lastSeq });
    }, safeInterval);
  }
}
