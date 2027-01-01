import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ConfigOption, SessionEvent, WsServerMessage } from "@lagrange/shared";
import type { AcpClientCallbacks, AcpSessionHandle } from "../src/acp-client";
import {
  applyTranscriptModelToConfigOptions,
  extractLastModelFromTranscript,
  parseTranscriptModel,
} from "../src/antigravity-transcript";
import { loadConfig } from "../src/config";
import { createWorkspaceWorktree } from "../src/git";
import { startDaemonServer, type RunningDaemon } from "../src/server";
import {
  readAntigravityProjects,
  updateAntigravityProjectFolders,
} from "../src/antigravity-index";
import { copySessionArtifacts, SessionManager } from "../src/session-manager";
import { Store } from "../src/store";

const tmpRoot = path.resolve(import.meta.dir, "../../../.test-tmp/daemon-suite");

describe("daemon HTTP + WebSocket + mock ACP", () => {
  let daemon: RunningDaemon;
  let baseUrl: string;
  let token: string;

  beforeAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
    mkdirSync(tmpRoot, { recursive: true });
    const cfg = loadConfig(tmpRoot, { host: "127.0.0.1", port: 0, mock: true });
    daemon = startDaemonServer({ dataDir: tmpRoot, config: cfg });
    baseUrl = `http://${daemon.info.host}:${daemon.info.port}`;
    token = daemon.info.token;
  });

  afterAll(() => {
    daemon.stop();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const api = async <T>(p: string, init?: RequestInit): Promise<T> => {
    const res = await fetch(`${baseUrl}${p}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  };

  test("rejects unauthorized requests", async () => {
    const res = await fetch(`${baseUrl}/workspaces`);
    expect(res.status).toBe(401);
  });

  test("streams mock ACP events over WebSocket and replays missed seqs", async () => {
    const { workspace } = await api<{ workspace: { id: string } }>("/workspaces", {
      method: "POST",
      body: JSON.stringify({ path: tmpRoot, name: "test-ws" }),
    });
    const { session } = await api<{ session: { id: string } }>("/sessions", {
      method: "POST",
      body: JSON.stringify({ workspaceId: workspace.id }),
    });

    const received: SessionEvent[] = [];
    const ws = new WebSocket(`ws://${daemon.info.host}:${daemon.info.port}/ws?token=${token}`);

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "subscribe_session", sessionId: session.id, sinceSeq: 0 }));
        resolve();
      };
      ws.onerror = reject;
    });

    const doneTurn = new Promise<void>((resolve) => {
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as WsServerMessage;
        if (msg.type === "session_event" && msg.event.sessionId === session.id) {
          received.push(msg.event);
          if (msg.event.type === "turn_end") resolve();
        }
      };
    });

    await api(`/sessions/${session.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: "hello lagrange" }),
    });

    await doneTurn;
    ws.close();

    const types = received.map((e) => e.type);
    expect(types).toContain("user_message");
    expect(types).toContain("tool_call");
    expect(types).toContain("tool_call_update");
    expect(types).toContain("agent_message_chunk");
    expect(types).toContain("turn_end");

    // Verify replay via REST ?since=seq
    const firstSeq = received[0]!.seq;
    const { events: replayed } = await api<{ events: SessionEvent[] }>(
      `/sessions/${session.id}/events?since=${firstSeq}`,
    );
    expect(replayed.length).toBe(received.length - 1);
    expect(replayed[0]!.seq).toBeGreaterThan(firstSeq);
  });

  test("archives and unarchives a session while keeping it listed", async () => {
    const { workspace } = await api<{ workspace: { id: string } }>("/workspaces", {
      method: "POST",
      body: JSON.stringify({ path: tmpRoot, name: "test-ws" }),
    });
    const { session } = await api<{ session: { id: string; archived: boolean } }>("/sessions", {
      method: "POST",
      body: JSON.stringify({ workspaceId: workspace.id, title: "Archive me" }),
    });
    expect(session.archived).toBe(false);

    const { session: archived } = await api<{ session: { id: string; archived: boolean; unread: boolean } }>(
      `/sessions/${session.id}/archive`,
      { method: "POST", body: JSON.stringify({ archived: true }) },
    );
    expect(archived.archived).toBe(true);
    expect(archived.unread).toBe(false);

    const { sessions } = await api<{ sessions: Array<{ id: string; archived: boolean }> }>("/sessions");
    const found = sessions.find((s) => s.id === session.id);
    expect(found).toBeDefined();
    expect(found!.archived).toBe(true);

    const { session: unarchived } = await api<{ session: { id: string; archived: boolean } }>(
      `/sessions/${session.id}/archive`,
      { method: "POST", body: JSON.stringify({ archived: false }) },
    );
    expect(unarchived.archived).toBe(false);
  });

  test("paginates transcript events from the tail via WS limit and REST before cursor", async () => {
    const { workspace } = await api<{ workspace: { id: string } }>("/workspaces", {
      method: "POST",
      body: JSON.stringify({ path: tmpRoot, name: "test-ws" }),
    });
    const { session } = await api<{ session: { id: string } }>("/sessions", {
      method: "POST",
      body: JSON.stringify({ workspaceId: workspace.id }),
    });

    const runTurn = async (promptText: string) => {
      const ws = new WebSocket(`ws://${daemon.info.host}:${daemon.info.port}/ws?token=${token}`);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "subscribe_session", sessionId: session.id, sinceSeq: 0 }));
          resolve();
        };
        ws.onerror = reject;
      });
      const done = new Promise<void>((resolve) => {
        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as WsServerMessage;
          if (msg.type === "session_event" && msg.event.type === "turn_end") {
            resolve();
          }
        };
      });
      await api(`/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ text: promptText }),
      });
      await done;
      ws.close();
    };

    // Create 3 turns (6 visible messages: 3 user + 3 multi-chunk assistant replies)
    await runTurn("turn one");
    await runTurn("turn two");
    await runTurn("turn three");

    // Subscribe with limit=2: should receive only the latest turn (user + all chunks of assistant reply)
    const ws = new WebSocket(`ws://${daemon.info.host}:${daemon.info.port}/ws?token=${token}`);
    const initialMsg = await new Promise<Extract<WsServerMessage, { type: "session_events" }>>(
      (resolve, reject) => {
        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              type: "subscribe_session",
              sessionId: session.id,
              sinceSeq: 0,
              limit: 2,
            }),
          );
        };
        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as WsServerMessage;
          if (msg.type === "session_events") {
            resolve(msg);
          }
        };
        ws.onerror = reject;
      },
    );
    ws.close();

    expect(initialMsg.replace).toBe(true);
    expect(initialMsg.hasMore).toBe(true);
    expect(initialMsg.events[0]!.type).toBe("user_message");
    if (initialMsg.events[0]!.type === "user_message") {
      expect(initialMsg.events[0]!.text).toBe("turn three");
    }
    expect(
      initialMsg.events.every(
        (e) =>
          e.type === "user_message" ||
          e.type === "agent_message_chunk" ||
          e.type === "tool_call" ||
          e.type === "tool_call_update",
      ),
    ).toBe(true);
    expect(initialMsg.events.some((e) => e.type === "tool_call")).toBe(true);

    // Fetch previous 2 messages via REST ?before=<oldestSeq>&limit=2
    const page2 = await api<{ events: SessionEvent[]; hasMore: boolean }>(
      `/sessions/${session.id}/events?before=${initialMsg.events[0]!.seq}&limit=2`,
    );
    expect(page2.hasMore).toBe(true);
    expect(page2.events[0]!.type).toBe("user_message");
    if (page2.events[0]!.type === "user_message") {
      expect(page2.events[0]!.text).toBe("turn two");
    }
    expect(page2.events[page2.events.length - 1]!.seq).toBeLessThan(initialMsg.events[0]!.seq);

    // Fetch oldest 2 messages: should exhaust history with hasMore=false
    const page3 = await api<{ events: SessionEvent[]; hasMore: boolean }>(
      `/sessions/${session.id}/events?before=${page2.events[0]!.seq}&limit=2`,
    );
    expect(page3.hasMore).toBe(false);
    expect(page3.events[0]!.type).toBe("user_message");
    if (page3.events[0]!.type === "user_message") {
      expect(page3.events[0]!.text).toBe("turn one");
    }
    expect(page3.events[page3.events.length - 1]!.seq).toBeLessThan(page2.events[0]!.seq);
  });

  test("renames, deletes, and creates sessions in General workspace when workspaceId is null", async () => {
    const { session } = await api<{ session: { id: string; workspaceId: string; title: string } }>(
      "/sessions",
      {
        method: "POST",
        body: JSON.stringify({ workspaceId: null, title: "Draft prompt" }),
      },
    );
    expect(session.title).toBe("Draft prompt");

    const { workspaces } = await api<{ workspaces: Array<{ id: string; name: string }> }>("/workspaces");
    const ws = workspaces.find((w) => w.id === session.workspaceId);
    expect(ws?.name).toBe("General");

    const { session: renamed } = await api<{ session: { id: string; title: string } }>(
      `/sessions/${session.id}/rename`,
      { method: "POST", body: JSON.stringify({ title: "Custom Name" }) },
    );
    expect(renamed.title).toBe("Custom Name");

    await api(`/sessions/${session.id}`, { method: "DELETE" });
    const { sessions } = await api<{ sessions: Array<{ id: string }> }>("/sessions");
    expect(sessions.some((s) => s.id === session.id)).toBe(false);
  });

  test("importSession preserves an existing worktree cwd instead of overwriting with main repo path", () => {
    const store = new Store(path.join(tmpRoot, "worktree-cwd-test.sqlite"));
    try {
      const mainPath = path.join(tmpRoot, "repo-main");
      const wtPath = path.join(tmpRoot, "repo-wt");
      const ws = store.upsertWorkspace(mainPath, "repo-main");
      const created = store.createSession(ws.id, "Worktree Task", wtPath);
      store.updateSession(created.id, { acpSessionId: "acp-wt-1" });

      const synced = store.importSession(ws.id, "acp-wt-1", "Worktree Task", Date.now(), false, mainPath);
      expect(synced.id).toBe(created.id);
      expect(synced.cwd).toBe(path.resolve(wtPath));
    } finally {
      store.close();
    }
  });

  test("importSession preserves existing workspace when syncing outside-of-project conversations", () => {
    const store = new Store(path.join(tmpRoot, "preserve-ws-test.sqlite"));
    try {
      const projectWs = store.upsertWorkspace(path.join(tmpRoot, "proj-a"), "proj-a");
      const generalWs = store.upsertWorkspace(path.join(tmpRoot, "general"), "General");
      const created = store.createSession(projectWs.id, "Lagrange Chat");
      store.updateSession(created.id, { acpSessionId: "acp-outside-1" });

      const preserved = store.importSession(
        generalWs.id,
        "acp-outside-1",
        "Lagrange Chat",
        Date.now(),
        false,
        null,
        true,
      );
      expect(preserved.workspaceId).toBe(projectWs.id);

      const moved = store.importSession(
        generalWs.id,
        "acp-outside-1",
        "Lagrange Chat",
        Date.now(),
        false,
        null,
        false,
      );
      expect(moved.workspaceId).toBe(generalWs.id);
    } finally {
      store.close();
    }
  });
});

describe("SessionManager LRU & idle handle reaper", () => {
  interface FakeHandle extends AcpSessionHandle {
    closed: boolean;
    promptCount: number;
    resumeAcpSessionId: string | null;
  }

  function createHarness(opts?: {
    idleTimeoutMs?: number;
    reapIntervalMs?: number;
    onPrompt?: (
      sessionId: string,
      handle: FakeHandle,
      callbacks: AcpClientCallbacks,
    ) => Promise<{ stopReason?: string }>;
  }) {
    const dir = path.join(tmpRoot, `reaper-${crypto.randomUUID().slice(0, 8)}`);
    mkdirSync(dir, { recursive: true });
    const store = new Store(path.join(dir, "lagrange.sqlite"));
    const cfg = loadConfig(dir, { host: "127.0.0.1", port: 0, mock: true });
    let clock = 1_000_000;
    const handlesBySession = new Map<string, FakeHandle[]>();
    const turnEnds = new Map<string, Array<() => void>>();

    const manager = new SessionManager(
      store,
      cfg,
      (msg) => {
        if (msg.type === "session_event" && msg.event.type === "turn_end") {
          const waiters = turnEnds.get(msg.event.sessionId);
          if (waiters && waiters.length > 0) {
            waiters.shift()!();
          }
        }
      },
      undefined,
      {
        maxIdleHandles: 1,
        idleTimeoutMs: opts?.idleTimeoutMs ?? 20 * 60_000,
        reapIntervalMs: opts?.reapIntervalMs ?? 0,
        now: () => clock,
        createHandle: ({ sessionId, resumeAcpSessionId, callbacks }) => {
          const list = handlesBySession.get(sessionId) ?? [];
          const handle: FakeHandle = {
            acpSessionId: resumeAcpSessionId ?? `acp-${sessionId}-${list.length + 1}`,
            configOptions: [],
            closed: false,
            promptCount: 0,
            resumeAcpSessionId,
            async prompt() {
              handle.promptCount++;
              if (opts?.onPrompt) {
                return opts.onPrompt(sessionId, handle, callbacks);
              }
              return { stopReason: "end_turn" };
            },
            async cancel() {},
            async setConfigOption() {
              return [];
            },
            close() {
              handle.closed = true;
            },
          };
          list.push(handle);
          handlesBySession.set(sessionId, list);
          return handle;
        },
      },
    );

    const ws = store.upsertWorkspace(dir, "reaper-ws");

    const waitForTurnEnd = (sessionId: string) =>
      new Promise<void>((resolve) => {
        const list = turnEnds.get(sessionId) ?? [];
        list.push(resolve);
        turnEnds.set(sessionId, list);
      });

    const runPromptAndWait = async (sessionId: string, text: string) => {
      const done = waitForTurnEnd(sessionId);
      await manager.sendPrompt(sessionId, { text });
      await done;
      // Let runTurn's finally block finish updating running=false & reaping
      await Promise.resolve();
    };

    return {
      dir,
      store,
      ws,
      manager,
      handlesBySession,
      waitForTurnEnd,
      runPromptAndWait,
      advanceClock: (ms: number) => {
        clock += ms;
      },
      cleanup: () => {
        manager.closeAll();
        store.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  test("evicts older idle handles immediately (cap = 1) and transparently re-opens on next prompt", async () => {
    const h = createHarness();
    try {
      const sA = h.manager.createSession(h.ws.id, "Session A");
      const sB = h.manager.createSession(h.ws.id, "Session B");

      // Turn on A: A is warm
      await h.runPromptAndWait(sA.id, "hello A");
      expect(h.manager.hasLiveHandle(sA.id)).toBe(true);
      expect(h.handlesBySession.get(sA.id)?.length).toBe(1);
      const handleA1 = h.handlesBySession.get(sA.id)![0]!;
      expect(handleA1.closed).toBe(false);

      // Turn on B: once B becomes idle, A is evicted while B stays warm
      h.advanceClock(1_000);
      await h.runPromptAndWait(sB.id, "hello B");
      expect(handleA1.closed).toBe(true);
      expect(h.manager.hasLiveHandle(sA.id)).toBe(false);
      expect(h.manager.hasLiveHandle(sB.id)).toBe(true);
      const handleB1 = h.handlesBySession.get(sB.id)![0]!;
      expect(handleB1.closed).toBe(false);

      // Second turn on B reuses B's warm handle (0ms cold-start, no new spawn)
      h.advanceClock(1_000);
      await h.runPromptAndWait(sB.id, "follow-up B");
      expect(h.handlesBySession.get(sB.id)?.length).toBe(1);
      expect(handleB1.promptCount).toBe(2);

      // Next prompt on evicted A transparently re-opens with persisted acpSessionId and evicts B
      h.advanceClock(1_000);
      await h.runPromptAndWait(sA.id, "back to A");
      expect(handleB1.closed).toBe(true);
      expect(h.manager.hasLiveHandle(sB.id)).toBe(false);
      expect(h.manager.hasLiveHandle(sA.id)).toBe(true);
      expect(h.handlesBySession.get(sA.id)?.length).toBe(2);
      const handleA2 = h.handlesBySession.get(sA.id)![1]!;
      expect(handleA2.resumeAcpSessionId).toBe(handleA1.acpSessionId);
      expect(handleA2.closed).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test("protects running and pendingApproval sessions from LRU and idle-timeout eviction", async () => {
    let releaseRunningA!: () => void;
    let approvalRequested!: () => void;
    const approvalPromise = new Promise<void>((resolve) => {
      approvalRequested = resolve;
    });

    const h = createHarness({
      idleTimeoutMs: 20 * 60_000,
      onPrompt: async (sessionId, _handle, callbacks) => {
        if (sessionId === sA.id) {
          await new Promise<void>((resolve) => {
            releaseRunningA = resolve;
          });
          return { stopReason: "end_turn" };
        }
        if (sessionId === sApproval.id) {
          const perm = callbacks.onPermissionRequest({
            requestId: "req-1",
            title: "Run tool",
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          });
          approvalRequested();
          await perm;
          return { stopReason: "end_turn" };
        }
        return { stopReason: "end_turn" };
      },
    });

    const sA = h.manager.createSession(h.ws.id, "Running A");
    const sApproval = h.manager.createSession(h.ws.id, "Approval B");
    const sIdle1 = h.manager.createSession(h.ws.id, "Idle 1");
    const sIdle2 = h.manager.createSession(h.ws.id, "Idle 2");

    try {
      // Start long-running turn on sA and permission-blocked turn on sApproval
      const doneA = h.waitForTurnEnd(sA.id);
      await h.manager.sendPrompt(sA.id, { text: "long task" });
      const doneApproval = h.waitForTurnEnd(sApproval.id);
      await h.manager.sendPrompt(sApproval.id, { text: "needs approval" });
      await approvalPromise;

      // Complete turns on two other sessions: sIdle1 gets evicted by sIdle2,
      // while sA (running) and sApproval (pendingApproval) remain alive.
      await h.runPromptAndWait(sIdle1.id, "quick 1");
      h.advanceClock(1_000);
      await h.runPromptAndWait(sIdle2.id, "quick 2");

      expect(h.manager.hasLiveHandle(sA.id)).toBe(true);
      expect(h.manager.hasLiveHandle(sApproval.id)).toBe(true);
      expect(h.manager.hasLiveHandle(sIdle1.id)).toBe(false);
      expect(h.manager.hasLiveHandle(sIdle2.id)).toBe(true);

      // Advance clock past idle timeout: sIdle2 is reaped, but sA and sApproval are still protected
      h.advanceClock(25 * 60_000);
      h.manager.reapIdleHandles();
      expect(h.manager.hasLiveHandle(sIdle2.id)).toBe(false);
      expect(h.manager.hasLiveHandle(sA.id)).toBe(true);
      expect(h.manager.hasLiveHandle(sApproval.id)).toBe(true);

      // Finish sA and sApproval: once both are idle, older one is evicted leaving only 1 idle
      releaseRunningA();
      await doneA;
      await Promise.resolve();
      expect(h.manager.hasLiveHandle(sA.id)).toBe(true);
      expect(h.manager.hasLiveHandle(sApproval.id)).toBe(true);

      h.advanceClock(1_000);
      expect(h.manager.resolvePermission(sApproval.id, "req-1", "allow")).toBe(true);
      await doneApproval;
      await Promise.resolve();
      expect(h.manager.hasLiveHandle(sA.id)).toBe(false);
      expect(h.manager.hasLiveHandle(sApproval.id)).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("periodic reaper timer closes the remaining idle handle after inactivity", async () => {
    const h = createHarness({ idleTimeoutMs: 40, reapIntervalMs: 15 });
    try {
      const s = h.manager.createSession(h.ws.id, "Timed idle");
      await h.runPromptAndWait(s.id, "hi");
      expect(h.manager.hasLiveHandle(s.id)).toBe(true);

      h.advanceClock(50);
      await new Promise((r) => setTimeout(r, 45));
      expect(h.manager.hasLiveHandle(s.id)).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});

describe("local-only mode without remote addon", () => {
  test("returns 404 for /lan-info and /chat/bindings when remote addon is absent", async () => {
    const dir = path.join(tmpRoot, "local-only-test");
    mkdirSync(dir, { recursive: true });
    const cfg = loadConfig(dir, { host: "127.0.0.1", port: 0, mock: true });
    const srv = startDaemonServer({ dataDir: dir, config: cfg, token: "local-tok" });
    const headers = { Authorization: "Bearer local-tok" };
    const base = `http://127.0.0.1:${srv.info.port}`;
    try {
      expect(srv.info.host).toBe("127.0.0.1");
      expect((await fetch(`${base}/lan-info`, { headers })).status).toBe(404);
      expect((await fetch(`${base}/chat/bindings`, { headers })).status).toBe(404);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("full-text message search & /config endpoints", () => {
  test("GET /sessions/search matches message content across sessions with deduped snippets", async () => {
    const dir = path.join(tmpRoot, "search-test");
    mkdirSync(dir, { recursive: true });
    const cfg = loadConfig(dir, { host: "127.0.0.1", port: 0, mock: true });
    const srv = startDaemonServer({ dataDir: dir, config: cfg, token: "search-tok" });
    const headers = {
      Authorization: "Bearer search-tok",
      "Content-Type": "application/json",
    };
    const base = `http://127.0.0.1:${srv.info.port}`;
    try {
      const wsRes = await fetch(`${base}/workspaces`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: dir, name: "SearchWS" }),
      });
      const { workspace } = (await wsRes.json()) as { workspace: { id: string } };

      const s1Res = await fetch(`${base}/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ workspaceId: workspace.id, title: "Alpha" }),
      });
      const { session: s1 } = (await s1Res.json()) as { session: { id: string } };

      const s2Res = await fetch(`${base}/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ workspaceId: workspace.id, title: "Beta" }),
      });
      const { session: s2 } = (await s2Res.json()) as { session: { id: string } };

      await fetch(`${base}/sessions/${s1.id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Investigate the orbital_resonance_token bug" }),
      });
      await fetch(`${base}/sessions/${s2.id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Unrelated refactor notes" }),
      });
      // Wait for both mock turns to finish before stopping the daemon
      for (let i = 0; i < 40; i++) {
        const [r1, r2] = await Promise.all([
          fetch(`${base}/sessions/${s1.id}`, { headers }).then((r) => r.json() as Promise<{ session: { status: string } }>),
          fetch(`${base}/sessions/${s2.id}`, { headers }).then((r) => r.json() as Promise<{ session: { status: string } }>),
        ]);
        if (r1.session.status === "idle" && r2.session.status === "idle") {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      const searchRes = await fetch(`${base}/sessions/search?q=orbital_resonance_token`, {
        headers,
      });
      expect(searchRes.status).toBe(200);
      const { matches } = (await searchRes.json()) as {
        matches: Array<{ sessionId: string; title: string; snippet: string }>;
      };
      expect(matches.length).toBe(1);
      expect(matches[0]?.sessionId).toBe(s1.id);
      expect(matches[0]?.snippet).toContain("orbital_resonance_token");
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GET /config and POST /config update core live settings", async () => {
    const dir = path.join(tmpRoot, "config-api-test");
    mkdirSync(dir, { recursive: true });
    const cfg = loadConfig(dir, { host: "127.0.0.1", port: 0, mock: true });
    const srv = startDaemonServer({ dataDir: dir, config: cfg, token: "cfg-tok" });
    const headers = {
      Authorization: "Bearer cfg-tok",
      "Content-Type": "application/json",
    };
    const base = `http://127.0.0.1:${srv.info.port}`;
    try {
      const getRes = await fetch(`${base}/config`, { headers });
      expect(getRes.status).toBe(200);
      const initial = (await getRes.json()) as {
        config: { autoApprove: boolean; scanDepth: number; acpEnv: Record<string, string> };
      };
      expect(initial.config.autoApprove).toBe(false);
      expect(initial.config.scanDepth).toBe(3);
      expect(initial.config.acpEnv).toEqual({});

      const badEnvRes = await fetch(`${base}/config`, {
        method: "POST",
        headers,
        body: JSON.stringify({ acpEnv: ["FOO=bar"] }),
      });
      expect(badEnvRes.status).toBe(400);

      const postRes = await fetch(`${base}/config`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          scanDepth: 5,
          autoApprove: true,
          acpEnv: { FOO: "bar=baz", " BAD=KEY ": "nope", "  ": "nope" },
        }),
      });
      expect(postRes.status).toBe(200);
      const updated = (await postRes.json()) as {
        config: { autoApprove: boolean; scanDepth: number; acpEnv: Record<string, string> };
        restartRequired: boolean;
      };
      expect(updated.restartRequired).toBe(false);
      expect(updated.config.scanDepth).toBe(5);
      expect(updated.config.autoApprove).toBe(true);
      expect(updated.config.acpEnv).toEqual({ FOO: "bar=baz" });
      expect(loadConfig(dir).acpEnv).toEqual({ FOO: "bar=baz" });

      // Verify GET /config/projects inspects workspace MCP servers (including disabled ones)
      const wsDir = path.join(dir, "sample-project");
      mkdirSync(path.join(wsDir, ".agents"), { recursive: true });
      writeFileSync(
        path.join(wsDir, ".agents", "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            "my-ws-mcp": { command: "bun", args: ["run", "server.ts"] },
            "disabled-mcp": { command: "node", args: ["old.js"], disabled: true },
          },
        }),
      );
      await fetch(`${base}/workspaces`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: wsDir, name: "SampleProject" }),
      });

      const projRes = await fetch(`${base}/config/projects`, { headers });
      expect(projRes.status).toBe(200);
      const projData = (await projRes.json()) as {
        globalMcpServers: Array<{ name: string; scope: string; enabled: boolean }>;
        projects: Array<{
          name: string;
          path: string;
          mcpServers: Array<{ name: string; scope: string; enabled: boolean }>;
        }>;
      };
      expect(projData.globalMcpServers.some((m) => m.name === "lagrange" && m.scope === "builtin")).toBe(true);
      const sample = projData.projects.find((p) => p.name === "SampleProject");
      expect(sample).toBeDefined();
      expect(sample?.mcpServers.find((m) => m.name === "my-ws-mcp")?.enabled).toBe(true);
      expect(sample?.mcpServers.find((m) => m.name === "disabled-mcp")?.enabled).toBe(false);

      // Verify GET /usage returns quota groups
      const usageRes = await fetch(`${base}/usage`, { headers });
      expect(usageRes.status).toBe(200);
      const usageData = (await usageRes.json()) as {
        groups: Array<{ name: string; buckets: Array<{ remainingFraction: number }> }>;
      };
      expect(usageData.groups.length).toBeGreaterThan(0);
      expect(usageData.groups[0]?.buckets.length).toBeGreaterThan(0);

      // Verify POST /workspaces/:id/archive archives and unarchives a project
      const wsListRes = await fetch(`${base}/workspaces`, { headers });
      const { workspaces: wsList } = (await wsListRes.json()) as {
        workspaces: Array<{ id: string; name: string; archived?: boolean }>;
      };
      const targetWs = wsList.find((w) => w.name === "SampleProject")!;
      expect(targetWs.archived).toBe(false);

      const archRes = await fetch(`${base}/workspaces/${targetWs.id}/archive`, {
        method: "POST",
        headers,
        body: JSON.stringify({ archived: true }),
      });
      expect(archRes.status).toBe(200);
      const { workspace: archivedWs } = (await archRes.json()) as {
        workspace: { archived?: boolean };
      };
      expect(archivedWs.archived).toBe(true);

      const unarchRes = await fetch(`${base}/workspaces/${targetWs.id}/archive`, {
        method: "POST",
        headers,
        body: JSON.stringify({ archived: false }),
      });
      expect(unarchRes.status).toBe(200);
      const { workspace: restoredWs } = (await unarchRes.json()) as {
        workspace: { archived?: boolean };
      };
      expect(restoredWs.archived).toBe(false);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("SessionManager auto-compaction", () => {
  test("triggers /compact at token threshold and post-push threshold without looping or interrupting queued prompts", async () => {
    const dir = path.join(tmpRoot, `autocompact-${crypto.randomUUID().slice(0, 8)}`);
    mkdirSync(dir, { recursive: true });
    const store = new Store(path.join(dir, "lagrange.sqlite"));
    const cfg = loadConfig(dir, {
      host: "127.0.0.1",
      port: 0,
      mock: true,
      autoCompact: { enabled: true, tokenThreshold: 160_000, postPushTokenThreshold: 80_000 },
    });

    const promptsSeen: string[] = [];
    let nextUsage = 50_000;
    let nextPush = false;
    let nextQuestion = false;
    let nextStopReason = "end_turn";
    const turnEnds: Array<{ sessionId: string; stopReason?: string }> = [];

    const manager = new SessionManager(
      store,
      cfg,
      (msg) => {
        if (msg.type === "session_event" && msg.event.type === "turn_end") {
          turnEnds.push({ sessionId: msg.event.sessionId, stopReason: msg.event.stopReason });
        }
      },
      undefined,
      {
        reapIntervalMs: 0,
        createHandle: ({ sessionId, callbacks }) => ({
          acpSessionId: `acp-${sessionId}`,
          configOptions: [],
          async prompt(payload) {
            promptsSeen.push(payload.text);
            if (payload.text === "/compact") {
              callbacks.onUsageUpdate?.({ used: 20_000, size: 1_000_000 });
              callbacks.onEvent({ type: "agent_message_chunk", text: "Compacted." });
              return { stopReason: "end_turn" };
            }
            if (nextPush) {
              callbacks.onEvent({
                type: "tool_call",
                toolCallId: "tc-push",
                title: "git push origin main",
                status: "in_progress",
              });
              callbacks.onEvent({
                type: "tool_call_update",
                toolCallId: "tc-push",
                title: "git push origin main",
                status: "completed",
              });
            }
            if (nextQuestion) {
              callbacks.onEvent({
                type: "agent_question",
                questions: [{ question: "Proceed?", options: ["Yes"] }],
              });
            }
            callbacks.onUsageUpdate?.({ used: nextUsage, size: 1_000_000 });
            callbacks.onEvent({ type: "agent_message_chunk", text: "Done." });
            return { stopReason: nextStopReason };
          },
          async cancel() {},
          async setConfigOption() {
            return [];
          },
          close() {},
        }),
      },
    );

    const waitUntilIdle = async (sessionId: string, minTurnEnds: number) => {
      for (let i = 0; i < 60; i++) {
        const s = manager.getSession(sessionId);
        if (s?.status === "idle" && turnEnds.length >= minTurnEnds) {
          return;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    try {
      const ws = store.upsertWorkspace(dir, "compact-ws");
      const sess = manager.createSession(ws.id, "Long thread");

      // 1. Below threshold without push -> no compact
      nextUsage = 90_000;
      nextPush = false;
      await manager.sendPrompt(sess.id, { text: "Normal turn" });
      await waitUntilIdle(sess.id, 1);
      await new Promise((r) => setTimeout(r, 25));
      expect(promptsSeen).toEqual(["Normal turn"]);

      // 2. Post-push above 80k -> triggers auto-compact once (no loop)
      nextUsage = 95_000;
      nextPush = true;
      await manager.sendPrompt(sess.id, { text: "Push changes" });
      await waitUntilIdle(sess.id, 3);
      await new Promise((r) => setTimeout(r, 25));
      expect(promptsSeen).toEqual(["Normal turn", "Push changes", "/compact"]);
      expect(turnEnds[turnEnds.length - 1]?.stopReason).toBe("auto_compact");
      // Ensure /compact was not emitted as a user_message event
      const events = store.listEvents(sess.id);
      expect(events.some((e) => e.type === "user_message" && e.text === "/compact")).toBe(false);

      // 3. Above 160k token threshold without push -> triggers auto-compact
      nextUsage = 175_000;
      nextPush = false;
      await manager.sendPrompt(sess.id, { text: "Heavy turn" });
      await waitUntilIdle(sess.id, 5);
      await new Promise((r) => setTimeout(r, 25));
      expect(promptsSeen).toEqual(["Normal turn", "Push changes", "/compact", "Heavy turn", "/compact"]);

      // 4. Guard: agent_question skips auto-compact even above 160k
      nextUsage = 180_000;
      nextQuestion = true;
      await manager.sendPrompt(sess.id, { text: "Ask me first" });
      await waitUntilIdle(sess.id, 6);
      await new Promise((r) => setTimeout(r, 25));
      expect(promptsSeen.length).toBe(6);

      // 5. Guard: cancelled turn skips auto-compact
      nextQuestion = false;
      nextStopReason = "cancelled";
      await manager.sendPrompt(sess.id, { text: "Cancelled turn" });
      await waitUntilIdle(sess.id, 7);
      await new Promise((r) => setTimeout(r, 25));
      expect(promptsSeen.length).toBe(7);
    } finally {
      manager.closeAll();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resets context usage to 0 on auto and manual /compact", async () => {
    const dir = path.join(tmpRoot, `compact-usage-${crypto.randomUUID().slice(0, 8)}`);
    mkdirSync(dir, { recursive: true });
    const store = new Store(path.join(dir, "lagrange.sqlite"));
    const cfg = loadConfig(dir, {
      mock: true,
      autoCompact: { enabled: true, tokenThreshold: 160_000, postPushTokenThreshold: 80_000 },
    });

    let nextUsage = 175_000;
    let compactStopReason = "end_turn";
    const turnEnds: Array<{ sessionId: string; stopReason?: string }> = [];

    const manager = new SessionManager(
      store,
      cfg,
      (msg) => {
        if (msg.type === "session_event" && msg.event.type === "turn_end") {
          turnEnds.push({ sessionId: msg.event.sessionId, stopReason: msg.event.stopReason });
        }
      },
      undefined,
      {
        reapIntervalMs: 0,
        createHandle: ({ sessionId, callbacks }) => ({
          acpSessionId: `acp-${sessionId}`,
          configOptions: [],
          async prompt(payload) {
            if (payload.text === "/compact") {
              callbacks.onUsageUpdate?.({ used: nextUsage + 3_500, size: 1_048_576 });
              return { stopReason: compactStopReason };
            }
            callbacks.onUsageUpdate?.({ used: nextUsage, size: 1_048_576 });
            callbacks.onEvent({ type: "agent_message_chunk", text: "Done." });
            return { stopReason: "end_turn" };
          },
          async cancel() {},
          async setConfigOption() {
            return [];
          },
          close() {},
        }),
      },
    );

    const waitUntilIdle = async (sessionId: string, minTurnEnds: number) => {
      for (let i = 0; i < 60; i++) {
        const s = manager.getSession(sessionId);
        if (s?.status === "idle" && turnEnds.length >= minTurnEnds) {
          return;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    try {
      const ws = store.upsertWorkspace(dir, "compact-usage-ws");
      const sess = manager.createSession(ws.id, "Compact usage");

      // 1. Auto-compact resets used to 0 (preserving size)
      nextUsage = 175_000;
      await manager.sendPrompt(sess.id, { text: "Heavy turn" });
      await waitUntilIdle(sess.id, 2);
      expect(turnEnds[turnEnds.length - 1]?.stopReason).toBe("auto_compact");
      expect(manager.getSession(sess.id)?.contextUsage).toEqual({ used: 0, size: 1_048_576 });

      // 2. Manual /compact resets used to 0
      nextUsage = 120_000;
      await manager.sendPrompt(sess.id, { text: "Medium turn" });
      await waitUntilIdle(sess.id, 3);
      expect(manager.getSession(sess.id)?.contextUsage).toEqual({ used: 120_000, size: 1_048_576 });

      await manager.sendPrompt(sess.id, { text: "/compact" });
      await waitUntilIdle(sess.id, 4);
      expect(manager.getSession(sess.id)?.contextUsage).toEqual({ used: 0, size: 1_048_576 });

      // 3. Cancelled /compact preserves prior usage
      nextUsage = 110_000;
      await manager.sendPrompt(sess.id, { text: "Another turn" });
      await waitUntilIdle(sess.id, 5);
      compactStopReason = "cancelled";
      await manager.sendPrompt(sess.id, { text: "/compact" });
      await waitUntilIdle(sess.id, 6);
      expect(manager.getSession(sess.id)?.contextUsage).toEqual({ used: 110_000, size: 1_048_576 });
    } finally {
      manager.closeAll();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("deferred daemon restart (POST /daemon/restart)", () => {
  test("triggers immediately when idle and defers until active turns complete", async () => {
    const dir = path.join(tmpRoot, `restart-${crypto.randomUUID().slice(0, 8)}`);
    mkdirSync(dir, { recursive: true });
    const cfg = loadConfig(dir, { host: "127.0.0.1", port: 0, mock: true });
    let restartCalls = 0;
    const srv = startDaemonServer({
      dataDir: dir,
      config: cfg,
      token: "restart-tok",
      onRequestRestart: () => {
        restartCalls += 1;
      },
    });
    const headers = {
      Authorization: "Bearer restart-tok",
      "Content-Type": "application/json",
    };
    const base = `http://127.0.0.1:${srv.info.port}`;
    try {
      // 1. Idle -> immediate
      const idleRes = await fetch(`${base}/daemon/restart`, { method: "POST", headers });
      expect(idleRes.status).toBe(200);
      const idleData = (await idleRes.json()) as {
        scheduled: boolean;
        immediate: boolean;
        activeSessions: unknown[];
      };
      expect(idleData.scheduled).toBe(true);
      expect(idleData.immediate).toBe(true);
      expect(idleData.activeSessions).toEqual([]);
      await new Promise((r) => setTimeout(r, 220));
      expect(restartCalls).toBe(1);

      // 2. Active turn -> deferred until turn finishes
      const wsRes = await fetch(`${base}/workspaces`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: dir, name: "RestartWS" }),
      });
      const { workspace } = (await wsRes.json()) as { workspace: { id: string } };
      const sessRes = await fetch(`${base}/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ workspaceId: workspace.id, title: "ActiveTurn" }),
      });
      const { session } = (await sessRes.json()) as { session: { id: string } };

      await fetch(`${base}/sessions/${session.id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Do some work" }),
      });
      const busyRes = await fetch(`${base}/daemon/restart`, { method: "POST", headers });
      expect(busyRes.status).toBe(200);
      const busyData = (await busyRes.json()) as {
        scheduled: boolean;
        immediate: boolean;
        activeSessions: Array<{ id: string }>;
      };
      expect(busyData.scheduled).toBe(true);
      expect(busyData.immediate).toBe(false);
      expect(busyData.activeSessions.some((s) => s.id === session.id)).toBe(true);
      expect(restartCalls).toBe(1);

      // Wait for mock turn to finish + 150ms flush delay
      for (let i = 0; i < 40; i++) {
        if (restartCalls === 2) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(restartCalls).toBe(2);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("pin, reorder pinned sessions, resolve, and clear resolved on activity", async () => {
    const dir = path.join(tmpRoot, `inbox-${crypto.randomUUID().slice(0, 8)}`);
    mkdirSync(dir, { recursive: true });
    const cfg = loadConfig(dir, { host: "127.0.0.1", port: 0, mock: true });
    const srv = startDaemonServer({ dataDir: dir, config: cfg, token: "inbox-tok" });
    const headers = {
      Authorization: "Bearer inbox-tok",
      "Content-Type": "application/json",
    };
    const base = `http://127.0.0.1:${srv.info.port}`;
    try {
      const wsRes = await fetch(`${base}/workspaces`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: dir, name: "InboxWS" }),
      });
      const { workspace } = (await wsRes.json()) as { workspace: { id: string } };

      const createSess = async (title: string) => {
        const res = await fetch(`${base}/sessions`, {
          method: "POST",
          headers,
          body: JSON.stringify({ workspaceId: workspace.id, title }),
        });
        const data = (await res.json()) as {
          session: {
            id: string;
            pinned: boolean;
            pinnedOrder: number | null;
            resolved: boolean;
            updatedAt: number;
          };
        };
        return data.session;
      };

      const s1 = await createSess("One");
      const s2 = await createSess("Two");
      expect(s1.pinned).toBe(false);
      expect(s1.pinnedOrder).toBeNull();
      expect(s1.resolved).toBe(false);

      // Pin both and verify ascending stable order
      const pin1 = (await (
        await fetch(`${base}/sessions/${s1.id}/pin`, {
          method: "POST",
          headers,
          body: JSON.stringify({ pinned: true }),
        })
      ).json()) as { session: { pinned: boolean; pinnedOrder: number | null } };
      const pin2 = (await (
        await fetch(`${base}/sessions/${s2.id}/pin`, {
          method: "POST",
          headers,
          body: JSON.stringify({ pinned: true }),
        })
      ).json()) as { session: { pinned: boolean; pinnedOrder: number | null } };
      expect(pin1.session.pinned).toBe(true);
      expect(pin1.session.pinnedOrder).toBe(0);
      expect(pin2.session.pinned).toBe(true);
      expect(pin2.session.pinnedOrder).toBe(1);

      // Reorder pinned: [s2, s1]
      const reordered = (await (
        await fetch(`${base}/sessions/pinned-order`, {
          method: "POST",
          headers,
          body: JSON.stringify({ sessionIds: [s2.id, s1.id] }),
        })
      ).json()) as { sessions: Array<{ id: string; pinnedOrder: number | null }> };
      expect(reordered.sessions.map((s) => [s.id, s.pinnedOrder])).toEqual([
        [s2.id, 0],
        [s1.id, 1],
      ]);

      // Unpin s1 clears pinnedOrder
      const unpin1 = (await (
        await fetch(`${base}/sessions/${s1.id}/pin`, {
          method: "POST",
          headers,
          body: JSON.stringify({ pinned: false }),
        })
      ).json()) as { session: { pinned: boolean; pinnedOrder: number | null } };
      expect(unpin1.session.pinned).toBe(false);
      expect(unpin1.session.pinnedOrder).toBeNull();

      // Resolve s1 without changing updatedAt
      const resolved1 = (await (
        await fetch(`${base}/sessions/${s1.id}/resolved`, {
          method: "POST",
          headers,
          body: JSON.stringify({ resolved: true }),
        })
      ).json()) as { session: { resolved: boolean; updatedAt: number } };
      expect(resolved1.session.resolved).toBe(true);
      expect(resolved1.session.updatedAt).toBe(s1.updatedAt);

      // Sending a prompt pulls s1 out of resolved
      await fetch(`${base}/sessions/${s1.id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Wake up" }),
      });
      // Wait for mock turn to finish before closing the DB
      let afterPrompt: { resolved: boolean; status: string } = { resolved: true, status: "running" };
      for (let i = 0; i < 40; i++) {
        const res = (await (
          await fetch(`${base}/sessions/${s1.id}`, { headers })
        ).json()) as { session: { resolved: boolean; status: string } };
        afterPrompt = res.session;
        if (afterPrompt.status === "idle") {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(afterPrompt.resolved).toBe(false);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("forking via POST /sessions creates an independent standalone session", async () => {
    const dir = path.join(tmpRoot, `fork-${crypto.randomUUID().slice(0, 8)}`);
    mkdirSync(dir, { recursive: true });
    const cfg = loadConfig(dir, { host: "127.0.0.1", port: 0, mock: true });
    const srv = startDaemonServer({ dataDir: dir, config: cfg, token: "fork-tok" });
    const headers = {
      Authorization: "Bearer fork-tok",
      "Content-Type": "application/json",
    };
    const base = `http://127.0.0.1:${srv.info.port}`;
    try {
      const { workspace } = (await (
        await fetch(`${base}/workspaces`, {
          method: "POST",
          headers,
          body: JSON.stringify({ path: dir, name: "ForkWS" }),
        })
      ).json()) as { workspace: { id: string } };

      const { session: source } = (await (
        await fetch(`${base}/sessions`, {
          method: "POST",
          headers,
          body: JSON.stringify({ workspaceId: workspace.id, title: "Main chat" }),
        })
      ).json()) as { session: { id: string } };

      // Forking via POST /sessions creates a standalone session with its own ACP session ID
      const forkRes = await fetch(`${base}/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          workspaceId: workspace.id,
          forkFromSessionId: source.id,
        }),
      });
      expect(forkRes.status).toBe(201);
      const { session: forked } = (await forkRes.json()) as {
        session: { id: string; title: string; acpSessionId: string | null };
      };
      expect(forked.id).not.toBe(source.id);
      expect(forked.title).toBe("New session");
      expect(forked.acpSessionId).toBeTruthy();

      // Sending a first message auto-names the forked session
      await fetch(`${base}/sessions/${forked.id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Quick tangent question" }),
      });
      for (let i = 0; i < 40; i++) {
        const res = (await (await fetch(`${base}/sessions/${forked.id}`, { headers })).json()) as {
          session: { status: string; title: string };
        };
        if (res.session.status === "idle") {
          expect(res.session.title.toLowerCase()).toBe("quick tangent question");
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      // Deleting the original session leaves the forked session intact
      expect(
        (await fetch(`${base}/sessions/${source.id}`, { method: "DELETE", headers })).status,
      ).toBe(200);
      expect((await fetch(`${base}/sessions/${forked.id}`, { headers })).status).toBe(200);

      // Invalid forkFromSessionId returns 404
      const missingRes = await fetch(`${base}/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          workspaceId: workspace.id,
          forkFromSessionId: "does-not-exist",
        }),
      });
      expect(missingRes.status).toBe(404);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("uploads, serves, replaces, and deletes workspace backdrop images", async () => {
    const dir = path.join(tmpRoot, `backdrop-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const token = "backdrop-token";
    const srv = startDaemonServer({
      dataDir: dir,
      config: loadConfig(dir, { host: "127.0.0.1", port: 0, mock: true }),
      token,
    });
    const base = `http://127.0.0.1:${srv.info.port}`;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    try {
      const wsRes = await fetch(`${base}/workspaces`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: dir, name: "BackdropRepo" }),
      });
      expect(wsRes.status).toBe(201);
      const { workspace } = (await wsRes.json()) as {
        workspace: { id: string; backdropUpdatedAt?: number | null };
      };
      expect(workspace.backdropUpdatedAt ?? null).toBeNull();

      // Missing backdrop returns 404
      const missing = await fetch(`${base}/workspaces/${workspace.id}/backdrop?token=${token}`);
      expect(missing.status).toBe(404);

      // Unsupported MIME type returns 400
      const badMime = await fetch(`${base}/workspaces/${workspace.id}/backdrop`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mimeType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") }),
      });
      expect(badMime.status).toBe(400);

      // Upload valid JPEG
      const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const putRes = await fetch(`${base}/workspaces/${workspace.id}/backdrop`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mimeType: "image/jpeg", data: jpegBytes.toString("base64") }),
      });
      expect(putRes.status).toBe(200);
      const putBody = (await putRes.json()) as {
        workspace: { id: string; backdropUpdatedAt?: number | null };
      };
      expect(typeof putBody.workspace.backdropUpdatedAt).toBe("number");

      // Fetch via query token (as used by CSS background-image)
      const getRes = await fetch(
        `${base}/workspaces/${workspace.id}/backdrop?token=${token}&v=${putBody.workspace.backdropUpdatedAt}`,
      );
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("content-type")).toBe("image/jpeg");
      const gotBytes = Buffer.from(await getRes.arrayBuffer());
      expect(gotBytes.equals(jpegBytes)).toBe(true);

      // Replace with PNG cleans up old .jpg and serves PNG
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const replaceRes = await fetch(`${base}/workspaces/${workspace.id}/backdrop`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mimeType: "image/png", data: pngBytes.toString("base64") }),
      });
      expect(replaceRes.status).toBe(200);
      const getPngRes = await fetch(`${base}/workspaces/${workspace.id}/backdrop?token=${token}`);
      expect(getPngRes.status).toBe(200);
      expect(getPngRes.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await getPngRes.arrayBuffer()).equals(pngBytes)).toBe(true);

      // Delete backdrop clears timestamp and returns 404
      const delRes = await fetch(`${base}/workspaces/${workspace.id}/backdrop`, {
        method: "DELETE",
        headers,
      });
      expect(delRes.status).toBe(200);
      const delBody = (await delRes.json()) as {
        workspace: { id: string; backdropUpdatedAt?: number | null };
      };
      expect(delBody.workspace.backdropUpdatedAt).toBeNull();
      const afterDel = await fetch(`${base}/workspaces/${workspace.id}/backdrop?token=${token}`);
      expect(afterDel.status).toBe(404);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("uploads, serves, replaces, and deletes workspace icon images", async () => {
    const dir = path.join(tmpRoot, `icon-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const token = "icon-token";
    const srv = startDaemonServer({
      dataDir: dir,
      config: loadConfig(dir, { host: "127.0.0.1", port: 0, mock: true }),
      token,
    });
    const base = `http://127.0.0.1:${srv.info.port}`;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    try {
      const wsRes = await fetch(`${base}/workspaces`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: dir, name: "IconRepo" }),
      });
      expect(wsRes.status).toBe(201);
      const { workspace } = (await wsRes.json()) as {
        workspace: { id: string; iconUpdatedAt?: number | null };
      };
      expect(workspace.iconUpdatedAt ?? null).toBeNull();

      // Missing icon returns 404
      const missing = await fetch(`${base}/workspaces/${workspace.id}/icon?token=${token}`);
      expect(missing.status).toBe(404);

      // Unsupported MIME type returns 400
      const badMime = await fetch(`${base}/workspaces/${workspace.id}/icon`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mimeType: "text/plain", data: Buffer.from("hi").toString("base64") }),
      });
      expect(badMime.status).toBe(400);

      // Upload valid SVG (defaults iconMask to true and serves sandbox CSP)
      const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>');
      const svgRes = await fetch(`${base}/workspaces/${workspace.id}/icon`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mimeType: "image/svg+xml", data: svgBytes.toString("base64") }),
      });
      expect(svgRes.status).toBe(200);
      const svgBody = (await svgRes.json()) as {
        workspace: { id: string; iconUpdatedAt?: number | null; iconMask?: boolean };
      };
      expect(typeof svgBody.workspace.iconUpdatedAt).toBe("number");
      expect(svgBody.workspace.iconMask).toBe(true);
      const getSvgRes = await fetch(`${base}/workspaces/${workspace.id}/icon?token=${token}`);
      expect(getSvgRes.status).toBe(200);
      expect(getSvgRes.headers.get("content-type")).toBe("image/svg+xml");
      expect(getSvgRes.headers.get("content-security-policy")).toBe("sandbox");
      expect(getSvgRes.headers.get("access-control-allow-origin")).toBe("*");
      expect(Buffer.from(await getSvgRes.arrayBuffer()).equals(svgBytes)).toBe(true);

      // Upload valid PNG (defaults iconMask to false and cleans up old .svg)
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const putRes = await fetch(`${base}/workspaces/${workspace.id}/icon`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mimeType: "image/png", data: pngBytes.toString("base64") }),
      });
      expect(putRes.status).toBe(200);
      const putBody = (await putRes.json()) as {
        workspace: { id: string; iconUpdatedAt?: number | null; iconMask?: boolean };
      };
      expect(typeof putBody.workspace.iconUpdatedAt).toBe("number");
      expect(putBody.workspace.iconMask).toBe(false);

      // Fetch via query token (as used by <img>)
      const getRes = await fetch(
        `${base}/workspaces/${workspace.id}/icon?token=${token}&v=${putBody.workspace.iconUpdatedAt}`,
      );
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await getRes.arrayBuffer()).equals(pngBytes)).toBe(true);

      // Replace with WebP cleans up old .png and serves WebP
      const webpBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00]);
      const replaceRes = await fetch(`${base}/workspaces/${workspace.id}/icon`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mimeType: "image/webp", data: webpBytes.toString("base64") }),
      });
      expect(replaceRes.status).toBe(200);
      const getWebpRes = await fetch(`${base}/workspaces/${workspace.id}/icon?token=${token}`);
      expect(getWebpRes.status).toBe(200);
      expect(getWebpRes.headers.get("content-type")).toBe("image/webp");
      expect(Buffer.from(await getWebpRes.arrayBuffer()).equals(webpBytes)).toBe(true);

      // Delete icon clears timestamp and returns 404
      const delRes = await fetch(`${base}/workspaces/${workspace.id}/icon`, {
        method: "DELETE",
        headers,
      });
      expect(delRes.status).toBe(200);
      const delBody = (await delRes.json()) as {
        workspace: { id: string; iconUpdatedAt?: number | null };
      };
      expect(delBody.workspace.iconUpdatedAt).toBeNull();
      const afterDel = await fetch(`${base}/workspaces/${workspace.id}/icon?token=${token}`);
      expect(afterDel.status).toBe(404);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("transcript model derivation", () => {
  const sampleOptions: ConfigOption[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      currentValue: "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini Neon" },
        { value: "gemini-helium", name: "Gemini Helium" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      currentValue: "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra" },
      ],
    },
  ];

  test("extracts latest PLANNER_RESPONSE model and maps model + thought_level", () => {
    const raw = [
      JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>hi</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-medium", content: "a" }),
      JSON.stringify({ type: "GENERIC", content: "tool output" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-helium-xhigh", content: "b" }),
    ].join("\n");

    const lastModel = extractLastModelFromTranscript(raw);
    expect(lastModel).toBe("gemini-helium-xhigh");
    expect(parseTranscriptModel("gemini-helium-xhigh", sampleOptions)).toEqual({
      model: "gemini-helium",
      thoughtLevel: "xhigh",
    });
    expect(parseTranscriptModel("claude-opus-5-5", sampleOptions)).toEqual({
      model: "claude-opus-5-5",
    });

    const applied = applyTranscriptModelToConfigOptions(sampleOptions, "gemini-helium-xhigh");
    expect(applied.changed).toBe(true);
    expect(applied.options.find((o) => o.id === "model")?.currentValue).toBe("gemini-helium");
    expect(applied.options.find((o) => o.id === "thought_level")?.currentValue).toBe("xhigh");

    const unchanged = applyTranscriptModelToConfigOptions(applied.options, "gemini-helium-xhigh");
    expect(unchanged.changed).toBe(false);
  });
});

describe("copySessionArtifacts", () => {
  test("copies user artifacts, skips .system_generated, and rewrites brain session IDs in markdown/html", () => {
    const appDataDir = path.join(tmpRoot, "copy-artifacts-test");
    const srcId = "11111111-1111-4111-8111-111111111111";
    const dstId = "22222222-2222-4222-8222-222222222222";
    const srcDir = path.join(appDataDir, "brain", srcId);
    const dstDir = path.join(appDataDir, "brain", dstId);
    rmSync(appDataDir, { recursive: true, force: true });
    mkdirSync(path.join(srcDir, "sub"), { recursive: true });
    mkdirSync(path.join(srcDir, ".system_generated", "logs"), { recursive: true });

    try {
      writeFileSync(
        path.join(srcDir, "spec.md"),
        `![img](file:///C:/app/brain/${srcId}/sub/pic.png)\n`,
        "utf8",
      );
      writeFileSync(path.join(srcDir, "preview.html"), `<img src="/brain/${srcId}/sub/pic.png">`, "utf8");
      writeFileSync(path.join(srcDir, "sub", "pic.png"), Buffer.from([1, 2, 3, 4]));
      writeFileSync(path.join(srcDir, ".system_generated", "logs", "transcript.jsonl"), "secret\n", "utf8");

      copySessionArtifacts(srcDir, dstDir, srcId, dstId);

      expect(readFileSync(path.join(dstDir, "spec.md"), "utf8")).toBe(
        `![img](file:///C:/app/brain/${dstId}/sub/pic.png)\n`,
      );
      expect(readFileSync(path.join(dstDir, "preview.html"), "utf8")).toBe(
        `<img src="/brain/${dstId}/sub/pic.png">`,
      );
      expect(Buffer.from(readFileSync(path.join(dstDir, "sub", "pic.png")))).toEqual(
        Buffer.from([1, 2, 3, 4]),
      );
      expect(existsSync(path.join(dstDir, ".system_generated"))).toBe(false);
    } finally {
      rmSync(appDataDir, { recursive: true, force: true });
    }
  });
});

describe("workspace root & Antigravity project folders", () => {
  test("updateAntigravityProjectFolders reorders, adds, removes, and preserves gitFolder entries", () => {
    const projDir = path.join(tmpRoot, "agy-projects-update");
    const dirA = path.join(projDir, "dirA");
    const dirB = path.join(projDir, "dirB");
    const dirC = path.join(projDir, "dirC");
    rmSync(projDir, { recursive: true, force: true });
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    mkdirSync(dirC, { recursive: true });

    try {
      const jsonPath = path.join(projDir, "proj-1.json");
      writeFileSync(
        jsonPath,
        JSON.stringify({
          id: "proj-1",
          name: "Demo",
          archived: false,
          projectResources: {
            resources: [
              { folderUri: `file:///${dirA.replace(/\\/g, "/")}` },
              { gitFolder: { folderUri: `file:///${dirB.replace(/\\/g, "/")}` } },
            ],
          },
        }),
        "utf8",
      );

      expect(updateAntigravityProjectFolders(dirA, [dirB, dirC], projDir)).toBe(true);

      const projects = readAntigravityProjects(projDir);
      const updated = projects.get("proj-1");
      expect(updated?.primaryPath).toBe(path.resolve(dirB));
      expect(updated?.folderPaths).toEqual([path.resolve(dirB), path.resolve(dirC)]);

      const raw = JSON.parse(readFileSync(jsonPath, "utf8")) as {
        projectResources: { resources: Array<Record<string, unknown>> };
      };
      expect(raw.projectResources.resources[0]).toHaveProperty("gitFolder");
      expect(raw.projectResources.resources[1]).toHaveProperty("folderUri");
    } finally {
      rmSync(projDir, { recursive: true, force: true });
    }
  });

  test("POST /workspaces/:id/folders updates workspace root and rejects conflicts or missing dirs", async () => {
    const suiteDir = path.join(tmpRoot, "workspace-folders-http");
    const dirA = path.join(suiteDir, "dirA");
    const dirB = path.join(suiteDir, "dirB");
    const dirOther = path.join(suiteDir, "dirOther");
    rmSync(suiteDir, { recursive: true, force: true });
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    mkdirSync(dirOther, { recursive: true });
    mkdirSync(path.join(suiteDir, "data"), { recursive: true });

    const cfg = loadConfig(path.join(suiteDir, "data"), { port: 0, mock: true });
    const running = startDaemonServer({ config: cfg, dataDir: path.join(suiteDir, "data") });
    const url = `http://127.0.0.1:${running.info.port}`;
    const headers = {
      Authorization: `Bearer ${running.info.token}`,
      "Content-Type": "application/json",
    };

    try {
      const wsA = (
        (await (
          await fetch(`${url}/workspaces`, {
            method: "POST",
            headers,
            body: JSON.stringify({ path: dirA, name: "Alpha" }),
          })
        ).json()) as { workspace: { id: string; path: string } }
      ).workspace;
      await fetch(`${url}/workspaces`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: dirOther, name: "Other" }),
      });

      const updateRes = await fetch(`${url}/workspaces/${wsA.id}/folders`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: dirB }),
      });
      expect(updateRes.status).toBe(200);
      const updated = (await updateRes.json()) as {
        workspace: { id: string; path: string };
        folders: string[];
      };
      expect(updated.workspace.path).toBe(path.resolve(dirB));
      expect(updated.folders).toEqual([path.resolve(dirB)]);

      const conflictRes = await fetch(`${url}/workspaces/${wsA.id}/folders`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: dirOther }),
      });
      expect(conflictRes.status).toBe(409);

      const missingRes = await fetch(`${url}/workspaces/${wsA.id}/folders`, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: path.join(suiteDir, "does-not-exist") }),
      });
      expect(missingRes.status).toBe(400);
    } finally {
      await running.stop();
      rmSync(suiteDir, { recursive: true, force: true });
    }
  });
});

describe("async workspace setup on session creation", () => {
  function createWorktreeTestHarness(prefix: string) {
    const suiteDir = path.join(tmpRoot, `${prefix}-${crypto.randomUUID().slice(0, 8)}`);
    const repoDir = path.join(suiteDir, "repo");
    const dataDir = path.join(suiteDir, "data");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const runGit = (args: string[]) => {
      const proc = Bun.spawnSync(["git", ...args], {
        cwd: repoDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
      }
    };
    runGit(["init"]);
    runGit(["config", "user.email", "test@example.com"]);
    runGit(["config", "user.name", "Test"]);
    writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
    runGit(["add", "."]);
    runGit(["commit", "-m", "initial"]);

    const store = new Store(path.join(dataDir, "lagrange.sqlite"));
    const cfg = loadConfig(dataDir, { mock: true });
    const seenStatusTexts: Array<string | null | undefined> = [];
    const spawnCalls: Array<{ cwd: string; forkFromAcpSessionId?: string | null }> = [];
    let resolveTurn!: (info: { status: string; error?: string }) => void;
    const turnDone = new Promise<{ status: string; error?: string }>((r) => {
      resolveTurn = r;
    });

    const manager = new SessionManager(
      store,
      cfg,
      (msg) => {
        if (msg.type === "session_updated") {
          seenStatusTexts.push(msg.session.statusText);
        }
      },
      undefined,
      {
        onSessionTurnFinished: (info) => resolveTurn(info),
        createHandle: ({ sessionId, cwd, forkFromAcpSessionId, callbacks }) => {
          spawnCalls.push({ cwd, forkFromAcpSessionId });
          return {
            acpSessionId: `acp-${sessionId.slice(0, 8)}`,
            configOptions: [],
            async prompt() {
              callbacks.onEvent({ type: "agent_message_chunk", text: "ok" });
              return { stopReason: "end_turn" };
            },
            async setConfigOption() {
              return [];
            },
            async cancel() {},
            close() {},
          };
        },
      },
    );

    return {
      repoDir,
      store,
      manager,
      seenStatusTexts,
      spawnCalls,
      turnDone,
      cleanup() {
        manager.closeAll();
        store.close();
        rmSync(suiteDir, { recursive: true, force: true });
      },
    };
  }

  test("creates session immediately with statusText, then runs prompt in newly created worktree", async () => {
    const h = createWorktreeTestHarness("async-wt");
    try {
      const ws = h.store.upsertWorkspace(h.repoDir, "AsyncRepo");
      const created = h.manager.createSession(ws.id, "Fix login bug");
      h.manager.runSetup(created.id, "Creating workspace...", async () => {
        const wt = await createWorkspaceWorktree(ws.path, "fix-login-bug");
        h.manager.patchSession(created.id, { cwd: wt.path });
      });

      const immediate = h.manager.getSession(created.id);
      expect(immediate?.statusText).toBe("Creating workspace...");
      expect(immediate?.cwd).toBeNull();
      expect(h.manager.listActiveSessions().some((s) => s.id === created.id)).toBe(true);

      await h.manager.sendPrompt(created.id, { text: "Fix login bug" });
      const result = await h.turnDone;
      expect(result.status).toBe("idle");

      const finalSession = h.manager.getSession(created.id);
      expect(finalSession?.statusText).toBeNull();
      expect(finalSession?.cwd).toBeTruthy();
      expect(finalSession?.cwd).not.toBe(path.resolve(h.repoDir));
      expect(h.spawnCalls.map((c) => c.cwd)).toEqual([finalSession!.cwd!]);
      expect(h.seenStatusTexts).toContain("Creating workspace...");
      expect(h.seenStatusTexts[h.seenStatusTexts.length - 1]).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("async fork defers handle spawn until worktree is ready", async () => {
    const h = createWorktreeTestHarness("async-fork");
    try {
      const ws = h.store.upsertWorkspace(h.repoDir, "ForkRepo");
      const source = h.manager.createSession(ws.id, "Original");
      h.store.updateSession(source.id, { acpSessionId: "acp-source" });

      const fresh = await h.manager.forkSession(source.id, {
        title: "Fresh fork",
        copyArtifacts: false,
        deferSpawn: true,
      });
      expect(fresh).not.toBeNull();

      h.manager.runSetup(fresh!.id, "Creating workspace...", async () => {
        const wt = await createWorkspaceWorktree(ws.path, "first-fork-prompt");
        h.manager.patchSession(fresh!.id, { cwd: wt.path });
        await h.manager.spawnForkedHandle(fresh!.id, source.id, "acp-source", false);
      });
      expect(h.manager.getSession(fresh!.id)?.statusText).toBe("Creating workspace...");

      await h.manager.sendPrompt(fresh!.id, { text: "First fork prompt" });
      const result = await h.turnDone;
      expect(result.status).toBe("idle");

      const finalFresh = h.manager.getSession(fresh!.id);
      expect(finalFresh?.statusText).toBeNull();
      expect(finalFresh?.cwd).toBeTruthy();
      expect(finalFresh?.cwd).not.toBe(path.resolve(h.repoDir));
      expect(h.spawnCalls).toEqual([
        { cwd: finalFresh!.cwd!, forkFromAcpSessionId: "acp-source" },
      ]);
    } finally {
      h.cleanup();
    }
  });
});
