import type { SessionEvent, SessionSummary, Workspace } from "@lagrange/shared";
import { getDataDir, readDaemonInfo } from "./config";

export interface McpServerConfig {
  daemonUrl: string;
  token: string;
  currentSessionId?: string;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const SERVER_INFO = {
  name: "lagrange",
  version: "0.1.0",
};

const SERVER_INSTRUCTIONS = [
  "Lagrange session coordination MCP server.",
  "Use these tools to inspect the current conversation, discover other Lagrange sessions, read their recent messages, or send messages to another conversation.",
  "Typical workflow: call list_sessions (optionally with a query) to find a target sessionId, call send_message to prompt it, and call read_session_messages to check its response.",
].join(" ");

export const LAGRANGE_SYSTEM_PROMPT_APPEND = [
  "## Lagrange Session Environment",
  "This conversation is hosted inside Lagrange via `agy acp`.",
  "- For anything involving conversations or sessions (checking this conversation's title, listing other conversations, reading messages from another conversation, sending messages to another conversation, creating or renaming sessions), ALWAYS use the `lagrange` MCP server tools (`get_current_session`, `list_sessions`, `read_session_messages`, `send_message`, `create_session`, `rename_session`).",
  "- Do NOT use the built-in `conversations` skill or `ConversationService` HTTP API (`ANTIGRAVITY_LS_ADDRESS`), because `ConversationService` is not mounted in `agy acp` and `agy conversations list` reads a different app-data directory.",
].join("\n");

const TOOLS: ToolDefinition[] = [
  {
    name: "get_current_session",
    description:
      "Get metadata for the current Lagrange conversation (id, title, workspace, cwd, status, updatedAt).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "list_sessions",
    description:
      "List Lagrange conversations/sessions, optionally filtered by title/path query or workspaceId.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional case-insensitive substring filter on session title, workspace name, or cwd.",
        },
        workspaceId: {
          type: "string",
          description: "Optional workspace ID to filter by.",
        },
        includeArchived: {
          type: "boolean",
          description: "Include archived sessions (default false).",
        },
        limit: {
          type: "number",
          description: "Maximum sessions to return (default 30, max 100).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_session_messages",
    description:
      "Read recent user and assistant messages from a Lagrange session (defaults to the current session).",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Target Lagrange session ID. Omit to read the current session.",
        },
        limit: {
          type: "number",
          description: "Maximum number of recent messages to return (default 20, max 100).",
        },
        includeToolCalls: {
          type: "boolean",
          description: "Include tool call summaries in addition to user/assistant messages (default false).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "send_message",
    description:
      "Send a message/prompt to another Lagrange conversation. If the target session is busy, Lagrange queues the message automatically.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Target Lagrange session ID (find via list_sessions).",
        },
        message: {
          type: "string",
          description: "Message text to send to the target session.",
        },
        includeSenderHeader: {
          type: "boolean",
          description:
            "Prepend a short header identifying this sender session so the recipient knows who messaged it (default true).",
        },
      },
      required: ["sessionId", "message"],
      additionalProperties: false,
    },
  },
  {
    name: "create_session",
    description:
      "Create a new Lagrange conversation in a workspace (defaults to the current session's workspace) and optionally send an initial message.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "Workspace ID. Omit to use the current session's workspace.",
        },
        title: {
          type: "string",
          description: "Optional initial title for the new session.",
        },
        message: {
          type: "string",
          description: "Optional initial prompt to send immediately after creating the session.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "rename_session",
    description: "Rename a Lagrange session (defaults to the current session).",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Target session ID. Omit to rename the current session.",
        },
        title: {
          type: "string",
          description: "New title for the session.",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
];

interface CondensedMessage {
  role: "user" | "assistant" | "tool" | "error";
  text: string;
  ts: number;
}

function condenseEvents(events: SessionEvent[], includeToolCalls: boolean): CondensedMessage[] {
  const messages: CondensedMessage[] = [];
  for (const ev of events) {
    if (ev.type === "user_message") {
      messages.push({ role: "user", text: ev.text, ts: ev.ts });
    } else if (ev.type === "agent_message_chunk") {
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "assistant") {
        prev.text += ev.text;
        prev.ts = ev.ts;
      } else {
        messages.push({ role: "assistant", text: ev.text, ts: ev.ts });
      }
    } else if (ev.type === "error") {
      messages.push({ role: "error", text: ev.message, ts: ev.ts });
    } else if (includeToolCalls && ev.type === "tool_call") {
      messages.push({
        role: "tool",
        text: `${ev.title} (${ev.status})`,
        ts: ev.ts,
      });
    }
  }
  return messages;
}

function formatSession(
  session: SessionSummary,
  workspacesById: Map<string, Workspace>,
  currentSessionId?: string,
) {
  const workspace = workspacesById.get(session.workspaceId);
  return {
    id: session.id,
    title: session.title,
    status: session.status,
    workspaceId: session.workspaceId,
    workspaceName: workspace?.name ?? null,
    cwd: session.cwd ?? workspace?.path ?? null,
    acpSessionId: session.acpSessionId,
    archived: session.archived,
    queuedCount: session.queuedCount,
    updatedAt: new Date(session.updatedAt).toISOString(),
    isCurrent: Boolean(currentSessionId && session.id === currentSessionId),
  };
}

function okResult(data: unknown) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

export function createLagrangeMcpHandler(config: McpServerConfig) {
  const baseUrl = config.daemonUrl.replace(/\/+$/, "");

  const api = async <T>(
    method: "GET" | "POST" | "DELETE",
    endpoint: string,
    body?: unknown,
  ): Promise<T> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.token}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { error: text };
    }
    if (!res.ok) {
      const errMsg =
        parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error: unknown }).error)
          : `HTTP ${res.status}`;
      throw new Error(errMsg);
    }
    return parsed as T;
  };

  const fetchWorkspacesMap = async (): Promise<Map<string, Workspace>> => {
    const { workspaces } = await api<{ workspaces: Workspace[] }>("GET", "/workspaces");
    return new Map(workspaces.map((w) => [w.id, w]));
  };

  const callTool = async (name: string, args: Record<string, unknown>) => {
    if (name === "get_current_session") {
      if (!config.currentSessionId) {
        return errorResult("No current Lagrange session ID is configured for this MCP server.");
      }
      const [{ session }, workspaces] = await Promise.all([
        api<{ session: SessionSummary }>(
          "GET",
          `/sessions/${encodeURIComponent(config.currentSessionId)}`,
        ),
        fetchWorkspacesMap(),
      ]);
      return okResult(formatSession(session, workspaces, config.currentSessionId));
    }

    if (name === "list_sessions") {
      const workspaceId = typeof args.workspaceId === "string" ? args.workspaceId.trim() : "";
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const includeArchived = Boolean(args.includeArchived);
      const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 30;
      const limit = Math.max(1, Math.min(100, Math.floor(rawLimit)));

      const endpoint = workspaceId
        ? `/sessions?workspaceId=${encodeURIComponent(workspaceId)}`
        : "/sessions";
      const [{ sessions }, workspaces] = await Promise.all([
        api<{ sessions: SessionSummary[] }>("GET", endpoint),
        fetchWorkspacesMap(),
      ]);

      const filtered = sessions
        .filter((s) => includeArchived || !s.archived)
        .map((s) => formatSession(s, workspaces, config.currentSessionId))
        .filter((s) => {
          if (!query) {
            return true;
          }
          const haystack = `${s.title} ${s.workspaceName ?? ""} ${s.cwd ?? ""} ${s.id}`.toLowerCase();
          return haystack.includes(query);
        })
        .slice(0, limit);

      return okResult({ count: filtered.length, sessions: filtered });
    }

    if (name === "read_session_messages") {
      const targetId =
        typeof args.sessionId === "string" && args.sessionId.trim()
          ? args.sessionId.trim()
          : config.currentSessionId;
      if (!targetId) {
        return errorResult("sessionId is required.");
      }
      const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 20;
      const limit = Math.max(1, Math.min(100, Math.floor(rawLimit)));
      const includeToolCalls = Boolean(args.includeToolCalls);

      const [{ session }, { events }] = await Promise.all([
        api<{ session: SessionSummary }>("GET", `/sessions/${encodeURIComponent(targetId)}`),
        api<{ events: SessionEvent[] }>(
          "GET",
          `/sessions/${encodeURIComponent(targetId)}/events?limit=200`,
        ),
      ]);

      const condensed = condenseEvents(events, includeToolCalls);
      const recent = condensed.slice(-limit).map((m) => ({
        role: m.role,
        text: m.text,
        ts: new Date(m.ts).toISOString(),
      }));

      return okResult({
        sessionId: session.id,
        title: session.title,
        status: session.status,
        messageCount: recent.length,
        messages: recent,
      });
    }

    if (name === "send_message") {
      const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
      const message = typeof args.message === "string" ? args.message.trim() : "";
      if (!sessionId || !message) {
        return errorResult("Both sessionId and message are required.");
      }
      const includeSenderHeader = args.includeSenderHeader !== false;

      let text = message;
      if (includeSenderHeader && config.currentSessionId) {
        let senderLabel = config.currentSessionId;
        try {
          const { session: sender } = await api<{ session: SessionSummary }>(
            "GET",
            `/sessions/${encodeURIComponent(config.currentSessionId)}`,
          );
          senderLabel = `"${sender.title}" (${sender.id})`;
        } catch {
          // Fall back to session ID only
        }
        text = `[Message from Lagrange session ${senderLabel}]\n${message}`;
      }

      const { session } = await api<{ session: SessionSummary }>(
        "POST",
        `/sessions/${encodeURIComponent(sessionId)}/prompt`,
        { text },
      );

      return okResult({
        sent: true,
        targetSessionId: session.id,
        targetTitle: session.title,
        status: session.status,
        queuedCount: session.queuedCount,
      });
    }

    if (name === "create_session") {
      let workspaceId =
        typeof args.workspaceId === "string" && args.workspaceId.trim()
          ? args.workspaceId.trim()
          : undefined;
      if (!workspaceId && config.currentSessionId) {
        try {
          const { session: current } = await api<{ session: SessionSummary }>(
            "GET",
            `/sessions/${encodeURIComponent(config.currentSessionId)}`,
          );
          workspaceId = current.workspaceId;
        } catch {
          // Fall back to daemon default (General)
        }
      }

      const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
      const { session: created } = await api<{ session: SessionSummary }>("POST", "/sessions", {
        workspaceId: workspaceId ?? null,
        title,
      });

      const initialMessage = typeof args.message === "string" ? args.message.trim() : "";
      let finalSession = created;
      if (initialMessage) {
        const res = await api<{ session: SessionSummary }>(
          "POST",
          `/sessions/${encodeURIComponent(created.id)}/prompt`,
          { text: initialMessage },
        );
        finalSession = res.session;
      }

      const workspaces = await fetchWorkspacesMap();
      return okResult(formatSession(finalSession, workspaces, config.currentSessionId));
    }

    if (name === "rename_session") {
      const targetId =
        typeof args.sessionId === "string" && args.sessionId.trim()
          ? args.sessionId.trim()
          : config.currentSessionId;
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!targetId || !title) {
        return errorResult("sessionId (or current session) and non-empty title are required.");
      }

      const { session } = await api<{ session: SessionSummary }>(
        "POST",
        `/sessions/${encodeURIComponent(targetId)}/rename`,
        { title },
      );
      return okResult({
        sessionId: session.id,
        title: session.title,
      });
    }

    return errorResult(`Unknown tool: ${name}`);
  };

  return async (req: JsonRpcRequest): Promise<JsonRpcResponse | null> => {
    const id = req.id ?? null;
    const method = req.method;

    // Notifications have no id and expect no response.
    if (req.id === undefined) {
      return null;
    }

    if (method === "initialize") {
      const clientVersion =
        typeof req.params?.protocolVersion === "string"
          ? req.params.protocolVersion
          : "2024-11-05";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
          instructions: SERVER_INSTRUCTIONS,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: TOOLS },
      };
    }

    if (method === "tools/call") {
      const toolName = typeof req.params?.name === "string" ? req.params.name : "";
      const toolArgs =
        req.params?.arguments && typeof req.params.arguments === "object"
          ? (req.params.arguments as Record<string, unknown>)
          : {};
      try {
        const result = await callTool(toolName, toolArgs);
        return { jsonrpc: "2.0", id, result };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { jsonrpc: "2.0", id, result: errorResult(message) };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${String(method ?? "")}`,
      },
    };
  };
}

function resolveStdioConfig(): McpServerConfig {
  let daemonUrl = process.env.LAGRANGE_DAEMON_URL?.trim() ?? "";
  let token = process.env.LAGRANGE_DAEMON_TOKEN?.trim() ?? "";
  const currentSessionId = process.env.LAGRANGE_SESSION_ID?.trim() || undefined;

  if (!daemonUrl || !token) {
    const info = readDaemonInfo(getDataDir());
    if (info) {
      const host = info.host === "0.0.0.0" || info.host === "::" ? "127.0.0.1" : info.host;
      if (!daemonUrl) {
        daemonUrl = `http://${host}:${info.port}`;
      }
      if (!token) {
        token = info.token;
      }
    }
  }

  return { daemonUrl, token, currentSessionId };
}

function runStdioServer(): void {
  const handle = createLagrangeMcpHandler(resolveStdioConfig());
  let buffer = "";

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let newlineIndex: number;
    while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) {
        continue;
      }
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(line) as JsonRpcRequest;
      } catch {
        continue;
      }
      void handle(msg).then((res) => {
        if (res) {
          process.stdout.write(`${JSON.stringify(res)}\n`);
        }
      });
    }
  });
}

if (import.meta.main) {
  runStdioServer();
}
