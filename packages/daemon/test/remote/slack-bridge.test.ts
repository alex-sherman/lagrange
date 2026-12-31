import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_SLACK_MODEL, loadSlackConfig } from "../../src/remote/config";
import {
  chunkSlackText,
  markdownToMrkdwn,
  parseSlackTarget,
  SlackBridge,
  stripBotMention,
  type WebSocketLike,
} from "../../src/remote/slack-bridge";

const tmpRoot = path.resolve(import.meta.dir, "../../../../.test-tmp/slack-bridge-suite");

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

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({});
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
  workspacePath?: string;
  model?: string;
  staleSessionIds?: Set<string>;
  reactionError?: boolean;
  throttleMs?: number;
  maxChunkLength?: number;
}) {
  const dataDir = path.join(tmpRoot, `case-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dataDir, { recursive: true });

  const calls: RecordedCall[] = [];
  const slackSockets: MockWebSocket[] = [];
  const daemonSockets: MockWebSocket[] = [];
  let sessionCounter = 0;
  let msgCounter = 0;
  const staleIds = options?.staleSessionIds ?? new Set<string>();

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body =
      typeof init?.body === "string" && init.body
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    calls.push({ url, method, headers, body });

    const jsonRes = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    // Slack Web API mocks
    if (url === "https://slack.com/api/auth.test") {
      return jsonRes({ ok: true, user_id: "UBOT999" });
    }
    if (url === "https://slack.com/api/apps.connections.open") {
      return jsonRes({ ok: true, url: "wss://mock-slack.example/socket" });
    }
    if (url === "https://slack.com/api/reactions.add") {
      if (options?.reactionError) {
        return jsonRes({ ok: false, error: "missing_scope" });
      }
      return jsonRes({ ok: true });
    }
    if (url === "https://slack.com/api/chat.postMessage") {
      msgCounter += 1;
      return jsonRes({ ok: true, ts: `1700000000.000${msgCounter}` });
    }
    if (url === "https://slack.com/api/chat.update") {
      return jsonRes({ ok: true });
    }
    if (url.startsWith("https://slack.com/api/conversations.info")) {
      const ch = new URL(url).searchParams.get("channel") ?? "";
      if (ch === "D200") {
        return jsonRes({ ok: true, channel: { id: ch, is_im: true, user: "UALLOWED1" } });
      }
      return jsonRes({ ok: true, channel: { id: ch, name: ch === "C100" ? "engineering" : ch } });
    }
    if (url.startsWith("https://slack.com/api/users.info")) {
      const uid = new URL(url).searchParams.get("user") ?? "";
      return jsonRes({
        ok: true,
        user: { id: uid, profile: { display_name: uid === "UALLOWED1" ? "Alice" : uid } },
      });
    }

    // Lagrange daemon REST mocks
    if (url === "http://127.0.0.1:4555/workspaces" && method === "GET") {
      return jsonRes({
        workspaces: [
          { id: "ws-gen", name: "General", path: "C:\\Users\\Vector" },
          { id: "ws-lag", name: "Lagrange", path: "C:\\Code\\lagrange" },
        ],
      });
    }
    if (url === "http://127.0.0.1:4555/workspaces" && method === "POST") {
      return jsonRes({ workspace: { id: "ws-1", path: body?.path } }, 201);
    }
    if (url === "http://127.0.0.1:4555/sessions" && method === "GET") {
      return jsonRes({
        sessions: [
          {
            id: "sess-existing-1",
            title: "Existing Chat",
            status: "idle",
            workspaceId: "ws-lag",
            updatedAt: 1000,
          },
        ],
      });
    }
    if (url === "http://127.0.0.1:4555/sessions" && method === "POST") {
      sessionCounter += 1;
      return jsonRes({ session: { id: `sess-${sessionCounter}` } }, 201);
    }
    const getSessMatch = url.match(/^http:\/\/127\.0\.0\.1:4555\/sessions\/([^/]+)$/);
    if (getSessMatch && method === "GET") {
      const sid = decodeURIComponent(getSessMatch[1]!);
      if (sid === "sess-existing-1") {
        return jsonRes({
          session: {
            id: "sess-existing-1",
            title: "Existing Chat",
            status: "idle",
            workspaceId: "ws-lag",
            updatedAt: 1000,
          },
        });
      }
      return jsonRes({ error: "Not found" }, 404);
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
    if (url.startsWith("wss://mock-slack")) {
      slackSockets.push(ws);
    } else {
      daemonSockets.push(ws);
    }
    return ws;
  };

  const bridge = new SlackBridge({
    daemonUrl: "http://127.0.0.1:4555",
    daemonToken: "test-daemon-token",
    dataDir,
    config: {
      enabled: true,
      appToken: "xapp-test-token",
      botToken: "xoxb-test-token",
      workspacePath: options?.workspacePath,
      allowedUserIds: options?.allowedUserIds ?? ["UALLOWED1"],
      model: options?.model,
    },
    log: () => {},
    fetchImpl,
    webSocketFactory,
    throttleMs: options?.throttleMs ?? 1500,
    reconnectBaseMs: 20,
    maxChunkLength: options?.maxChunkLength ?? 3500,
  });

  return { bridge, dataDir, calls, slackSockets, daemonSockets, fetchImpl, webSocketFactory };
}

beforeEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(tmpRoot, { recursive: true });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("markdownToMrkdwn", () => {
  test("converts bold, links, headings, strikethrough while preserving code", () => {
    const md = [
      "# Heading One",
      "## **Bold Heading**",
      "Here is **bold text**, ~~strike~~, and [Lagrange](https://example.com/lagrange).",
      "Inline code `**not bold** [not link](https://x.com)` stays verbatim.",
      "```ts",
      "// **also not bold**",
      "# not a heading",
      "const link = '[a](https://b.com)';",
      "```",
    ].join("\n");

    const out = markdownToMrkdwn(md);
    expect(out).toContain("*Heading One*");
    expect(out).toContain("*Bold Heading*");
    expect(out).toContain("Here is *bold text*, ~strike~, and <https://example.com/lagrange|Lagrange>.");
    expect(out).toContain("`**not bold** [not link](https://x.com)`");
    expect(out).toContain("// **also not bold**\n# not a heading\nconst link = '[a](https://b.com)';");
  });
});

describe("chunkSlackText", () => {
  test("returns single chunk when under limit and splits cleanly when over limit", () => {
    expect(chunkSlackText("short message", 3500)).toEqual(["short message"]);

    const paraA = "A".repeat(1200);
    const paraB = "B".repeat(1200);
    const paraC = "C".repeat(1200);
    const combined = `${paraA}\n\n${paraB}\n\n${paraC}`;
    const chunks = chunkSlackText(combined, 2500);
    expect(chunks.length).toBe(2);
    expect(chunks[0]!.length).toBeLessThanOrEqual(2500);
    expect(chunks[1]!.length).toBeLessThanOrEqual(2500);
    expect(chunks[0]).toContain(paraA);
    expect(chunks[0]).toContain(paraB);
    expect(chunks[1]).toBe(paraC);
  });

  test("closes and reopens fenced code blocks across chunks", () => {
    const codeLines = Array.from({ length: 40 }, (_, i) => `console.log("line-${i}");`).join("\n");
    const fenced = `\`\`\`js\n${codeLines}\n\`\`\``;
    const chunks = chunkSlackText(fenced, 400);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]!.endsWith("\n```")).toBe(true);
    expect(chunks[1]!.startsWith("```\n")).toBe(true);
  });
});

describe("stripBotMention and parseSlackTarget", () => {
  test("strips bot mention and parses channel vs thread targets", () => {
    expect(stripBotMention("<@UBOT999> hello world", "UBOT999")).toBe("hello world");
    expect(stripBotMention("  <@UBOT999>   !new fix tests  ", "UBOT999")).toBe("!new fix tests");
    expect(parseSlackTarget("C100")).toEqual({ channel: "C100" });
    expect(parseSlackTarget("C100:1700.1")).toEqual({ channel: "C100", threadTs: "1700.1" });
  });
});

describe("SlackBridge allowlist, routing, deduplication, and commands", () => {
  test("enforces strict allowlist and ignores empty allowlist, bots, and subtypes", async () => {
    const h1 = createHarness({ allowedUserIds: ["UALLOWED1"] });
    await h1.bridge.handleSlackEvent({
      type: "message",
      channel: "D111",
      channel_type: "im",
      user: "UINTRUDER",
      text: "hello",
      ts: "1.1",
    });
    await h1.bridge.handleSlackEvent({
      type: "message",
      channel: "D111",
      channel_type: "im",
      user: "UALLOWED1",
      bot_id: "B123",
      text: "bot echo",
      ts: "1.2",
    });
    await h1.bridge.handleSlackEvent({
      type: "message",
      channel: "D111",
      channel_type: "im",
      user: "UALLOWED1",
      subtype: "message_changed",
      text: "edited",
      ts: "1.3",
    });
    expect(h1.calls.length).toBe(0);

    // Empty allowlist ignores everyone by default
    const h2 = createHarness({ allowedUserIds: [] });
    await h2.bridge.handleSlackEvent({
      type: "message",
      channel: "D111",
      channel_type: "im",
      user: "UALLOWED1",
      text: "hello",
      ts: "1.4",
    });
    expect(h2.calls.length).toBe(0);
  });

  test("routes channels via app_mention only and DMs via message.im without double-firing", async () => {
    const h = createHarness({
      allowedUserIds: ["UALLOWED1"],
      workspacePath: "C:\\Code\\project",
      reactionError: true, // Verify missing_scope errors are silently ignored
    });
    h.bridge.start();
    await Bun.sleep(10);

    // Non-mention message in channel should be ignored
    await h.bridge.handleSlackEvent({
      type: "message",
      channel: "C100",
      user: "UALLOWED1",
      text: "just chatting",
      ts: "2.1",
    });
    expect(h.calls.filter((c) => c.url.includes("/prompt")).length).toBe(0);

    // app_mention in channel strips bot mention and creates session for C100
    await h.bridge.handleSlackEvent({
      type: "app_mention",
      channel: "C100",
      user: "UALLOWED1",
      text: "<@UBOT999> check build status",
      ts: "2.2",
    });

    // DM message creates a separate session for D200
    await h.bridge.handleSlackEvent({
      type: "message",
      channel: "D200",
      channel_type: "im",
      user: "UALLOWED1",
      text: "<@UBOT999> dm hello",
      ts: "2.3",
    });

    // app_mention in DM must be skipped (no double-fire)
    await h.bridge.handleSlackEvent({
      type: "app_mention",
      channel: "D200",
      user: "UALLOWED1",
      text: "<@UBOT999> dm hello",
      ts: "2.3",
    });

    // Duplicate event.ts in DM must be deduplicated
    await h.bridge.handleSlackEvent({
      type: "message",
      channel: "D200",
      channel_type: "im",
      user: "UALLOWED1",
      text: "dm hello",
      ts: "2.3",
    });

    const promptCalls = h.calls.filter((c) => c.url.includes("/prompt"));
    expect(promptCalls.length).toBe(2);
    expect(promptCalls[0]!.body).toEqual({ text: "check build status" });
    expect(promptCalls[1]!.body).toEqual({ text: "dm hello" });

    // Workspace resolved once via POST /workspaces
    const wsCalls = h.calls.filter((c) => c.url.endsWith("/workspaces") && c.method === "POST");
    expect(wsCalls.length).toBe(1);
    expect(wsCalls[0]!.body).toEqual({ path: "C:\\Code\\project" });

    // Verify slack-map.json persisted distinct sessions for C100 and D200
    const persisted = JSON.parse(readFileSync(path.join(h.dataDir, "slack-map.json"), "utf8")) as Record<
      string,
      { sessionId: string; channelName: string }
    >;
    expect(persisted.C100).toEqual({ sessionId: "sess-1", channelName: "#engineering" });
    expect(persisted.D200).toEqual({ sessionId: "sess-2", channelName: "DM (Alice)" });

    h.bridge.stop();
  });

  test("handles !new, !new <prompt>, !stop, and stale 404 session recovery", async () => {
    const stale = new Set(["sess-stale"]);
    const h = createHarness({ staleSessionIds: stale });

    // Pre-populate stale mapping on disk before constructing a new bridge
    writeFileSync(
      path.join(h.dataDir, "slack-map.json"),
      JSON.stringify({ C300: "sess-stale" }),
      "utf8",
    );
    const bridge = new SlackBridge({
      daemonUrl: "http://127.0.0.1:4555",
      daemonToken: "test-daemon-token",
      dataDir: h.dataDir,
      config: {
        enabled: true,
        appToken: "xapp-test",
        botToken: "xoxb-test",
        allowedUserIds: ["UALLOWED1"],
      },
      log: () => {},
      fetchImpl: h.bridge["fetchImpl"],
      webSocketFactory: h.bridge["webSocketFactory"],
    });

    // Prompt hits 404 on sess-stale -> transparently creates sess-1 and retries
    await bridge.handleSlackEvent({
      type: "app_mention",
      channel: "C300",
      user: "UALLOWED1",
      text: "<@UBOT999> recover me",
      ts: "3.1",
    });
    expect(bridge.getChannelSessionId("C300")).toBe("sess-1");
    const promptUrls = h.calls.filter((c) => c.url.includes("/prompt")).map((c) => c.url);
    expect(promptUrls).toEqual([
      "http://127.0.0.1:4555/sessions/sess-stale/prompt",
      "http://127.0.0.1:4555/sessions/sess-1/prompt",
    ]);

    // !stop cancels sess-1
    await bridge.handleSlackEvent({
      type: "app_mention",
      channel: "C300",
      user: "UALLOWED1",
      text: "<@UBOT999> !stop",
      ts: "3.2",
    });
    expect(h.calls.some((c) => c.url === "http://127.0.0.1:4555/sessions/sess-1/cancel")).toBe(true);

    // !new without prompt in channel starts thread C300:3.3 with sess-2 and posts in thread
    await bridge.handleSlackEvent({
      type: "app_mention",
      channel: "C300",
      user: "UALLOWED1",
      text: "<@UBOT999> !new",
      ts: "3.3",
    });
    expect(bridge.getChannelSessionId("C300:3.3")).toBe("sess-2");
    const newThreadPost = h.calls
      .filter((c) => c.url === "https://slack.com/api/chat.postMessage")
      .at(-1);
    expect(newThreadPost?.body?.thread_ts).toBe("3.3");

    // !new with prompt in channel starts thread C300:3.4 with sess-3 in a worktree (when workspace is set)
    const hWt = createHarness({ workspacePath: "C:\\Code\\lagrange" });
    await hWt.bridge.handleSlackEvent({
      type: "app_mention",
      channel: "C100",
      user: "UALLOWED1",
      text: "<@UBOT999> !new fresh start",
      ts: "3.40",
    });
    const wtCreate = hWt.calls
      .filter((c) => c.url === "http://127.0.0.1:4555/sessions" && c.method === "POST")
      .at(-1);
    expect(wtCreate?.body?.createWorktree).toBe(true);
    expect(wtCreate?.body?.promptText).toBe("fresh start");
    hWt.bridge.stop();

    await bridge.handleSlackEvent({
      type: "app_mention",
      channel: "C300",
      user: "UALLOWED1",
      text: "<@UBOT999> !new fresh start",
      ts: "3.4",
    });
    expect(bridge.getChannelSessionId("C300:3.4")).toBe("sess-3");
    const lastPrompt = h.calls.filter((c) => c.url.includes("/prompt")).at(-1);
    expect(lastPrompt?.url).toBe("http://127.0.0.1:4555/sessions/sess-3/prompt");
    expect(lastPrompt?.body).toEqual({ text: "fresh start" });

    // !new inside a Slack thread is rejected (does not create sess-4)
    await bridge.handleSlackEvent({
      type: "app_mention",
      channel: "C300",
      user: "UALLOWED1",
      text: "<@UBOT999> !new nested",
      ts: "3.5",
      thread_ts: "3.4",
    });
    expect(bridge.getChannelSessionId("C300:3.5")).toBeUndefined();
    const rejectPost = h.calls
      .filter((c) => c.url === "https://slack.com/api/chat.postMessage")
      .at(-1);
    expect(rejectPost?.body?.thread_ts).toBe("3.4");
    expect(String(rejectPost?.body?.text)).toContain("not inside a thread");

    // !bind, !status, !help, !unbind work in Slack DM
    await bridge.handleSlackEvent({
      type: "message",
      channel: "D400",
      channel_type: "im",
      user: "UALLOWED1",
      text: "!bind sess-existing",
      ts: "3.6",
    });
    expect(bridge.getChannelSessionId("D400")).toBe("sess-existing-1");

    await bridge.handleSlackEvent({
      type: "message",
      channel: "D400",
      channel_type: "im",
      user: "UALLOWED1",
      text: "!status",
      ts: "3.7",
    });
    const statusPost = h.calls
      .filter((c) => c.url === "https://slack.com/api/chat.postMessage")
      .at(-1);
    expect(String(statusPost?.body?.text)).toContain("sess-existing-1");

    await bridge.handleSlackEvent({
      type: "message",
      channel: "D400",
      channel_type: "im",
      user: "UALLOWED1",
      text: "!unbind",
      ts: "3.8",
    });
    expect(bridge.getChannelSessionId("D400")).toBeUndefined();

    // !new in a channel bound to an existing session inherits that session's workspace
    await bridge.handleSlackEvent({
      type: "app_mention",
      channel: "C100",
      user: "UALLOWED1",
      text: "<@UBOT999> !bind sess-existing",
      ts: "3.9",
    });
    expect(bridge.getChannelSessionId("C100")).toBe("sess-existing-1");

    await bridge.handleSlackEvent({
      type: "app_mention",
      channel: "C100",
      user: "UALLOWED1",
      text: "<@UBOT999> !new Inherit workspace task",
      ts: "3.10",
    });
    const inheritedCreate = h.calls
      .filter((c) => c.url === "http://127.0.0.1:4555/sessions" && c.method === "POST")
      .at(-1);
    expect(inheritedCreate?.body?.workspaceId).toBe("ws-lag");
    expect(inheritedCreate?.body?.createWorktree).toBe(true);
    expect(inheritedCreate?.body?.promptText).toBe("Inherit workspace task");

    bridge.stop();
  });

  test("acknowledges Socket Mode envelopes, streams throttled updates, and chunks final output without threads", async () => {
    const h = createHarness({
      throttleMs: 5000,
      maxChunkLength: 150,
    });
    h.bridge.start();
    await Bun.sleep(10);

    const slackWs = h.slackSockets[0]!;
    const daemonWs = h.daemonSockets[0]!;
    expect(slackWs).toBeDefined();
    expect(daemonWs).toBeDefined();

    // Deliver an app_mention via Socket Mode envelope
    slackWs.emitMessage({
      envelope_id: "env-42",
      type: "events_api",
      payload: {
        event: {
          type: "app_mention",
          channel: "C500",
          user: "UALLOWED1",
          text: "<@UBOT999> write a report",
          ts: "4.1",
        },
      },
    });
    await Bun.sleep(10);

    // Envelope must be acknowledged
    expect(slackWs.sent.map((s) => JSON.parse(s))).toContainEqual({ envelope_id: "env-42" });

    const sessionId = h.bridge.getChannelSessionId("C500")!;
    expect(sessionId).toBe("sess-1");

    // Stream tool activity first and let the initial Slack message post
    daemonWs.emitMessage({
      type: "session_event",
      event: { type: "tool_call", sessionId, title: "Read files" },
    });
    await h.bridge.waitForIdle();

    // Stream multiple chunks + turn_end from Lagrange /ws
    daemonWs.emitMessage({
      type: "session_event",
      event: {
        type: "agent_message_chunk",
        sessionId,
        text: "# Report\n\nHere is **part one** " + "x".repeat(120) + "\n\n",
      },
    });
    daemonWs.emitMessage({
      type: "session_event",
      event: {
        type: "agent_message_chunk",
        sessionId,
        text: "And [part two](https://example.com) " + "y".repeat(120),
      },
    });
    daemonWs.emitMessage({
      type: "session_event",
      event: { type: "turn_end", sessionId, stopReason: "end_turn" },
    });

    await h.bridge.waitForIdle();

    const posts = h.calls.filter((c) => c.url === "https://slack.com/api/chat.postMessage");
    const updates = h.calls.filter((c) => c.url === "https://slack.com/api/chat.update");

    // First post was the streaming message, then updated with chunk 1, then follow-up posts for remaining chunks
    expect(posts.length).toBeGreaterThanOrEqual(2);
    expect(updates.length).toBeGreaterThanOrEqual(1);

    // No postMessage call should ever include thread_ts
    for (const post of posts) {
      expect(post.body?.thread_ts).toBeUndefined();
      expect(post.body?.channel).toBe("C500");
    }

    // Verify Markdown->mrkdwn conversion appeared in final output
    const combinedFinal = [
      String(updates.at(-1)?.body?.text ?? ""),
      ...posts.slice(1).map((p) => String(p.body?.text ?? "")),
    ].join("\n");
    expect(combinedFinal).toContain("*Report*");
    expect(combinedFinal).toContain("*part one*");
    expect(combinedFinal).toContain("<https://example.com|part two>");

    // Verify Socket Mode disconnect triggers reconnect
    slackWs.emitMessage({ type: "disconnect" });
    expect(slackWs.closed).toBe(true);
    await Bun.sleep(50);
    expect(h.slackSockets.length).toBeGreaterThanOrEqual(2);

    h.bridge.stop();
  });

  test("passes default and configured model in initialConfig when creating sessions", async () => {
    const defaultHarness = createHarness();
    await defaultHarness.bridge.start();
    await defaultHarness.bridge.handleSlackEvent({
      type: "message",
      user: "UALLOWED1",
      channel: "DMODEL1",
      channel_type: "im",
      text: "hello",
      ts: "1700000100.0001",
    });
    const defaultCreate = defaultHarness.calls.find(
      (c) => c.url === "http://127.0.0.1:4555/sessions" && c.method === "POST",
    );
    expect(defaultCreate?.body?.initialConfig).toEqual({ model: DEFAULT_SLACK_MODEL });
    defaultHarness.bridge.stop();

    const customHarness = createHarness({ model: "gemini-4-neon" });
    await customHarness.bridge.start();
    await customHarness.bridge.handleSlackEvent({
      type: "message",
      user: "UALLOWED1",
      channel: "DMODEL2",
      channel_type: "im",
      text: "hello custom",
      ts: "1700000100.0002",
    });
    const customCreate = customHarness.calls.find(
      (c) => c.url === "http://127.0.0.1:4555/sessions" && c.method === "POST",
    );
    expect(customCreate?.body?.initialConfig).toEqual({ model: "gemini-4-neon" });
    customHarness.bridge.stop();
  });

  test("resolves explicit locked channel and user DM titles when creating sessions", async () => {
    const h = createHarness();
    h.bridge.start();
    await Bun.sleep(10);

    // Channel mention -> #engineering with lockTitle: true
    await h.bridge.handleSlackEvent({
      type: "app_mention",
      user: "UALLOWED1",
      channel: "C100",
      text: "<@UBOT999> hello team",
      ts: "100.1",
    });

    // User DM -> DM (Alice) with lockTitle: true
    await h.bridge.handleSlackEvent({
      type: "message",
      user: "UALLOWED1",
      channel: "D200",
      channel_type: "im",
      text: "hello dm",
      ts: "100.2",
    });

    const creates = h.calls.filter(
      (c) => c.url === "http://127.0.0.1:4555/sessions" && c.method === "POST",
    );
    expect(creates).toHaveLength(2);
    expect(creates[0]?.body?.title).toBe("#engineering");
    expect(creates[0]?.body?.lockTitle).toBe(true);
    expect(creates[1]?.body?.title).toBe("DM (Alice)");
    expect(creates[1]?.body?.lockTitle).toBe(true);

    // Bindings include platform, resolved channelName, and support pause/resume/unbind
    expect(h.bridge.listBindings()).toEqual([
      {
        platform: "slack",
        sessionId: "sess-1",
        channelId: "C100",
        channelName: "#engineering",
        paused: false,
      },
      {
        platform: "slack",
        sessionId: "sess-2",
        channelId: "D200",
        channelName: "DM (Alice)",
        paused: false,
      },
    ]);

    expect(h.bridge.setSessionPaused("sess-1", true)).toBe(true);
    const promptCountBefore = h.calls.filter((c) => c.url.endsWith("/prompt")).length;
    await h.bridge.handleSlackEvent({
      type: "app_mention",
      user: "UALLOWED1",
      channel: "C100",
      text: "<@UBOT999> ignored while paused",
      ts: "100.3",
    });
    expect(h.calls.filter((c) => c.url.endsWith("/prompt")).length).toBe(promptCountBefore);

    expect(h.bridge.setSessionPaused("sess-1", false)).toBe(true);
    expect(h.bridge.unbindSession("sess-1")).toBe(true);
    expect(h.bridge.getChannelSessionId("C100")).toBeUndefined();
    expect(h.bridge.listBindings()).toHaveLength(1);
    h.bridge.stop();
  });

  test("mirrors Lagrange-originated prompts and model responses to Slack while suppressing own echo and paused channels", async () => {
    const h = createHarness({ throttleMs: 0 });
    h.bridge.start();
    await Bun.sleep(10);

    // Establish binding for C100 via Slack prompt
    await h.bridge.handleSlackEvent({
      type: "app_mention",
      user: "UALLOWED1",
      channel: "C100",
      text: "<@UBOT999> ping from slack",
      ts: "200.1",
    });
    const sessionId = h.bridge.getChannelSessionId("C100")!;
    expect(sessionId).toBe("sess-1");

    // Slack-originated user_message is NOT echoed back to Slack
    const postsBeforeOwnEcho = h.calls.filter(
      (c) => c.url === "https://slack.com/api/chat.postMessage",
    ).length;
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "user_message", sessionId, text: "ping from slack" },
      }),
    );
    await h.bridge.waitForIdle();
    expect(
      h.calls.filter((c) => c.url === "https://slack.com/api/chat.postMessage").length,
    ).toBe(postsBeforeOwnEcho);

    // Finish the Slack-originated turn
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "agent_message_chunk", sessionId, text: "pong" },
      }),
    );
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "turn_end", sessionId, stopReason: "end_turn" },
      }),
    );
    await h.bridge.waitForIdle();

    // Now simulate a local Lagrange prompt + model response on the same bound session
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "user_message", sessionId, text: "Written locally in Lagrange" },
      }),
    );
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "turn_start", sessionId },
      }),
    );
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "agent_message_chunk", sessionId, text: "Here is the **local** reply." },
      }),
    );
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "turn_end", sessionId, stopReason: "end_turn" },
      }),
    );
    await h.bridge.waitForIdle();

    const postTexts = h.calls
      .filter((c) => c.url === "https://slack.com/api/chat.postMessage")
      .map((c) => String(c.body?.text ?? ""));
    expect(postTexts).toContain("💬 *Prompt (Lagrange):*\n> Written locally in Lagrange");
    expect(postTexts).toContain("Here is the *local* reply.");

    // Pausing suppresses local prompt & response forwarding
    expect(h.bridge.setSessionPaused(sessionId, true)).toBe(true);
    const postsBeforePaused = h.calls.filter(
      (c) => c.url === "https://slack.com/api/chat.postMessage",
    ).length;
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "user_message", sessionId, text: "Should not forward while paused" },
      }),
    );
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "agent_message_chunk", sessionId, text: "Hidden reply" },
      }),
    );
    h.bridge.handleDaemonWsRaw(
      JSON.stringify({
        type: "session_event",
        event: { type: "turn_end", sessionId, stopReason: "end_turn" },
      }),
    );
    await h.bridge.waitForIdle();
    expect(
      h.calls.filter((c) => c.url === "https://slack.com/api/chat.postMessage").length,
    ).toBe(postsBeforePaused);

    h.bridge.stop();
  });
});

describe("loadSlackConfig support", () => {
  test("defaults slack to undefined when unconfigured and loads config + env overrides", () => {
    const dir = path.join(tmpRoot, "cfg-test");
    mkdirSync(dir, { recursive: true });

    const prevApp = process.env.LAGRANGE_SLACK_APP_TOKEN;
    const prevBot = process.env.LAGRANGE_SLACK_BOT_TOKEN;
    const prevModel = process.env.LAGRANGE_SLACK_MODEL;
    delete process.env.LAGRANGE_SLACK_APP_TOKEN;
    delete process.env.LAGRANGE_SLACK_BOT_TOKEN;
    delete process.env.LAGRANGE_SLACK_MODEL;

    try {
      expect(loadSlackConfig(dir)).toBeUndefined();

      writeFileSync(
        path.join(dir, "config.json"),
        JSON.stringify({
          slack: {
            enabled: true,
            appToken: "xapp-file",
            botToken: "xoxb-file",
            workspacePath: "C:\\Code\\lagrange",
            allowedUserIds: ["U123"],
          },
        }),
        "utf8",
      );

      expect(loadSlackConfig(dir)).toEqual({
        enabled: true,
        appToken: "xapp-file",
        botToken: "xoxb-file",
        workspacePath: "C:\\Code\\lagrange",
        allowedUserIds: ["U123"],
        model: DEFAULT_SLACK_MODEL,
      });

      writeFileSync(
        path.join(dir, "config.json"),
        JSON.stringify({
          slack: {
            enabled: true,
            appToken: "xapp-file",
            botToken: "xoxb-file",
            workspacePath: "C:\\Code\\lagrange",
            allowedUserIds: ["U123"],
            model: "gemini-4-carbon",
          },
        }),
        "utf8",
      );
      expect(loadSlackConfig(dir)?.model).toBe("gemini-4-carbon");

      process.env.LAGRANGE_SLACK_APP_TOKEN = "xapp-env";
      process.env.LAGRANGE_SLACK_BOT_TOKEN = "xoxb-env";
      process.env.LAGRANGE_SLACK_MODEL = "gemini-4-neon";
      const envCfg = loadSlackConfig(dir);
      expect(envCfg?.appToken).toBe("xapp-env");
      expect(envCfg?.botToken).toBe("xoxb-env");
      expect(envCfg?.model).toBe("gemini-4-neon");
    } finally {
      if (prevApp !== undefined) {
        process.env.LAGRANGE_SLACK_APP_TOKEN = prevApp;
      } else {
        delete process.env.LAGRANGE_SLACK_APP_TOKEN;
      }
      if (prevBot !== undefined) {
        process.env.LAGRANGE_SLACK_BOT_TOKEN = prevBot;
      } else {
        delete process.env.LAGRANGE_SLACK_BOT_TOKEN;
      }
      if (prevModel !== undefined) {
        process.env.LAGRANGE_SLACK_MODEL = prevModel;
      } else {
        delete process.env.LAGRANGE_SLACK_MODEL;
      }
    }
  });

  test("refreshes stale channel and DM names on startup using conversations.info and users.info", async () => {
    const harness = createHarness();
    writeFileSync(
      path.join(harness.dataDir, "slack-map.json"),
      JSON.stringify({
        C100: { sessionId: "sess-1", channelName: "#old-name", paused: false },
        D200: { sessionId: "sess-2", channelName: "DM (D200)", paused: false },
        "C100:1700000000.123": {
          sessionId: "sess-3",
          channelName: "Thread: Keep me",
          paused: false,
        },
      }),
      "utf8",
    );

    const bridge = new SlackBridge({
      daemonUrl: "http://127.0.0.1:4555",
      daemonToken: "test-token",
      dataDir: harness.dataDir,
      config: {
        enabled: true,
        appToken: "xapp-test",
        botToken: "xoxb-test",
        allowedUserIds: ["UALLOWED1"],
        model: DEFAULT_SLACK_MODEL,
      },
      fetchImpl: harness.fetchImpl,
      webSocketFactory: harness.webSocketFactory,
      log: () => {},
    });

    const changed = new Promise<void>((resolve) => {
      bridge.onBindingsChanged((bindings) => {
        const c100 = bindings.find((b) => b.channelId === "C100");
        const d200 = bindings.find((b) => b.channelId === "D200");
        if (c100?.channelName === "#engineering" && d200?.channelName === "DM (Alice)") {
          resolve();
        }
      });
    });

    bridge.start();
    try {
      await changed;
      const saved = JSON.parse(
        readFileSync(path.join(harness.dataDir, "slack-map.json"), "utf8"),
      ) as Record<string, { channelName: string }>;
      expect(saved.C100?.channelName).toBe("#engineering");
      expect(saved.D200?.channelName).toBe("DM (Alice)");
      expect(saved["C100:1700000000.123"]?.channelName).toBe("Thread: Keep me");
    } finally {
      bridge.stop();
    }
  });
});
