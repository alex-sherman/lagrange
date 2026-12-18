import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { SessionEvent, WsServerMessage } from "@lagrange/shared";
import { loadConfig } from "../src/config";
import { startDaemonServer, type RunningDaemon } from "../src/server";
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
