import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { SessionEvent, WsServerMessage } from "@lagrange/shared";
import type { AcpClientCallbacks, AcpSessionHandle } from "../src/acp-client";
import { formatPublicEndpoint, loadConfig } from "../src/config";
import { startDaemonServer, type RunningDaemon } from "../src/server";
import { SessionManager } from "../src/session-manager";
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
    expect(types).toContain("agent_thought_chunk");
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
        manager.shutdown();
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

describe("publicHost QR / lan-info config", () => {
  test("formatPublicEndpoint handles plain hostnames, host:port, and full URLs", () => {
    expect(formatPublicEndpoint("lagrange.asherman.io", 4555)).toBe("http://lagrange.asherman.io:4555");
    expect(formatPublicEndpoint("lagrange.asherman.io:8443", 4555)).toBe("http://lagrange.asherman.io:8443");
    expect(formatPublicEndpoint("https://lagrange.asherman.io/", 4555)).toBe("https://lagrange.asherman.io");
  });

  test("GET /lan-info puts configured publicHost first and enables lanEnabled", async () => {
    const dir = path.join(tmpRoot, "public-host-test");
    mkdirSync(dir, { recursive: true });
    const cfg = loadConfig(dir, {
      host: "127.0.0.1",
      port: 0,
      publicHost: "lagrange.mybox.ts.net",
      mock: true,
    });
    const srv = startDaemonServer({ dataDir: dir, config: cfg, token: "pub-tok" });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.info.port}/lan-info`, {
        headers: { Authorization: "Bearer pub-tok" },
      });
      expect(res.status).toBe(200);
      const info = (await res.json()) as { lanEnabled: boolean; urls: string[] };
      expect(info.lanEnabled).toBe(true);
      expect(info.urls[0]).toBe(`http://lagrange.mybox.ts.net:${srv.info.port}`);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
