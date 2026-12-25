import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  errorMessage,
  extractQuestionsFromInput,
  type AcpListedSession,
  type ConfigOption,
  type ContextUsage,
  type PendingApproval,
  type PromptPayload,
  type SessionEventPayload,
  type ToolCallLocation,
} from "@lagrange/shared";
import { logLine } from "./logger";
import { attachLineReader, shouldHideChildWindow } from "./proc";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface AcpMcpServerConfig {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface AcpClientCallbacks {
  onEvent: (event: SessionEventPayload) => void;
  onConfigOptions: (options: ConfigOption[]) => void;
  onUsageUpdate?: (usage: ContextUsage) => void;
  onPermissionRequest: (approval: PendingApproval) => Promise<string>;
  onExit: (code: number | null) => void;
}

export interface AcpSessionHandle {
  readonly acpSessionId: string;
  readonly configOptions: ConfigOption[];
  prompt(payload: PromptPayload): Promise<{ stopReason?: string }>;
  cancel(): Promise<void>;
  setConfigOption(configId: string, value: string): Promise<ConfigOption[]>;
  close(): void;
}

function normalizeConfigOptions(raw: unknown): ConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const result: ConfigOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== "string" || !Array.isArray(obj.options)) continue;
    result.push({
      id: obj.id,
      name: typeof obj.name === "string" ? obj.name : obj.id,
      category: typeof obj.category === "string" ? obj.category : undefined,
      currentValue: typeof obj.currentValue === "string" ? obj.currentValue : "",
      options: obj.options
        .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
        .map((o) => ({
          value: String(o.value ?? ""),
          name: String(o.name ?? o.value ?? ""),
          description: typeof o.description === "string" ? o.description : undefined,
        })),
    });
  }
  return result;
}

function extractTextContent(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => extractTextContent(item))
      .filter(Boolean)
      .join("\n");
  }
  if (typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (obj.content) return extractTextContent(obj.content);
    if (typeof obj.path === "string" && typeof obj.newText === "string") {
      return `Updated ${obj.path}`;
    }
  }
  return "";
}

function extractLocations(raw: unknown): ToolCallLocation[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const locs = raw
    .filter((l): l is Record<string, unknown> => Boolean(l && typeof l === "object" && typeof (l as Record<string, unknown>).path === "string"))
    .map((l) => ({
      path: String(l.path),
      line: typeof l.line === "number" ? l.line : undefined,
    }));
  return locs.length > 0 ? locs : undefined;
}

export class AcpClient implements AcpSessionHandle {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<
    number,
    { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private closed = false;
  private stderrTail = "";
  private suppressTrailingQuestionText = false;
  public acpSessionId = "";
  public configOptions: ConfigOption[] = [];

  private constructor(
    proc: ChildProcessWithoutNullStreams,
    private callbacks: AcpClientCallbacks,
    private autoApprove: boolean,
  ) {
    this.proc = proc;
    this.attachStreams();
    this.proc.on("error", (err) => {
      if (!this.closed) {
        logLine("ERROR", `agy acp process error: ${err.stack ?? err.message}`);
        for (const [, p] of this.pending) {
          p.reject(new Error(`agy acp process error: ${err.message}`));
        }
        this.pending.clear();
      }
    });
    this.proc.on("exit", (code) => {
      if (!this.closed) {
        const pendingMethods = [...this.pending.values()].map((p) => p.method).join(", ");
        const stderrNote = this.stderrTail.trim();
        logLine(
          "ERROR",
          `agy acp exited unexpectedly (code=${code}, acpSession=${this.acpSessionId || "none"}, pending=[${pendingMethods}])${stderrNote ? `\nstderr: ${stderrNote}` : ""}`,
        );
        const errMsg = stderrNote
          ? `agy acp exited unexpectedly (code ${code}): ${stderrNote.slice(-300)}`
          : `agy acp exited unexpectedly (code ${code})`;
        for (const [, p] of this.pending) {
          p.reject(new Error(errMsg));
        }
        this.pending.clear();
        this.callbacks.onExit(code);
      }
    });
  }

  private static async launchAndInitialize(options: {
    agyPath: string;
    appDataDir?: string;
    cwd: string;
    env?: Record<string, string>;
    autoApprove: boolean;
    callbacks: AcpClientCallbacks;
  }): Promise<AcpClient> {
    const args = ["acp", "--stdio"];
    if (options.autoApprove) {
      args.push("--dangerously-skip-permissions");
    }
    if (options.appDataDir) {
      args.push("--app-data-dir", options.appDataDir);
    }

    const env =
      options.env && Object.keys(options.env).length > 0
        ? { ...process.env, ...options.env }
        : undefined;

    const proc = spawn(options.agyPath, args, {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: shouldHideChildWindow(),
    });

    const client = new AcpClient(proc, options.callbacks, options.autoApprove);
    try {
      await client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "lagrange", version: "0.1.0" },
      });
      return client;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  static async spawn(options: {
    agyPath: string;
    appDataDir?: string;
    cwd: string;
    env?: Record<string, string>;
    resumeAcpSessionId?: string | null;
    forkFromAcpSessionId?: string | null;
    loadHistory?: boolean;
    autoApprove: boolean;
    mcpServers?: AcpMcpServerConfig[];
    systemPromptAppend?: string;
    callbacks: AcpClientCallbacks;
  }): Promise<AcpClient> {
    const client = await AcpClient.launchAndInitialize(options);
    const mcpServers = options.mcpServers ?? [];
    const meta = options.systemPromptAppend
      ? {
          _meta: {
            antigravity: {
              systemPrompt: {
                append: options.systemPromptAppend,
              },
            },
          },
        }
      : {};

    let sessionRes: Record<string, unknown> | undefined;
    try {
      if (options.forkFromAcpSessionId) {
        sessionRes = (await client.request("session/fork", {
          sessionId: options.forkFromAcpSessionId,
          cwd: options.cwd,
          mcpServers,
          ...meta,
        })) as Record<string, unknown>;
      } else if (options.resumeAcpSessionId) {
        const params = {
          sessionId: options.resumeAcpSessionId,
          cwd: options.cwd,
          mcpServers,
          ...meta,
        };
        const primaryMethod = options.loadHistory ? "session/load" : "session/resume";
        sessionRes = (await client.request(primaryMethod, params).catch((err) => {
          logLine(
            "WARN",
            `ACP ${primaryMethod} failed for ${options.resumeAcpSessionId}: ${errorMessage(err)}`,
          );
          return undefined;
        })) as Record<string, unknown> | undefined;
        if (!sessionRes && primaryMethod === "session/resume") {
          sessionRes = (await client.request("session/load", params).catch((err) => {
            logLine(
              "WARN",
              `ACP session/load fallback failed for ${options.resumeAcpSessionId}: ${errorMessage(err)}`,
            );
            return undefined;
          })) as Record<string, unknown> | undefined;
        }
        if (!sessionRes && options.loadHistory) {
          throw new Error(`ACP session/load failed for ${options.resumeAcpSessionId}`);
        }
      }
      sessionRes ??= (await client.request("session/new", {
        cwd: options.cwd,
        mcpServers,
        ...meta,
      })) as Record<string, unknown>;
    } catch (err) {
      client.close();
      throw err;
    }

    client.acpSessionId = String(sessionRes.sessionId ?? options.resumeAcpSessionId ?? "");
    client.configOptions = normalizeConfigOptions(sessionRes.configOptions);

    // Default thinking level to medium (agy acp defaults to high even on resumed sessions)
    const thoughtOpt = client.configOptions.find((o) => o.id === "thought_level");
    if (
      thoughtOpt &&
      thoughtOpt.currentValue !== "medium" &&
      thoughtOpt.options.some((c) => c.value === "medium")
    ) {
      try {
        await client.setConfigOption("thought_level", "medium");
      } catch {
        // Keep server default if unsupported
      }
    }

    if (client.configOptions.length > 0) {
      options.callbacks.onConfigOptions(client.configOptions);
    }

    return client;
  }

  static async listSessions(options: {
    agyPath: string;
    appDataDir?: string;
    cwd: string;
    env?: Record<string, string>;
  }): Promise<AcpListedSession[]> {
    const noopCallbacks: AcpClientCallbacks = {
      onEvent: () => {},
      onConfigOptions: () => {},
      onPermissionRequest: async () => "",
      onExit: () => {},
    };
    const client = await AcpClient.launchAndInitialize({
      ...options,
      autoApprove: false,
      callbacks: noopCallbacks,
    });
    try {
      const res = (await client.request("session/list", {})) as { sessions?: unknown[] } | undefined;
      if (!Array.isArray(res?.sessions)) return [];
      return res.sessions
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
        .map((s) => ({
          sessionId: String(s.sessionId ?? ""),
          cwd: String(s.cwd ?? ""),
          title: String(s.title ?? "Untitled"),
          updatedAt: String(s.updatedAt ?? ""),
        }))
        .filter((s) => Boolean(s.sessionId));
    } finally {
      client.close();
    }
  }

  private sendRaw(msg: unknown): void {
    if (this.closed || this.proc.stdin.destroyed) return;
    this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  private attachStreams(): void {
    this.proc.stdin.on("error", () => {
      // Ignore EPIPE when child exits during write/end
    });

    attachLineReader(this.proc.stdout, (line) => {
      try {
        this.handleMessage(JSON.parse(line) as JsonRpcRequest);
      } catch {
        // Ignore non-JSON lines
      }
    });

    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk: string) => {
      this.stderrTail += chunk;
      if (this.stderrTail.length > 4000) {
        this.stderrTail = this.stderrTail.slice(-4000);
      }
    });
  }

  private handleMessage(msg: JsonRpcRequest): void {
    // Response to our outgoing request
    if (msg.id !== undefined && !msg.method) {
      const waiter = this.pending.get(Number(msg.id));
      if (!waiter) return;
      this.pending.delete(Number(msg.id));
      if (msg.error) {
        const detail = msg.error.data !== undefined ? ` data=${JSON.stringify(msg.error.data)}` : "";
        logLine(
          "ERROR",
          `ACP RPC error (method=${waiter.method}, acpSession=${this.acpSessionId || "none"}, code=${msg.error.code}): ${msg.error.message}${detail}`,
        );
        waiter.reject(new Error(msg.error.message || "ACP request error"));
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    // Server -> client request (e.g. permission prompt)
    if (msg.id !== undefined && msg.method === "session/request_permission") {
      void this.handlePermissionRequest(msg.id, msg.params ?? {});
      return;
    }

    // Server -> client notification
    if (msg.method === "session/update" && msg.params) {
      this.handleSessionUpdate(msg.params);
    }
  }

  private async handlePermissionRequest(id: number | string, params: Record<string, unknown>): Promise<void> {
    const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
    const rawOptions = Array.isArray(params.options) ? params.options : [];
    const options = rawOptions
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
      .map((o) => ({
        optionId: String(o.optionId ?? ""),
        name: String(o.name ?? o.optionId ?? "Allow"),
        kind: typeof o.kind === "string" ? o.kind : undefined,
      }));

    if (this.autoApprove && options.length > 0) {
      const preferred =
        options.find((o) => o.kind === "allow_always" || o.kind === "allow_once") ?? options[0]!;
      this.sendRaw({
        jsonrpc: "2.0",
        id,
        result: { outcome: { outcome: "selected", optionId: preferred.optionId } },
      });
      return;
    }

    const approval: PendingApproval = {
      requestId: String(id),
      title: String(toolCall.title ?? "Tool permission requested"),
      kind: typeof toolCall.kind === "string" ? toolCall.kind : undefined,
      options,
    };

    try {
      const optionId = await this.callbacks.onPermissionRequest(approval);
      this.sendRaw({
        jsonrpc: "2.0",
        id,
        result: { outcome: { outcome: "selected", optionId } },
      });
    } catch {
      this.sendRaw({
        jsonrpc: "2.0",
        id,
        result: { outcome: { outcome: "cancelled" } },
      });
    }
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const update = (params.update ?? params) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? "");

    if (kind === "user_message_chunk") {
      const text = extractTextContent(update.content);
      if (text) this.callbacks.onEvent({ type: "user_message", text });
    } else if (kind === "agent_message_chunk") {
      if (this.suppressTrailingQuestionText) {
        return;
      }
      const text = extractTextContent(update.content);
      if (text) this.callbacks.onEvent({ type: "agent_message_chunk", text });
    } else if (kind === "agent_thought_chunk") {
      const text = extractTextContent(update.content);
      if (text) this.callbacks.onEvent({ type: "agent_thought_chunk", text });
    } else if (kind === "tool_call") {
      this.callbacks.onEvent({
        type: "tool_call",
        toolCallId: String(update.toolCallId ?? crypto.randomUUID()),
        title: String(update.title ?? "Tool call"),
        kind: typeof update.kind === "string" ? update.kind : undefined,
        status: String(update.status ?? "in_progress"),
        rawInput: update.rawInput,
        locations: extractLocations(update.locations),
      });
      const questions = extractQuestionsFromInput(update.rawInput);
      if (questions) {
        this.suppressTrailingQuestionText = true;
        this.callbacks.onEvent({ type: "agent_question", questions });
      } else {
        this.suppressTrailingQuestionText = false;
      }
    } else if (kind === "tool_call_update") {
      this.callbacks.onEvent({
        type: "tool_call_update",
        toolCallId: String(update.toolCallId ?? ""),
        title: typeof update.title === "string" ? update.title : undefined,
        status: typeof update.status === "string" ? update.status : undefined,
        rawOutput: update.rawOutput,
        content: extractTextContent(update.content) || undefined,
        locations: extractLocations(update.locations),
      });
    } else if (kind === "config_option_update") {
      const next = normalizeConfigOptions(update.configOptions);
      if (next.length > 0) {
        this.configOptions = next;
        this.callbacks.onConfigOptions(next);
      }
    } else if (kind === "usage_update") {
      const used = typeof update.used === "number" ? update.used : NaN;
      const size = typeof update.size === "number" ? update.size : NaN;
      if (Number.isFinite(used) && Number.isFinite(size) && size > 0) {
        this.callbacks.onUsageUpdate?.({ used, size });
      }
    }
  }

  async prompt(payload: PromptPayload): Promise<{ stopReason?: string }> {
    this.suppressTrailingQuestionText = false;
    const blocks: Record<string, unknown>[] = [];
    if (payload.text) {
      blocks.push({ type: "text", text: payload.text });
    }
    for (const att of payload.attachments ?? []) {
      if (att.type === "image") {
        blocks.push({ type: "image", data: att.data, mimeType: att.mimeType });
      }
    }

    const res = (await this.request("session/prompt", {
      sessionId: this.acpSessionId,
      prompt: blocks,
    })) as Record<string, unknown> | undefined;

    return { stopReason: typeof res?.stopReason === "string" ? res.stopReason : undefined };
  }

  async cancel(): Promise<void> {
    this.sendRaw({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: this.acpSessionId },
    });
  }

  async setConfigOption(configId: string, value: string): Promise<ConfigOption[]> {
    const res = (await this.request("session/set_config_option", {
      sessionId: this.acpSessionId,
      configId,
      value,
    })) as Record<string, unknown> | undefined;
    const next = normalizeConfigOptions(res?.configOptions);
    this.configOptions =
      next.length > 0
        ? next
        : this.configOptions.map((c) => (c.id === configId ? { ...c, currentValue: value } : c));
    this.callbacks.onConfigOptions(this.configOptions);
    return this.configOptions;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) {
      p.reject(new Error("ACP client closed"));
    }
    this.pending.clear();

    try {
      if (!this.proc.stdin.destroyed) {
        this.proc.stdin.end();
      }
    } catch {
      // Already closed
    }

    if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
      return;
    }

    const pid = this.proc.pid;
    const forceKill = () => {
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
        return;
      }
      if (process.platform === "win32" && pid) {
        try {
          const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: shouldHideChildWindow(),
          });
          killer.on("error", () => {});
          killer.unref();
        } catch {
          try {
            this.proc.kill();
          } catch {
            // Already exited
          }
        }
      } else {
        try {
          this.proc.kill("SIGKILL");
        } catch {
          // Already exited
        }
      }
    };

    const timer = setTimeout(forceKill, 1500);
    timer.unref?.();
    this.proc.once("exit", () => {
      clearTimeout(timer);
    });
  }
}
