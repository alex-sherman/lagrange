import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config";
import { createLagrangeMcpHandler } from "../src/mcp-server";
import { startDaemonServer, type RunningDaemon } from "../src/server";

const tmpRoot = path.resolve(import.meta.dir, "../../../.test-tmp/mcp-suite");

describe("Lagrange MCP server", () => {
  let daemon: RunningDaemon;
  let baseUrl: string;
  let token: string;
  let workspaceId: string;
  let sessionAId: string;
  let sessionBId: string;
  let handle: ReturnType<typeof createLagrangeMcpHandler>;

  const api = async <T>(p: string, init?: RequestInit): Promise<T> => {
    const res = await fetch(`${baseUrl}${p}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      throw new Error(`${res.status} ${await res.text()}`);
    }
    return (await res.json()) as T;
  };

  const callTool = async <T>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
    const res = await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(res).not.toBeNull();
    const result = res!.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBeUndefined();
    return JSON.parse(result.content[0]!.text) as T;
  };

  beforeAll(async () => {
    rmSync(tmpRoot, { recursive: true, force: true });
    mkdirSync(tmpRoot, { recursive: true });
    const cfg = loadConfig(tmpRoot, { host: "127.0.0.1", port: 0, mock: true });
    daemon = startDaemonServer({ dataDir: tmpRoot, config: cfg });
    baseUrl = `http://${daemon.info.host}:${daemon.info.port}`;
    token = daemon.info.token;

    const { workspace } = await api<{ workspace: { id: string } }>("/workspaces", {
      method: "POST",
      body: JSON.stringify({ path: tmpRoot, name: "lagrange-test" }),
    });
    workspaceId = workspace.id;

    const a = await api<{ session: { id: string } }>("/sessions", {
      method: "POST",
      body: JSON.stringify({ workspaceId, title: "Alpha Session" }),
    });
    sessionAId = a.session.id;

    const b = await api<{ session: { id: string } }>("/sessions", {
      method: "POST",
      body: JSON.stringify({ workspaceId, title: "Lagrange Main" }),
    });
    sessionBId = b.session.id;

    handle = createLagrangeMcpHandler({
      daemonUrl: baseUrl,
      token,
      currentSessionId: sessionAId,
    });
  });

  afterAll(() => {
    daemon.stop();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("responds to initialize and lists tools", async () => {
    const init = await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    const initResult = init!.result as {
      protocolVersion: string;
      serverInfo: { name: string };
      instructions: string;
    };
    expect(initResult.protocolVersion).toBe("2024-11-05");
    expect(initResult.serverInfo.name).toBe("lagrange");
    expect(initResult.instructions).toContain("Lagrange");

    const listed = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const tools = (listed!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(tools).toEqual([
      "get_current_session",
      "list_sessions",
      "read_session_messages",
      "send_message",
      "create_session",
      "rename_session",
    ]);
  });

  test("gets current session and lists/filters sessions", async () => {
    const current = await callTool<{ id: string; title: string; isCurrent: boolean }>(
      "get_current_session",
    );
    expect(current.id).toBe(sessionAId);
    expect(current.title).toBe("Alpha Session");
    expect(current.isCurrent).toBe(true);

    const filtered = await callTool<{
      count: number;
      sessions: Array<{ id: string; title: string; isCurrent: boolean }>;
    }>("list_sessions", { query: "lagrange main" });
    expect(filtered.count).toBe(1);
    expect(filtered.sessions[0]!.id).toBe(sessionBId);
    expect(filtered.sessions[0]!.isCurrent).toBe(false);
  });

  test("sends a message to another session and reads condensed messages", async () => {
    const sent = await callTool<{ sent: boolean; targetSessionId: string }>("send_message", {
      sessionId: sessionBId,
      message: "ping from alpha",
    });
    expect(sent.sent).toBe(true);
    expect(sent.targetSessionId).toBe(sessionBId);

    // Wait briefly for mock ACP turn to complete
    let messages: Array<{ role: string; text: string }> = [];
    for (let i = 0; i < 30; i++) {
      const read = await callTool<{
        status: string;
        messages: Array<{ role: string; text: string }>;
      }>("read_session_messages", { sessionId: sessionBId, limit: 10 });
      messages = read.messages;
      if (read.status === "idle" && messages.some((m) => m.role === "assistant")) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(messages.some((m) => m.role === "user" && m.text.includes("Alpha Session"))).toBe(true);
    expect(messages.some((m) => m.role === "user" && m.text.includes("ping from alpha"))).toBe(true);
    expect(messages.some((m) => m.role === "assistant")).toBe(true);
  });

  test("creates and renames sessions", async () => {
    const created = await callTool<{ id: string; title: string; workspaceId: string }>(
      "create_session",
      { title: "Worker Session" },
    );
    expect(created.title).toBe("Worker Session");
    expect(created.workspaceId).toBe(workspaceId);

    const renamed = await callTool<{ sessionId: string; title: string }>("rename_session", {
      sessionId: created.id,
      title: "Renamed Worker",
    });
    expect(renamed.sessionId).toBe(created.id);
    expect(renamed.title).toBe("Renamed Worker");
  });
});
