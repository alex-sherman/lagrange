import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ChatBinding } from "@lagrange/shared";
import {
  AsyncTaskTracker,
  ChatBindingStore,
  chunkMarkdownText,
  computeReconnectDelay,
  createStreamingTurnState,
  deliverFinalTurnChunks,
  enqueueStreamingPreviewFlush,
  formatAgentQuestions,
  isSessionNotFound,
  matchWorkspaceByChannelName,
  matchWorkspaceByQuery,
  parseBangCommand,
  scheduleTurnFlush,
  slugifyWorkspaceName,
  type WorkspaceProject,
} from "../src/chat-bridge-core";

const tmpRoot = path.resolve(import.meta.dir, "../../../.test-tmp/chat-bridge-core-suite");

beforeEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(tmpRoot, { recursive: true });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("chat-bridge-core pure helpers", () => {
  test("parseBangCommand parses command name and multiline args", () => {
    expect(parseBangCommand("!stop")).toEqual({ command: "stop", args: "" });
    expect(parseBangCommand("  !NEW   hello\nworld  ")).toEqual({
      command: "new",
      args: "hello\nworld",
    });
    expect(parseBangCommand("!project lagrange fix tests")).toEqual({
      command: "project",
      args: "lagrange fix tests",
    });
    expect(parseBangCommand("regular message")).toBeNull();
    expect(parseBangCommand("!123")).toBeNull();
  });

  test("chunkMarkdownText preserves fenced code blocks across chunks", () => {
    const code = Array.from({ length: 30 }, (_, i) => `  const line${i} = ${i};`).join("\n");
    const fenced = `\`\`\`ts\n${code}\n\`\`\``;
    const chunks = chunkMarkdownText(fenced, 220, { minLen: 50, reserve: 8, trimStart: false });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(220);
      expect((chunk.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(chunks[0]!.endsWith("\n```")).toBe(true);
    expect(chunks[1]!.startsWith("```\n")).toBe(true);
  });

  test("formatAgentQuestions formats questions and skips blank questions", () => {
    const out = formatAgentQuestions([
      { question: "Pick a target?", options: ["Alpha", "Beta"] },
      { question: "   ", options: ["Ignored"] },
      { question: "Continue?", options: [] },
    ]);
    expect(out).toBe("**Pick a target?**\n1. Alpha\n2. Beta\n\n**Continue?**");
  });

  test("workspace matching handles channel names, prefixes, slugs, and queries", () => {
    const projects: WorkspaceProject[] = [
      { id: "ws-gen", name: "General", folder: "C:\\Users\\Vector" },
      { id: "ws-lag", name: "Lagrange", folder: "C:\\Code\\lagrange" },
      { id: "ws-game", name: "Exurban Dev", folder: "C:\\Code\\exurban-dev" },
    ];

    expect(slugifyWorkspaceName("  Exurban Dev! ")).toBe("exurban-dev");
    expect(matchWorkspaceByChannelName(projects, "general")).toBeNull();
    expect(matchWorkspaceByChannelName(projects, "proj-lagrange")?.id).toBe("ws-lag");
    expect(matchWorkspaceByChannelName(projects, "project-exurban-dev")?.id).toBe("ws-game");
    expect(matchWorkspaceByQuery(projects, "ws-lag")?.id).toBe("ws-lag");
    expect(matchWorkspaceByQuery(projects, "exurban-dev")?.id).toBe("ws-game");
    expect(matchWorkspaceByQuery(projects, "lag")?.id).toBe("ws-lag");
    expect(matchWorkspaceByQuery(projects, "nonexistent")).toBeNull();
  });

  test("isSessionNotFound detects 404 and 500 session-not-found errors", () => {
    expect(isSessionNotFound(404, "")).toBe(true);
    expect(isSessionNotFound(500, '{"error":"Session not found"}')).toBe(true);
    expect(isSessionNotFound(500, "Internal error")).toBe(false);
    expect(isSessionNotFound(400, "Session not found")).toBe(false);
  });

  test("computeReconnectDelay backs off exponentially up to max", () => {
    expect(computeReconnectDelay(0, 100, 1000)).toBe(100);
    expect(computeReconnectDelay(1, 100, 1000)).toBe(200);
    expect(computeReconnectDelay(4, 100, 1000)).toBe(1000);
  });
});

describe("ChatBindingStore", () => {
  test("migrates legacy string map, persists changes, and notifies listeners", () => {
    const mapPath = path.join(tmpRoot, "bindings.json");
    writeFileSync(
      mapPath,
      JSON.stringify({
        C1: "sess-legacy",
        C2: { sessionId: "sess-2", channelName: "#dev", guildName: "Guild", paused: true },
      }),
      "utf8",
    );

    const store = new ChatBindingStore({
      platform: "discord",
      mapPath,
      log: () => {},
      defaultChannelName: (id) => `#${id}`,
      persistGuildName: true,
    });
    store.load();

    expect(store.listBindings()).toEqual([
      {
        platform: "discord",
        sessionId: "sess-legacy",
        channelId: "C1",
        channelName: "#C1",
        paused: false,
      },
      {
        platform: "discord",
        sessionId: "sess-2",
        channelId: "C2",
        channelName: "#dev",
        guildName: "Guild",
        paused: true,
      },
    ]);
    expect(store.getActiveChannelIdsForSession("sess-2")).toEqual([]);
    expect(store.getActiveChannelIdsForSession("sess-legacy")).toEqual(["C1"]);

    const snapshots: ChatBinding[][] = [];
    const unsub = store.onBindingsChanged((b) => snapshots.push(b));

    const pausedChannels: string[] = [];
    expect(store.setSessionPaused("sess-legacy", true, (ch) => pausedChannels.push(ch))).toBe(true);
    expect(pausedChannels).toEqual(["C1"]);
    expect(store.getActiveChannelIdsForSession("sess-legacy")).toEqual([]);

    const unboundChannels: string[] = [];
    expect(store.unbindSession("sess-2", (ch) => unboundChannels.push(ch))).toBe(true);
    expect(unboundChannels).toEqual(["C2"]);
    expect(snapshots).toHaveLength(2);
    unsub();

    // Reload from disk to verify persistence
    const reloaded = new ChatBindingStore({
      platform: "discord",
      mapPath,
      log: () => {},
      defaultChannelName: (id) => `#${id}`,
      persistGuildName: true,
    });
    reloaded.load();
    expect(reloaded.listBindings()).toEqual([
      {
        platform: "discord",
        sessionId: "sess-legacy",
        channelId: "C1",
        channelName: "#C1",
        paused: true,
      },
    ]);
  });
});

describe("streaming turn helpers", () => {
  test("throttles previews and falls back to sending all chunks when final edit fails", async () => {
    const tracker = new AsyncTaskTracker();
    const turn = createStreamingTurnState("ch-1", "sess-1");
    const sent: string[] = [];
    const edited: Array<{ id: string; text: string }> = [];

    turn.rawText = "Hello";
    scheduleTurnFlush(turn, 50, 10, () => {
      enqueueStreamingPreviewFlush(
        turn,
        tracker,
        () => turn.rawText,
        async (text) => {
          sent.push(text);
          return `msg-${sent.length}`;
        },
        async (id, text) => {
          edited.push({ id, text });
          return true;
        },
      );
    });
    await tracker.waitForIdle();
    expect(sent).toEqual(["Hello"]);
    expect(turn.messageId).toBe("msg-1");

    // Finalize with edit returning false and fallbackSendAllOnEditFail=true
    await deliverFinalTurnChunks(
      turn,
      ["Final part 1", "Final part 2"],
      async (text) => {
        sent.push(text);
        return `msg-${sent.length}`;
      },
      async () => false,
      true,
    );
    expect(sent).toEqual(["Hello", "Final part 1", "Final part 2"]);
  });
});
