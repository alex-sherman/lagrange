import type {
  AcpListedSession,
  ChatBinding,
  ChatPlatform,
  ConfigOption,
  GitFileDiff,
  GitFileSection,
  GitRepoSummary,
  LanInfo,
  PromptPayload,
  SessionArtifact,
  SessionEventsPage,
  SessionSummary,
  SessionVcsStatus,
  Workspace,
  WorkspaceVcsStatus,
  WorkspaceWorktree,
  WsClientMessage,
  WsServerMessage,
} from "@lagrange/shared";
import { normalizeBaseUrl, type DaemonConnection } from "./platform";

export class LagrangeClient {
  private ws: WebSocket | null = null;
  private listeners = new Set<(msg: WsServerMessage) => void>();
  private openListeners = new Set<() => void>();
  private subscriptions = new Map<string, { sinceSeq: number; limit?: number }>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  public readonly connection: DaemonConnection;

  constructor(connection: DaemonConnection) {
    this.connection = {
      baseUrl: normalizeBaseUrl(connection.baseUrl),
      token: connection.token.trim(),
    };
  }

  private get baseUrl(): string {
    return this.connection.baseUrl;
  }

  private get wsUrl(): string {
    const wsBase = this.baseUrl.replace(/^http(s?):\/\//i, "ws$1://");
    return `${wsBase}/ws?token=${encodeURIComponent(this.connection.token)}`;
  }

  private clearPongTimer(): void {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  connect(): void {
    if (this.closed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.clearPongTimer();
      for (const [sessionId, sub] of this.subscriptions) {
        this.sendWs({
          type: "subscribe_session",
          sessionId,
          sinceSeq: sub.sinceSeq,
          limit: sub.sinceSeq === 0 ? sub.limit : undefined,
        });
      }
      for (const listener of this.openListeners) {
        listener();
      }
    };

    ws.onmessage = (ev) => {
      this.clearPongTimer();
      let msg: WsServerMessage;
      try {
        msg = JSON.parse(String(ev.data)) as WsServerMessage;
      } catch {
        return;
      }
      const bumpSeq = (sessionId: string, seq: number) => {
        const sub = this.subscriptions.get(sessionId);
        const prev = sub?.sinceSeq ?? 0;
        if (seq > prev) {
          this.subscriptions.set(sessionId, { sinceSeq: seq, limit: sub?.limit });
        }
      };
      if (msg.type === "session_event") {
        bumpSeq(msg.event.sessionId, msg.event.seq);
      } else if (msg.type === "session_events" && msg.events.length > 0) {
        bumpSeq(msg.sessionId, msg.events[msg.events.length - 1]!.seq);
      }
      for (const listener of this.listeners) {
        listener(msg);
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.clearPongTimer();
      this.ws = null;
      if (!this.closed) {
        this.reconnectTimer = setTimeout(() => this.connect(), 1000);
      }
    };
  }

  /**
   * Revive a disconnected or half-open WebSocket (common after mobile app suspend/resume).
   */
  ensureConnected(): void {
    if (this.closed) return;
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      this.connect();
      return;
    }
    if (this.ws.readyState === WebSocket.OPEN && !this.pongTimer) {
      const target = this.ws;
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        if (this.ws === target && !this.closed) {
          this.ws = null;
          try {
            target.close();
          } catch {
            // Ignore close errors on dead sockets.
          }
          this.connect();
        }
      }, 1000);
      this.sendWs({ type: "ping" });
    }
  }

  disconnect(): void {
    this.closed = true;
    this.clearPongTimer();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }

  onMessage(fn: (msg: WsServerMessage) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onOpen(fn: () => void): () => void {
    this.openListeners.add(fn);
    return () => this.openListeners.delete(fn);
  }

  private sendWs(msg: WsClientMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  subscribeSession(sessionId: string, sinceSeq = 0, limit?: number): void {
    this.subscriptions.set(sessionId, { sinceSeq, limit });
    this.sendWs({
      type: "subscribe_session",
      sessionId,
      sinceSeq,
      limit: sinceSeq === 0 ? limit : undefined,
    });
  }

  unsubscribeSession(sessionId: string): void {
    this.subscriptions.delete(sessionId);
    this.sendWs({ type: "unsubscribe_session", sessionId });
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${this.connection.token}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Daemon API ${res.status}: ${text}`);
    }
    return (await res.json()) as T;
  }

  async getLanInfo(): Promise<LanInfo> {
    return this.request<LanInfo>("/lan-info");
  }

  async listWorkspaces(): Promise<Workspace[]> {
    const res = await this.request<{ workspaces: Workspace[] }>("/workspaces");
    return res.workspaces;
  }

  async addWorkspace(folderPath: string, name?: string): Promise<Workspace> {
    const res = await this.request<{ workspace: Workspace }>("/workspaces", {
      method: "POST",
      body: JSON.stringify({ path: folderPath, name }),
    });
    return res.workspace;
  }

  async deleteWorkspace(workspaceId: string): Promise<void> {
    await this.request(`/workspaces/${workspaceId}`, { method: "DELETE" });
  }

  async reorderWorkspaces(workspaceIds: string[]): Promise<Workspace[]> {
    const res = await this.request<{ workspaces: Workspace[] }>("/workspaces/order", {
      method: "POST",
      body: JSON.stringify({ workspaceIds }),
    });
    return res.workspaces;
  }

  async listWorktrees(workspaceId: string): Promise<WorkspaceWorktree[]> {
    const res = await this.request<{ worktrees: WorkspaceWorktree[] }>(
      `/workspaces/${workspaceId}/worktrees`,
    );
    return res.worktrees;
  }

  async listSessions(): Promise<SessionSummary[]> {
    const res = await this.request<{ sessions: SessionSummary[] }>("/sessions");
    return res.sessions;
  }

  async createSession(
    workspaceId: string | null,
    title?: string,
    initialConfig?: Record<string, string>,
    options?: { cwd?: string | null; createWorktree?: boolean; promptText?: string },
  ): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>("/sessions", {
      method: "POST",
      signal: options?.createWorktree ? AbortSignal.timeout(35_000) : undefined,
      body: JSON.stringify({
        workspaceId,
        title,
        initialConfig,
        cwd: options?.cwd,
        createWorktree: options?.createWorktree,
        promptText: options?.promptText,
      }),
    });
    return res.session;
  }

  async syncAcpSessions(workspaceId?: string): Promise<SessionSummary[]> {
    const res = await this.request<{ sessions: SessionSummary[] }>("/acp/sessions/sync", {
      method: "POST",
      body: JSON.stringify({ workspaceId }),
    });
    return res.sessions;
  }

  async listAcpSessions(workspaceId?: string): Promise<AcpListedSession[]> {
    const q = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    const res = await this.request<{ sessions: AcpListedSession[] }>(`/acp/sessions${q}`);
    return res.sessions;
  }

  async importAcpSession(
    workspaceId: string,
    acpSessionId: string,
    title: string,
    updatedAt?: string,
  ): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>("/acp/sessions/import", {
      method: "POST",
      body: JSON.stringify({ workspaceId, acpSessionId, title, updatedAt }),
    });
    return res.session;
  }

  async listEventsPage(
    sessionId: string,
    opts: { before?: number; since?: number; limit?: number },
  ): Promise<SessionEventsPage> {
    const q = new URLSearchParams();
    if (opts.before !== undefined) {
      q.set("before", String(opts.before));
    }
    if (opts.since !== undefined) {
      q.set("since", String(opts.since));
    }
    if (opts.limit !== undefined) {
      q.set("limit", String(opts.limit));
    }
    return this.request<SessionEventsPage>(`/sessions/${sessionId}/events?${q.toString()}`);
  }

  async sendPrompt(sessionId: string, payload: PromptPayload): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>(`/sessions/${sessionId}/prompt`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    return res.session;
  }

  async cancelSession(sessionId: string): Promise<void> {
    await this.request(`/sessions/${sessionId}/cancel`, { method: "POST" });
  }

  async markRead(sessionId: string): Promise<void> {
    await this.request(`/sessions/${sessionId}/read`, { method: "POST" });
  }

  async setSessionArchived(sessionId: string, archived = true): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>(`/sessions/${sessionId}/archive`, {
      method: "POST",
      body: JSON.stringify({ archived }),
    });
    return res.session;
  }

  async renameSession(sessionId: string, title: string): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>(`/sessions/${sessionId}/rename`, {
      method: "POST",
      body: JSON.stringify({ title }),
    });
    return res.session;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.request(`/sessions/${sessionId}`, { method: "DELETE" });
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<Workspace> {
    const res = await this.request<{ workspace: Workspace }>(`/workspaces/${workspaceId}/rename`, {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    return res.workspace;
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<ConfigOption[]> {
    const res = await this.request<{ configOptions: ConfigOption[] }>(`/sessions/${sessionId}/config`, {
      method: "POST",
      body: JSON.stringify({ configId, value }),
    });
    return res.configOptions;
  }

  async resolvePermission(sessionId: string, requestId: string, optionId: string): Promise<void> {
    await this.request(`/sessions/${sessionId}/permission`, {
      method: "POST",
      body: JSON.stringify({ requestId, optionId }),
    });
  }

  async listWorkspaceVcsStatuses(): Promise<{
    statuses: WorkspaceVcsStatus[];
    sessionStatuses: SessionVcsStatus[];
  }> {
    const res = await this.request<{
      statuses: WorkspaceVcsStatus[];
      sessionStatuses?: SessionVcsStatus[];
    }>("/workspaces/vcs-status");
    return {
      statuses: res.statuses,
      sessionStatuses: res.sessionStatuses ?? [],
    };
  }

  async listChatBindings(): Promise<ChatBinding[]> {
    const res = await this.request<{ bindings: ChatBinding[] }>("/chat/bindings");
    return res.bindings;
  }

  async setChatPaused(
    sessionId: string,
    platform: ChatPlatform,
    paused: boolean,
  ): Promise<ChatBinding[]> {
    const res = await this.request<{ bindings: ChatBinding[] }>(
      `/sessions/${sessionId}/chat/${platform}/pause`,
      {
        method: "POST",
        body: JSON.stringify({ paused }),
      },
    );
    return res.bindings;
  }

  async unbindChatSession(sessionId: string, platform: ChatPlatform): Promise<ChatBinding[]> {
    const res = await this.request<{ ok: boolean; bindings: ChatBinding[] }>(
      `/sessions/${sessionId}/chat/${platform}`,
      { method: "DELETE" },
    );
    return res.bindings;
  }

  async listSessionArtifacts(
    sessionId: string,
    etag?: string | null,
  ): Promise<{ artifacts?: SessionArtifact[]; etag?: string; unchanged?: boolean }> {
    const q = etag ? `?etag=${encodeURIComponent(etag)}` : "";
    return this.request<{ artifacts?: SessionArtifact[]; etag?: string; unchanged?: boolean }>(
      `/sessions/${sessionId}/artifacts${q}`,
      { cache: "no-store" },
    );
  }

  getArtifactFileUrl(sessionId: string, filename: string, version?: number): string {
    const q = new URLSearchParams({ name: filename, token: this.connection.token });
    if (version !== undefined) {
      q.set("v", String(version));
    }
    return `${this.baseUrl}/sessions/${sessionId}/artifacts/file?${q.toString()}`;
  }

  async getGitRepos(
    workspaceId: string,
    sessionId?: string,
    forceRefresh = false,
    uncommittedOnly = false,
  ): Promise<GitRepoSummary[]> {
    const q = new URLSearchParams();
    if (sessionId) {
      q.set("sessionId", sessionId);
    }
    if (forceRefresh) {
      q.set("refresh", "1");
    }
    if (uncommittedOnly) {
      q.set("uncommittedOnly", "1");
    }
    const qs = q.toString();
    const res = await this.request<{ repos: GitRepoSummary[] }>(
      `/workspaces/${workspaceId}/git/repos${qs ? `?${qs}` : ""}`,
    );
    return res.repos;
  }

  async getGitDiff(
    workspaceId: string,
    repoPath: string,
    filePath: string,
    section: GitFileSection,
    oldPath?: string,
    baseRev?: string,
  ): Promise<GitFileDiff> {
    const q = new URLSearchParams({ repo: repoPath, file: filePath, section });
    if (oldPath) {
      q.set("oldPath", oldPath);
    }
    if (baseRev) {
      q.set("baseRev", baseRev);
    }
    const res = await this.request<{ diff: GitFileDiff }>(
      `/workspaces/${workspaceId}/git/diff?${q.toString()}`,
    );
    return res.diff;
  }
}
