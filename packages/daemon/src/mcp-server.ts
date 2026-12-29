import {
  describeCron,
  errorMessage,
  toLoopbackHost,
  type Schedule,
  type ScheduleRun,
  type SessionEvent,
  type SessionSummary,
  type Workspace,
} from "@lagrange/shared";
import { getDataDir, readDaemonInfo } from "./config";
import { attachLineReader } from "./proc";
import { parseStringRecord } from "./utils";

function optStr(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === "number" && Number.isFinite(val) ? val : fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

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
  "Lagrange session coordination and detached process launcher MCP server.",
  "Use these tools to inspect the current conversation, discover other Lagrange sessions, read their recent messages, send messages to another conversation, or launch detached processes that outlive turn cancellation.",
  "Typical workflow: call list_sessions (optionally with a query) to find a target sessionId, call send_message to prompt it, and call read_session_messages to check its response.",
].join(" ");

export const LAGRANGE_SYSTEM_PROMPT_APPEND = [
  "## Lagrange Session Environment",
  "This conversation is hosted inside Lagrange via `agy acp`.",
  "- For anything involving conversations or sessions (checking this conversation's title, listing other conversations, reading messages from another conversation, sending messages to another conversation, creating or renaming sessions), ALWAYS use the `lagrange` MCP server tools (`get_current_session`, `list_sessions`, `read_session_messages`, `send_message`, `create_session`, `rename_session`).",
  "- Do NOT use the built-in `conversations` skill or `ConversationService` HTTP API (`ANTIGRAVITY_LS_ADDRESS`), because `ConversationService` is not mounted in `agy acp` and `agy conversations list` reads a different app-data directory.",
  "- To launch GUI applications (e.g. Unreal Editor) or long-running processes that must survive Stop/cancel or outlive this conversation, use the `lagrange` MCP tool `spawn_detached` instead of `run_command` (keep `hideWindow: false` for GUI apps; set `hideWindow: true` for headless background processes).",
  "- To embed an interactive 3D STL or 3MF model viewer in an artifact or chat reply, use `![Label](path/to/model.stl)` / `![Label](path/to/model.3mf)` or a fenced ```` ```stl ```` / ```` ```3mf ```` block containing the `.stl` or `.3mf` file path (inside the artifact directory or workspace). Multi-object `.3mf` assemblies automatically get an Explode slider and hover part names; to specify exact per-part explode offsets (in 3MF model coordinates), include `<metadata name=\"lagrange:explode\">{\"Part Name\": [dx, dy, dz]}</metadata>` in `3D/3dmodel.model`.",
  "- To embed live interactive HTML/CSS/JS previews in chat replies or `.md` artifacts (including inside carousels), use a fenced ```` ```html-preview ```` block (rendered in a sandboxed iframe with scripts enabled and auto-height). You can also write standalone `.html` files into the artifact directory and link to them; Lagrange renders them live in the Artifacts panel.",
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
  {
    name: "spawn_detached",
    description:
      "Launch a detached process via the Lagrange daemon so it survives Stop/cancel interruptions and outlives the conversation. Use this for GUI apps (e.g. Unreal Editor) or long-running background servers. Set hideWindow=false (default) for GUI apps so their window is visible, or hideWindow=true for headless background processes.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Executable path or command name to launch (e.g. UnrealEditor.exe, bun, python).",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Optional command-line arguments.",
        },
        cwd: {
          type: "string",
          description:
            "Optional working directory. Defaults to the current session's working directory or workspace path.",
        },
        env: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional extra environment variables merged on top of the daemon's environment.",
        },
        hideWindow: {
          type: "boolean",
          description:
            "Hide the spawned window on Windows (default false). Keep false for GUI apps like Unreal Editor; set true for headless background scripts/servers.",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "restart_daemon",
    description:
      "Schedule a graceful Lagrange daemon restart once all active conversations become idle. Never interrupts running turns (including the current turn): the daemon waits until all active turns finish, exits cleanly, and Electron automatically respawns the fresh daemon and reloads the UI.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "list_schedules",
    description:
      "List recurring timed schedules configured in Lagrange, optionally filtered by workspaceId.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "Optional workspace ID to filter schedules by.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_schedule",
    description:
      "Create a recurring timed schedule in Lagrange using a 5-field local-time cron expression (min hour dom month dow). Defaults to the current session's workspace if workspaceId is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: {
          type: "string",
          description: "Workspace ID. Omit to use the current session's workspace.",
        },
        sessionId: {
          type: "string",
          description: "Optional existing Lagrange session ID to reuse on each run. Omit to create a fresh session each run.",
        },
        name: {
          type: "string",
          description: "Short human-readable name for the schedule.",
        },
        prompt: {
          type: "string",
          description: "Prompt sent on each scheduled run (to a fresh session, or to sessionId if specified).",
        },
        cron: {
          type: "string",
          description: "5-field local-time cron expression (e.g. '0 9 * * *' for daily at 9 AM, '0 * * * *' for hourly).",
        },
        enabled: {
          type: "boolean",
          description: "Whether the schedule is active immediately (default true).",
        },
        cwd: {
          type: "string",
          description: "Optional working directory override.",
        },
      },
      required: ["name", "prompt", "cron"],
      additionalProperties: false,
    },
  },
  {
    name: "update_schedule",
    description: "Update an existing recurring schedule (name, prompt, cron, enabled, workspaceId, sessionId, or cwd).",
    inputSchema: {
      type: "object",
      properties: {
        scheduleId: {
          type: "string",
          description: "Target schedule ID (find via list_schedules).",
        },
        name: { type: "string" },
        prompt: { type: "string" },
        cron: { type: "string" },
        enabled: { type: "boolean" },
        workspaceId: { type: "string" },
        sessionId: {
          type: "string",
          description: "Existing session ID to reuse, or empty string to create a fresh session each run.",
        },
        cwd: { type: "string" },
      },
      required: ["scheduleId"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_schedule",
    description: "Delete a recurring schedule by ID.",
    inputSchema: {
      type: "object",
      properties: {
        scheduleId: {
          type: "string",
          description: "Target schedule ID.",
        },
      },
      required: ["scheduleId"],
      additionalProperties: false,
    },
  },
  {
    name: "run_schedule",
    description: "Trigger an immediate run of a recurring schedule right now.",
    inputSchema: {
      type: "object",
      properties: {
        scheduleId: {
          type: "string",
          description: "Target schedule ID.",
        },
      },
      required: ["scheduleId"],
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
    method: "GET" | "POST" | "PATCH" | "DELETE",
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

  const fetchSession = async (sessionId: string): Promise<SessionSummary> => {
    const { session } = await api<{ session: SessionSummary }>(
      "GET",
      `/sessions/${encodeURIComponent(sessionId)}`,
    );
    return session;
  };

  const callTool = async (name: string, args: Record<string, unknown>) => {
    if (name === "get_current_session") {
      if (!config.currentSessionId) {
        return errorResult("No current Lagrange session ID is configured for this MCP server.");
      }
      const [session, workspaces] = await Promise.all([
        fetchSession(config.currentSessionId),
        fetchWorkspacesMap(),
      ]);
      return okResult(formatSession(session, workspaces, config.currentSessionId));
    }

    if (name === "list_sessions") {
      const workspaceId = optStr(args.workspaceId);
      const query = optStr(args.query).toLowerCase();
      const includeArchived = Boolean(args.includeArchived);
      const limit = clampInt(args.limit, 30, 1, 100);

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
      const targetId = optStr(args.sessionId) || config.currentSessionId;
      if (!targetId) {
        return errorResult("sessionId is required.");
      }
      const limit = clampInt(args.limit, 20, 1, 100);
      const includeToolCalls = Boolean(args.includeToolCalls);

      const [session, { events }] = await Promise.all([
        fetchSession(targetId),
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
      const sessionId = optStr(args.sessionId);
      const message = optStr(args.message);
      if (!sessionId || !message) {
        return errorResult("Both sessionId and message are required.");
      }
      const includeSenderHeader = args.includeSenderHeader !== false;

      let text = message;
      if (includeSenderHeader && config.currentSessionId) {
        let senderLabel = config.currentSessionId;
        try {
          const sender = await fetchSession(config.currentSessionId);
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
      let workspaceId = optStr(args.workspaceId) || undefined;
      if (!workspaceId && config.currentSessionId) {
        try {
          workspaceId = (await fetchSession(config.currentSessionId)).workspaceId;
        } catch {
          // Fall back to daemon default (General)
        }
      }

      const title = optStr(args.title) || undefined;
      const { session: created } = await api<{ session: SessionSummary }>("POST", "/sessions", {
        workspaceId: workspaceId ?? null,
        title,
      });

      const initialMessage = optStr(args.message);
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
      const targetId = optStr(args.sessionId) || config.currentSessionId;
      const title = optStr(args.title);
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

    if (name === "spawn_detached") {
      const command = optStr(args.command);
      if (!command) {
        return errorResult("command is required.");
      }
      const cmdArgs = Array.isArray(args.args)
        ? args.args.filter((a): a is string => typeof a === "string")
        : [];
      let cwd = optStr(args.cwd) || undefined;
      if (!cwd && config.currentSessionId) {
        try {
          const [session, workspaces] = await Promise.all([
            fetchSession(config.currentSessionId),
            fetchWorkspacesMap(),
          ]);
          cwd = session.cwd ?? workspaces.get(session.workspaceId)?.path;
        } catch {
          // Fall back to daemon default cwd
        }
      }
      const env = parseStringRecord(args.env);
      const hideWindow = Boolean(args.hideWindow);
      const result = await api<{
        pid: number;
        command: string;
        args: string[];
        cwd: string;
      }>("POST", "/process/spawn", { command, args: cmdArgs, cwd, env, hideWindow });
      return okResult(result);
    }

    if (name === "restart_daemon") {
      const result = await api<{
        scheduled: boolean;
        immediate: boolean;
        activeSessions: Array<{ id: string; title: string; status: string }>;
      }>("POST", "/daemon/restart");
      return okResult(result);
    }

    if (name === "list_schedules") {
      const workspaceId = optStr(args.workspaceId);
      const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
      const [{ schedules }, workspaces] = await Promise.all([
        api<{ schedules: Schedule[] }>("GET", `/schedules${query}`),
        fetchWorkspacesMap(),
      ]);
      return okResult({
        schedules: schedules.map((s) => ({
          id: s.id,
          name: s.name,
          workspaceId: s.workspaceId,
          workspaceName: workspaces.get(s.workspaceId)?.name ?? null,
          sessionId: s.sessionId,
          cron: s.cron,
          cadence: describeCron(s.cron),
          enabled: s.enabled,
          prompt: s.prompt,
          nextRunAt: s.nextRunAt ? new Date(s.nextRunAt).toISOString() : null,
          lastRunAt: s.lastRunAt ? new Date(s.lastRunAt).toISOString() : null,
          lastRunStatus: s.lastRun?.status ?? null,
        })),
      });
    }

    if (name === "create_schedule") {
      let workspaceId = optStr(args.workspaceId) || undefined;
      if (!workspaceId && config.currentSessionId) {
        const current = await fetchSession(config.currentSessionId);
        workspaceId = current.workspaceId;
      }
      if (!workspaceId) {
        const workspaces = await fetchWorkspacesMap();
        const first = workspaces.values().next().value;
        workspaceId = first?.id;
      }
      const scheduleName = optStr(args.name);
      const prompt = optStr(args.prompt);
      const cron = optStr(args.cron);
      if (!workspaceId || !scheduleName || !prompt || !cron) {
        return errorResult("workspaceId (or active workspace), name, prompt, and cron are required.");
      }
      const { schedule } = await api<{ schedule: Schedule }>("POST", "/schedules", {
        workspaceId,
        sessionId: optStr(args.sessionId) || null,
        name: scheduleName,
        prompt,
        cron,
        enabled: args.enabled !== false,
        cwd: optStr(args.cwd) || null,
      });
      return okResult({
        id: schedule.id,
        name: schedule.name,
        sessionId: schedule.sessionId,
        cron: schedule.cron,
        cadence: describeCron(schedule.cron),
        enabled: schedule.enabled,
        nextRunAt: schedule.nextRunAt ? new Date(schedule.nextRunAt).toISOString() : null,
      });
    }

    if (name === "update_schedule") {
      const scheduleId = optStr(args.scheduleId);
      if (!scheduleId) {
        return errorResult("scheduleId is required.");
      }
      const patch: Record<string, unknown> = {};
      if (typeof args.name === "string") patch.name = args.name;
      if (typeof args.prompt === "string") patch.prompt = args.prompt;
      if (typeof args.cron === "string") patch.cron = args.cron;
      if (typeof args.enabled === "boolean") patch.enabled = args.enabled;
      if (typeof args.workspaceId === "string") patch.workspaceId = args.workspaceId;
      if (typeof args.sessionId === "string") patch.sessionId = args.sessionId.trim() || null;
      if (typeof args.cwd === "string") patch.cwd = args.cwd.trim() || null;
      const { schedule } = await api<{ schedule: Schedule }>(
        "PATCH",
        `/schedules/${encodeURIComponent(scheduleId)}`,
        patch,
      );
      return okResult({
        id: schedule.id,
        name: schedule.name,
        sessionId: schedule.sessionId,
        cron: schedule.cron,
        cadence: describeCron(schedule.cron),
        enabled: schedule.enabled,
        nextRunAt: schedule.nextRunAt ? new Date(schedule.nextRunAt).toISOString() : null,
      });
    }

    if (name === "delete_schedule") {
      const scheduleId = optStr(args.scheduleId);
      if (!scheduleId) {
        return errorResult("scheduleId is required.");
      }
      await api<{ ok: boolean }>("DELETE", `/schedules/${encodeURIComponent(scheduleId)}`);
      return okResult({ deleted: true, scheduleId });
    }

    if (name === "run_schedule") {
      const scheduleId = optStr(args.scheduleId);
      if (!scheduleId) {
        return errorResult("scheduleId is required.");
      }
      const { run } = await api<{ run: ScheduleRun }>(
        "POST",
        `/schedules/${encodeURIComponent(scheduleId)}/run`,
      );
      return okResult({
        runId: run.id,
        scheduleId: run.scheduleId,
        sessionId: run.sessionId,
        status: run.status,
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
        return { jsonrpc: "2.0", id, result: errorResult(errorMessage(err)) };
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
      const host = toLoopbackHost(info.host);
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
  attachLineReader(process.stdin, (line) => {
    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(line) as JsonRpcRequest;
    } catch {
      return;
    }
    void handle(msg).then((res) => {
      if (res) {
        process.stdout.write(`${JSON.stringify(res)}\n`);
      }
    });
  });
}

if (import.meta.main) {
  runStdioServer();
}
