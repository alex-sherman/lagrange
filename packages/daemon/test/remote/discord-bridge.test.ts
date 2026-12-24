import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ChatBinding, WsServerMessage } from "@lagrange/shared";
import { loadConfig } from "../../src/config";
import {
  DEFAULT_DISCORD_CHAT_MODEL,
  DEFAULT_DISCORD_THREAD_MODEL,
  loadDiscordConfig,
} from "../../src/remote/config";
import {
  cleanDiscordMarkdown,
  DISCORD_PREAMBLE,
  DiscordBridge,
  formatAgentQuestions,
  hasDiscordBotMention,
  makeThreadName,
  resolveModelId,
  slugifyWorkspaceName,
  splitDiscordMessage,
  stripDiscordBotMention,
  type WebSocketLike,
} from "../../src/remote/discord-bridge";
import { remoteModule } from "../../src/remote/index";
import { startDaemonServer } from "../../src/server";

const tmpRoot = path.resolve(import.meta.dir, "../../../../.test-tmp/discord-bridge-suite");

class MockWebSocket implements WebSocketLike {
  readyState = 1;
  sent: string[] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;

  constructor(public readonly url: string) {
    queueMicrotask(() => {
      if (!this.closed) {
        this.onopen?.({});
      }
    });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code });
  }

  emitMessage(data: unknown): void {
    const raw = typeof data === "string" ? data : JSON.stringify(data);
    this.onmessage?.({ data: raw });
  }
}

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

function createHarness(options?: {
  allowedUserIds?: string[];
  chatModel?: string;
  threadModel?: string;
  workspaces?: Array<{ id: string; name: string; path: string }>;
  sessions?: Array<{
    id: string;
    title: string;
    status?: string;
    workspaceId: string;
    archived?: boolean;
    updatedAt?: number;
  }>;
  staleSessionIds?: Set<string>;
  rateLimitOnceOnPostMessage?: boolean;
  throttleMs?: number;
  maxChunkLength?: number;
  initialMap?: Record<string, unknown>;
}) {
  const dataDir = path.join(tmpRoot, `case-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dataDir, { recursive: true });
  if (options?.initialMap) {
    writeFileSync(
      path.join(dataDir, "discord-map.json"),
      JSON.stringify(options.initialMap, null, 2),
      "utf8",
    );
  }

  const calls: RecordedCall[] = [];
  const discordSockets: MockWebSocket[] = [];
  const daemonSockets: MockWebSocket[] = [];
  const workspaces = options?.workspaces ?? [
    { id: "ws-gen", name: "General", path: "C:\\Users\\Vector" },
    { id: "ws-lag", name: "Lagrange", path: "C:\\Code\\lagrange" },
    { id: "ws-game", name: "Exurban", path: "C:\\Code\\exurban-dev" },
  ];
  const sessions = [...(options?.sessions ?? [])];
  const staleIds = options?.staleSessionIds ?? new Set<string>();
  let sessionCounter = sessions.length;
  let msgCounter = 0;
  let threadCounter = 0;
  let rateLimitedOnce = false;
  const sleeps: number[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string" && init.body) {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }
    calls.push({ url, method, headers, body });

    const jsonRes = (data: unknown, status = 200, extraHeaders?: Record<string, string>) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json", ...(extraHeaders ?? {}) },
      });

    // Discord CDN image mock
    if (url.startsWith("https://cdn.discordapp.com/attachments/")) {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }

    // Discord REST v10 mocks
    if (url === "https://discord.com/api/v10/gateway/bot") {
      return jsonRes({ url: "wss://mock-discord.example" });
    }

    const postMsgMatch = url.match(/^https:\/\/discord\.com\/api\/v10\/channels\/([^/]+)\/messages$/);
    if (postMsgMatch && method === "POST") {
      if (options?.rateLimitOnceOnPostMessage && !rateLimitedOnce) {
        rateLimitedOnce = true;
        return jsonRes({ retry_after: 0.25 }, 429);
      }
      msgCounter += 1;
      return jsonRes({ id: `dmsg-${msgCounter}`, content: body?.content ?? "" });
    }

    const editMsgMatch = url.match(
      /^https:\/\/discord\.com\/api\/v10\/channels\/([^/]+)\/messages\/([^/]+)$/,
    );
    if (editMsgMatch && method === "PATCH") {
      return jsonRes({ id: editMsgMatch[2], content: body?.content ?? "" });
    }

    const threadFromMsgMatch = url.match(
      /^https:\/\/discord\.com\/api\/v10\/channels\/([^/]+)\/messages\/([^/]+)\/threads$/,
    );
    if (threadFromMsgMatch && method === "POST") {
      threadCounter += 1;
      return jsonRes({
        id: `thread-${threadCounter}`,
        type: 11,
        name: body?.name ?? "Thread",
        parent_id: decodeURIComponent(threadFromMsgMatch[1]!),
        guild_id: "guild-1",
      });
    }

    const threadInChannelMatch = url.match(
      /^https:\/\/discord\.com\/api\/v10\/channels\/([^/]+)\/threads$/,
    );
    if (threadInChannelMatch && method === "POST") {
      threadCounter += 1;
      return jsonRes({
        id: `thread-${threadCounter}`,
        type: 11,
        name: body?.name ?? "Thread",
        parent_id: decodeURIComponent(threadInChannelMatch[1]!),
        guild_id: "guild-1",
      });
    }

    const getChannelMatch = url.match(/^https:\/\/discord\.com\/api\/v10\/channels\/([^/]+)$/);
    if (getChannelMatch && method === "GET") {
      const cid = decodeURIComponent(getChannelMatch[1]!);
      return jsonRes({ id: cid, type: 0, name: `chan-${cid}`, guild_id: "guild-1" });
    }

    // Lagrange daemon REST mocks
    if (url === "http://127.0.0.1:4555/workspaces" && method === "GET") {
      return jsonRes({ workspaces });
    }
    if (url === "http://127.0.0.1:4555/sessions" && method === "GET") {
      return jsonRes({ sessions });
    }
    if (url === "http://127.0.0.1:4555/sessions" && method === "POST") {
      sessionCounter += 1;
      const created = {
        id: `sess-${sessionCounter}`,
        title: String(body?.title ?? "Untitled"),
        status: "idle",
        workspaceId: String(body?.workspaceId ?? "ws-gen"),
        updatedAt: Date.now(),
      };
      sessions.push(created);
      return jsonRes({ session: created }, 201);
    }

    const getSessionMatch = url.match(/^http:\/\/127\.0\.0\.1:4555\/sessions\/([^/]+)$/);
    if (getSessionMatch && method === "GET") {
      const sid = decodeURIComponent(getSessionMatch[1]!);
      const found = sessions.find((s) => s.id === sid);
      return found ? jsonRes({ session: found }) : jsonRes({ error: "Not found" }, 404);
    }

    const promptMatch = url.match(/^http:\/\/127\.0\.0\.1:4555\/sessions\/([^/]+)\/prompt$/);
    if (promptMatch && method === "POST") {
      const sid = decodeURIComponent(promptMatch[1]!);
      if (staleIds.has(sid)) {
        return jsonRes({ error: "Session not found" }, 404);
      }
      return jsonRes({ session: { id: sid } }, 200);
    }

    const cancelMatch = url.match(/^http:\/\/127\.0\.0\.1:4555\/sessions\/([^/]+)\/cancel$/);
    if (cancelMatch && method === "POST") {
      return jsonRes({ ok: true }, 200);
    }

    return jsonRes({ error: "Not found" }, 404);
  }) as unknown as typeof fetch;

  const webSocketFactory = (url: string): WebSocketLike => {
    const ws = new MockWebSocket(url);
    if (url.startsWith("wss://mock-discord")) {
      discordSockets.push(ws);
    } else {
      daemonSockets.push(ws);
    }
    return ws;
  };

  const bridge = new DiscordBridge({
    daemonUrl: "http://127.0.0.1:4555",
    daemonToken: "test-daemon-token",
    dataDir,
    config: {
      enabled: true,
      botToken: "discord-bot-token",
      allowedUserIds: options?.allowedUserIds ?? ["111222333"],
      chatModel: options?.chatModel,
      threadModel: options?.threadModel,
    },
    log: () => {},
    fetchImpl,
    webSocketFactory,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    throttleMs: options?.throttleMs ?? 1200,
    reconnectBaseMs: 20,
    maxChunkLength: options?.maxChunkLength ?? 1950,
  });

  return { bridge, dataDir, calls, discordSockets, daemonSockets, sleeps };
}

beforeEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(tmpRoot, { recursive: true });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("Discord bridge pure helpers", () => {
  test("cleanDiscordMarkdown converts file:// links to inline code", () => {
    const input =
      "Check [bot.py](file:///C:/Code/bot.py#L10-L20), [`app.tsx`](file:///C:/app.tsx), and <file:///C:/foo.txt>.";
    expect(cleanDiscordMarkdown(input)).toBe(
      "Check `bot.py`, `app.tsx`, and `file:///C:/foo.txt`.",
    );
  });

  test("splitDiscordMessage splits cleanly and preserves fenced code blocks", () => {
    const body = "```ts\n" + "const x = 1;\n".repeat(40) + "```";
    const parts = splitDiscordMessage(body, 150);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(150);
      const fences = (part.match(/```/g) ?? []).length;
      expect(fences % 2).toBe(0);
    }
  });

  test("resolveModelId maps aliases and ignores default/inherit", () => {
    expect(resolveModelId("flash")).toBe("gemini-4-hydrogen");
    expect(resolveModelId("pro")).toBe("gemini-4-neon");
    expect(resolveModelId("carbon")).toBe("gemini-4-carbon");
    expect(resolveModelId("custom-model")).toBe("custom-model");
    expect(resolveModelId("default")).toBeNull();
    expect(resolveModelId("")).toBeNull();
  });

  test("formatAgentQuestions formats questions with numbered options", () => {
    const out = formatAgentQuestions([
      { question: "Pick a color?", options: ["Red", "Blue"] },
    ]);
    expect(out).toBe("**Pick a color?**\n1. Red\n2. Blue");
  });

  test("hasDiscordBotMention and stripDiscordBotMention handle mentions", () => {
    expect(hasDiscordBotMention("<@999> hello", "999")).toBe(true);
    expect(hasDiscordBotMention("hey <@!999> !status", "999")).toBe(true);
    expect(hasDiscordBotMention("normal text", "999")).toBe(false);
    expect(hasDiscordBotMention("<@999> hello", null)).toBe(false);
    expect(stripDiscordBotMention("<@999> hello", "999")).toBe("hello");
    expect(stripDiscordBotMention("<@!999> !status", "999")).toBe("!status");
    expect(stripDiscordBotMention("normal text", "999")).toBe("normal text");
  });

  test("makeThreadName and slugifyWorkspaceName normalize cleanly", () => {
    expect(makeThreadName("Fix   the   bug", "Lagrange")).toBe("[Lagrange] Fix the bug");
    expect(slugifyWorkspaceName("My Project_Name!")).toBe("my-project-name");
  });
});

describe("loadDiscordConfig support", () => {
  test("parses discord config with defaults", () => {
    const dir = path.join(tmpRoot, "cfg-test");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        discord: {
          enabled: true,
          botToken: "tok-123",
          allowedUserIds: ["100", " 200 ", ""],
        },
      }),
      "utf8",
    );
    const discord = loadDiscordConfig(dir);
    expect(discord).toEqual({
      enabled: true,
      botToken: "tok-123",
      allowedUserIds: ["100", "200"],
      chatModel: DEFAULT_DISCORD_CHAT_MODEL,
      threadModel: DEFAULT_DISCORD_THREAD_MODEL,
    });
  });
});

describe("DiscordBridge Gateway, commands, streaming, and controls", () => {
  test("Gateway v10 Identify, READY, Heartbeat, and Resume", async () => {
    const h = createHarness();
    h.bridge.start();
    await Bun.sleep(10);

    expect(h.discordSockets.length).toBe(1);
    const ws1 = h.discordSockets[0]!;

    // HELLO -> Identify
    ws1.emitMessage({ op: 10, d: { heartbeat_interval: 45_000 } });
    expect(ws1.sent.length).toBe(1);
    const identify = JSON.parse(ws1.sent[0]!) as { op: number; d: { token: string; intents: number } };
    expect(identify.op).toBe(2);
    expect(identify.d.token).toBe("discord-bot-token");
    expect(identify.d.intents).toBe((1 << 0) | (1 << 9) | (1 << 12) | (1 << 15));

    // READY
    ws1.emitMessage({
      op: 0,
      s: 42,
      t: "READY",
      d: {
        user: { id: "bot-1", username: "LagrangeBot" },
        session_id: "gw-sess-1",
        resume_gateway_url: "wss://mock-discord.example/resume",
      },
    });

    // Heartbeat request -> immediate op 1 with lastSeq
    ws1.emitMessage({ op: 1, d: null });
    const hb = JSON.parse(ws1.sent[1]!) as { op: number; d: number };
    expect(hb).toEqual({ op: 1, d: 42 });

    // Disconnect -> reconnect with Resume (op 6)
    ws1.close(1006);
    await Bun.sleep(40);
    expect(h.discordSockets.length).toBe(2);
    const ws2 = h.discordSockets[1]!;
    expect(ws2.url).toContain("wss://mock-discord.example/resume");
    ws2.emitMessage({ op: 10, d: { heartbeat_interval: 45_000 } });
    const resume = JSON.parse(ws2.sent[0]!) as { op: number; d: { session_id: string; seq: number } };
    expect(resume.op).toBe(6);
    expect(resume.d.session_id).toBe("gw-sess-1");
    expect(resume.d.seq).toBe(42);

    h.bridge.stop();
  });

  test("silently ignores unauthorized users and bots", async () => {
    const h = createHarness({ allowedUserIds: ["111222333"] });
    await h.bridge.handleDiscordMessage({
      id: "m1",
      channel_id: "ch-1",
      author: { id: "999999", username: "stranger" },
      content: "hello?",
    });
    await h.bridge.handleDiscordMessage({
      id: "m2",
      channel_id: "ch-1",
      author: { id: "111222333", username: "bot", bot: true },
      content: "bot msg",
    });
    expect(h.calls.length).toBe(0);
    h.bridge.stop();
  });

  test("workspace auto-matching, preamble, image attachments, and live streaming UX", async () => {
    const h = createHarness({ throttleMs: 0 });
    h.bridge.start();
    await Bun.sleep(10);

    const gw = h.discordSockets[0]!;
    gw.emitMessage({
      op: 0,
      s: 1,
      t: "READY",
      d: { user: { id: "bot-1", username: "LagrangeBot" }, session_id: "s1" },
    });
    gw.emitMessage({
      op: 0,
      s: 2,
      t: "GUILD_CREATE",
      d: {
        id: "guild-1",
        name: "DevServer",
        channels: [
          { id: "ch-lag", type: 0, name: "lagrange", guild_id: "guild-1" },
          { id: "ch-gen", type: 0, name: "general", guild_id: "guild-1" },
        ],
      },
    });
    await h.bridge.waitForIdle();

    // Unmentioned message in a guild channel is ignored
    await h.bridge.handleDiscordMessage({
      id: "m9",
      channel_id: "ch-lag",
      guild_id: "guild-1",
      author: { id: "111222333", username: "Vector" },
      content: "just chatting without mentioning bot",
    });
    expect(h.calls.filter((c) => c.url.endsWith("/prompt"))).toHaveLength(0);

    // Send prompt with image attachment in #lagrange (with @bot mention)
    await h.bridge.handleDiscordMessage({
      id: "m10",
      channel_id: "ch-lag",
      guild_id: "guild-1",
      author: { id: "111222333", username: "Vector" },
      content: "<@bot-1> What is in this screenshot?",
      attachments: [
        {
          filename: "shot.png",
          content_type: "image/png",
          size: 4,
          url: "https://cdn.discordapp.com/attachments/1/shot.png",
        },
        {
          filename: "notes.txt",
          content_type: "text/plain",
          size: 10,
          url: "https://cdn.discordapp.com/attachments/1/notes.txt",
        },
      ],
    });

    // Session created in matched Lagrange workspace with explicit locked channel name
    const createCall = h.calls.find((c) => c.url.endsWith("/sessions") && c.method === "POST");
    expect(createCall?.body?.workspaceId).toBe("ws-lag");
    expect(createCall?.body?.title).toBe("#lagrange");
    expect(createCall?.body?.lockTitle).toBe(true);

    // Prompt has Discord preamble and 1 image attachment
    const promptCall = h.calls.find((c) => c.url.endsWith("/prompt") && c.method === "POST");
    expect(String(promptCall?.body?.text)).toStartWith(DISCORD_PREAMBLE);
    expect(String(promptCall?.body?.text)).toContain("What is in this screenshot?");
    const atts = promptCall?.body?.attachments as Array<{ type: string; mimeType: string; name: string }>;
    expect(atts).toHaveLength(1);
    expect(atts[0]!.mimeType).toBe("image/png");

    // Binding persisted with channelName & guildName
    const bindings = h.bridge.listBindings();
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toEqual({
      platform: "discord",
      sessionId: "sess-1",
      channelId: "ch-lag",
      channelName: "#lagrange",
      guildName: "DevServer",
      paused: false,
    });

    // Discord-originated user_message is NOT echoed back
    const postCountBeforeEcho = h.calls.filter(
      (c) => c.url.includes("/channels/ch-lag/messages") && c.method === "POST",
    ).length;
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "user_message", sessionId: "sess-1", text: `${DISCORD_PREAMBLE}What is in this screenshot?` },
      }),
    );
    await h.bridge.waitForIdle();
    const postCountAfterOwnEcho = h.calls.filter(
      (c) => c.url.includes("/channels/ch-lag/messages") && c.method === "POST",
    ).length;
    expect(postCountAfterOwnEcho).toBe(postCountBeforeEcho);

    // Tool call -> single-line status, then cleared on chunk, then finalized on turn_end
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "tool_call", sessionId: "sess-1", title: "Read file" },
      }),
    );
    await h.bridge.waitForIdle();
    const toolEdit = h.calls
      .filter((c) => c.method === "PATCH" && c.url.includes("/channels/ch-lag/messages/"))
      .at(-1);
    expect(toolEdit?.body?.content).toBe("🔧 `Read file`");

    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: {
          type: "agent_message_chunk",
          sessionId: "sess-1",
          text: "See [index.ts](file:///C:/Code/lagrange/index.ts).",
        },
      }),
    );
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "turn_end", sessionId: "sess-1", stopReason: "end_turn" },
      }),
    );
    await h.bridge.waitForIdle();

    const finalEdit = h.calls
      .filter((c) => c.method === "PATCH" && c.url.includes("/channels/ch-lag/messages/"))
      .at(-1);
    expect(finalEdit?.body?.content).toBe("See `index.ts`.");

    // Lagrange-originated prompt IS echoed to Discord
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "user_message", sessionId: "sess-1", text: "From desktop app" },
      }),
    );
    await h.bridge.waitForIdle();
    const echoCall = h.calls
      .filter((c) => c.method === "POST" && c.url.endsWith("/channels/ch-lag/messages"))
      .at(-1);
    expect(echoCall?.body?.content).toBe("💬 **Prompt (Lagrange):**\n> From desktop app");

    h.bridge.stop();
  });

  test("commands: !bind, !status, !stop, !new (channel & thread rejection), !unbind, and 429 retry", async () => {
    const h = createHarness({
      rateLimitOnceOnPostMessage: true,
      sessions: [
        {
          id: "abcdef12-3456",
          title: "Refactor Bridge",
          status: "idle",
          workspaceId: "ws-lag",
          updatedAt: 1000,
        },
      ],
    });
    h.bridge.start();
    await Bun.sleep(10);

    const gw = h.discordSockets[0]!;
    gw.emitMessage({
      op: 0,
      s: 1,
      t: "READY",
      d: { user: { id: "bot-1", username: "LagrangeBot" }, session_id: "s1" },
    });
    gw.emitMessage({
      op: 0,
      s: 2,
      t: "GUILD_CREATE",
      d: {
        id: "guild-1",
        name: "DevServer",
        channels: [{ id: "ch-lag", type: 0, name: "lagrange", guild_id: "guild-1" }],
      },
    });
    await h.bridge.waitForIdle();

    // !bind by prefix in DM (no @bot needed; also exercises 429 retry on first sendMessage)
    await h.bridge.handleDiscordMessage({
      id: "m1",
      channel_id: "dm-1",
      author: { id: "111222333", username: "Vector" },
      content: "!bind abcdef",
    });
    expect(h.bridge.getChannelSessionId("dm-1")).toBe("abcdef12-3456");
    expect(h.sleeps.length).toBe(1);
    expect(h.sleeps[0]).toBeGreaterThanOrEqual(250);

    // !status
    await h.bridge.handleDiscordMessage({
      id: "m2",
      channel_id: "dm-1",
      author: { id: "111222333", username: "Vector" },
      content: "!status",
    });
    const statusMsg = h.calls
      .filter((c) => c.method === "POST" && c.url.endsWith("/channels/dm-1/messages"))
      .at(-1);
    expect(String(statusMsg?.body?.content)).toContain("abcdef12-3456");
    expect(String(statusMsg?.body?.content)).toContain("Active");

    // !stop
    await h.bridge.handleDiscordMessage({
      id: "m3",
      channel_id: "dm-1",
      author: { id: "111222333", username: "Vector" },
      content: "!stop",
    });
    expect(h.calls.some((c) => c.url.endsWith("/sessions/abcdef12-3456/cancel"))).toBe(true);

    // !new in a guild channel creates a thread and starts a session in a worktree
    await h.bridge.handleDiscordMessage({
      id: "m4",
      channel_id: "ch-lag",
      guild_id: "guild-1",
      author: { id: "111222333", username: "Vector" },
      content: "<@bot-1> !new Fix bug",
    });
    expect(h.bridge.getChannelSessionId("thread-1")).toBeDefined();
    const newSessionCreate = h.calls
      .filter((c) => c.url.endsWith("/sessions") && c.method === "POST")
      .at(-1);
    expect(newSessionCreate?.body?.createWorktree).toBe(true);
    expect(newSessionCreate?.body?.promptText).toBe("Fix bug");

    // Inside that thread, unmentioned messages are ignored
    const promptCountBeforeThreadChat = h.calls.filter((c) => c.url.endsWith("/prompt")).length;
    await h.bridge.handleDiscordMessage({
      id: "m4b",
      channel_id: "thread-1",
      guild_id: "guild-1",
      author: { id: "111222333", username: "Vector" },
      content: "no mention here",
    });
    expect(h.calls.filter((c) => c.url.endsWith("/prompt"))).toHaveLength(promptCountBeforeThreadChat);

    // !new inside a thread is rejected (does not create another thread)
    await h.bridge.handleDiscordMessage({
      id: "m4c",
      channel_id: "thread-1",
      guild_id: "guild-1",
      author: { id: "111222333", username: "Vector" },
      content: "<@bot-1> !new nested",
    });
    const threadRejectMsg = h.calls
      .filter((c) => c.method === "POST" && c.url.endsWith("/channels/thread-1/messages"))
      .at(-1);
    expect(String(threadRejectMsg?.body?.content)).toContain("not inside a thread");
    expect(h.bridge.getChannelSessionId("thread-2")).toBeUndefined();

    // !unbind
    await h.bridge.handleDiscordMessage({
      id: "m5",
      channel_id: "dm-1",
      author: { id: "111222333", username: "Vector" },
      content: "!unbind",
    });
    expect(h.bridge.getChannelSessionId("dm-1")).toBeUndefined();

    // Persistence verified on disk (only thread-1 remains)
    const persisted = JSON.parse(readFileSync(path.join(h.dataDir, "discord-map.json"), "utf8"));
    expect(persisted["dm-1"]).toBeUndefined();
    expect(persisted["thread-1"]).toBeDefined();

    h.bridge.stop();
  });

  test("!new inherits the bound parent conversation workspace even across restarts", async () => {
    const h = createHarness({
      initialMap: {
        "ch-misc": {
          sessionId: "sess-bound-game",
          channelName: "#misc",
          guildName: "DevServer",
          paused: false,
        },
      },
      sessions: [
        {
          id: "sess-bound-game",
          title: "Exurban Main",
          status: "idle",
          workspaceId: "ws-game",
          updatedAt: 2000,
        },
      ],
    });
    h.bridge.start();
    await Bun.sleep(10);

    const gw = h.discordSockets[0]!;
    gw.emitMessage({
      op: 0,
      s: 1,
      t: "READY",
      d: { user: { id: "bot-1", username: "LagrangeBot" }, session_id: "s1" },
    });
    gw.emitMessage({
      op: 0,
      s: 2,
      t: "GUILD_CREATE",
      d: {
        id: "guild-1",
        name: "DevServer",
        channels: [{ id: "ch-misc", type: 0, name: "misc", guild_id: "guild-1" }],
      },
    });
    await h.bridge.waitForIdle();

    await h.bridge.handleDiscordMessage({
      id: "m1",
      channel_id: "ch-misc",
      guild_id: "guild-1",
      author: { id: "111222333", username: "Vector" },
      content: "<@bot-1> !new Fix shader",
    });

    const createCall = h.calls
      .filter((c) => c.url.endsWith("/sessions") && c.method === "POST")
      .at(-1);
    expect(createCall?.body?.workspaceId).toBe("ws-game");
    expect(createCall?.body?.createWorktree).toBe(true);
    expect(createCall?.body?.promptText).toBe("Fix shader");

    h.bridge.stop();
  });

  test("pause/resume suppresses both directions and unbind detaches cleanly", async () => {
    const h = createHarness({
      throttleMs: 0,
      initialMap: {
        "ch-1": {
          sessionId: "sess-1",
          channelName: "#lagrange",
          guildName: "DevServer",
          paused: false,
        },
      },
    });
    const emitted: ChatBinding[][] = [];
    h.bridge.onBindingsChanged((b) => emitted.push(b));

    // Pause session
    expect(h.bridge.setSessionPaused("sess-1", true)).toBe(true);
    expect(h.bridge.listBindings()[0]?.paused).toBe(true);
    expect(emitted.at(-1)?.[0]?.paused).toBe(true);

    // Incoming Discord prompt is NOT forwarded while paused (even with @bot mention)
    await h.bridge.handleDiscordMessage({
      id: "m1",
      channel_id: "ch-1",
      guild_id: "guild-1",
      author: { id: "111222333", username: "Vector" },
      content: "<@bot-1> Should be ignored while paused",
    });
    expect(h.calls.some((c) => c.url.endsWith("/prompt"))).toBe(false);

    // Outgoing Lagrange output is NOT sent to Discord while paused
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "user_message", sessionId: "sess-1", text: "Desktop prompt" },
      }),
    );
    await h.bridge.waitForIdle();
    expect(h.calls.some((c) => c.url.includes("/channels/ch-1/messages"))).toBe(false);

    // Resume session -> outputs and prompts work again
    expect(h.bridge.setSessionPaused("sess-1", false)).toBe(true);
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "user_message", sessionId: "sess-1", text: "Desktop prompt after resume" },
      }),
    );
    await h.bridge.waitForIdle();
    expect(
      h.calls.some(
        (c) =>
          c.url.endsWith("/channels/ch-1/messages") &&
          String(c.body?.content).includes("Desktop prompt after resume"),
      ),
    ).toBe(true);

    // Unbind session
    expect(h.bridge.unbindSession("sess-1")).toBe(true);
    expect(h.bridge.listBindings()).toHaveLength(0);
    expect(h.bridge.unbindSession("sess-1")).toBe(false);

    h.bridge.stop();
  });
});

describe("Daemon server chat binding API & WS broadcast", () => {
  test("GET /chat/bindings, POST /sessions/:id/chat/discord/pause, DELETE /sessions/:id/chat/discord", async () => {
    const dataDir = path.join(tmpRoot, "server-discord");
    mkdirSync(dataDir, { recursive: true });

    const h = createHarness({
      initialMap: {
        "ch-42": {
          sessionId: "sess-42",
          channelName: "#general-dev",
          guildName: "HQ",
          paused: false,
        },
      },
    });

    const config = loadConfig(dataDir, { host: "127.0.0.1", port: 0, mock: true });
    const running = startDaemonServer({
      dataDir,
      config,
      token: "srv-token",
      remote: remoteModule,
      remoteOverrides: { chatBridges: [h.bridge] },
    });

    const baseUrl = `http://127.0.0.1:${running.info.port}`;
    const wsUrl = `ws://127.0.0.1:${running.info.port}/ws?token=srv-token`;
    const authHeaders = {
      Authorization: "Bearer srv-token",
      "Content-Type": "application/json",
    };

    const wsMessages: WsServerMessage[] = [];
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (e) => reject(e);
    });
    ws.onmessage = (ev) => {
      wsMessages.push(JSON.parse(String(ev.data)) as WsServerMessage);
    };

    try {
      // 1. GET /chat/bindings
      const listRes = await fetch(`${baseUrl}/chat/bindings`, { headers: authHeaders });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { bindings: ChatBinding[] };
      expect(listJson.bindings).toEqual([
        {
          platform: "discord",
          sessionId: "sess-42",
          channelId: "ch-42",
          channelName: "#general-dev",
          guildName: "HQ",
          paused: false,
        },
      ]);

      // 2. POST /sessions/:id/chat/discord/pause (pause)
      const pauseRes = await fetch(`${baseUrl}/sessions/sess-42/chat/discord/pause`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ paused: true }),
      });
      expect(pauseRes.status).toBe(200);
      const pauseJson = (await pauseRes.json()) as { bindings: ChatBinding[] };
      expect(pauseJson.bindings[0]?.paused).toBe(true);

      await Bun.sleep(30);
      const wsPauseMsg = wsMessages.find(
        (m) => m.type === "chat_bindings_updated" && m.bindings[0]?.paused === true,
      );
      expect(wsPauseMsg).toBeDefined();

      // 3. POST /sessions/:id/chat/discord/pause (resume)
      const resumeRes = await fetch(`${baseUrl}/sessions/sess-42/chat/discord/pause`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ paused: false }),
      });
      expect(resumeRes.status).toBe(200);
      const resumeJson = (await resumeRes.json()) as { bindings: ChatBinding[] };
      expect(resumeJson.bindings[0]?.paused).toBe(false);

      // 4. DELETE /sessions/:id/chat/discord (unbind)
      const unbindRes = await fetch(`${baseUrl}/sessions/sess-42/chat/discord`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(unbindRes.status).toBe(200);
      const unbindJson = (await unbindRes.json()) as { ok: boolean; bindings: ChatBinding[] };
      expect(unbindJson.ok).toBe(true);
      expect(unbindJson.bindings).toEqual([]);

      await Bun.sleep(30);
      const wsUnbindMsg = wsMessages.find(
        (m) => m.type === "chat_bindings_updated" && m.bindings.length === 0,
      );
      expect(wsUnbindMsg).toBeDefined();

      // 5. Missing binding returns 404
      const missingRes = await fetch(`${baseUrl}/sessions/sess-42/chat/discord`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(missingRes.status).toBe(404);
    } finally {
      ws.close();
      running.stop();
      h.bridge.stop();
    }
  });
});
