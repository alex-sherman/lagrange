import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { SessionEvent, WsServerMessage } from "@lagrange/shared";
import { loadConfig } from "../src/config";
import { startDaemonServer, type RunningDaemon } from "../src/server";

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
});
