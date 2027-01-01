import type {
  AccountQuota,
  AcpListedSession,
  ArtifactShare,
  ArtifactShareResponse,
  ChatBinding,
  ChatPlatform,
  ConfigOption,
  EditableDaemonConfig,
  GitCommitSummary,
  GitFileDiff,
  GitFileSection,
  GitRepoSummary,
  LanInfo,
  ProjectsSettingsResponse,
  ProjectAction,
  ProjectActionRun,
  PromptPayload,
  Schedule,
  ScheduleRun,
  SessionArtifact,
  SessionEventsPage,
  SessionSearchMatch,
  SessionSummary,
  SessionVcsStatus,
  Workspace,
  WorkspaceVcsStatus,
  WorkspaceWorktree,
  WsClientMessage,
  WsServerMessage,
} from "@lagrange/shared";
import { normalizeBaseUrl, resolveReachableBaseUrl, type DaemonConnection } from "./platform";

export class LagrangeClient {
  private ws: WebSocket | null = null;
  private listeners = new Set<(msg: WsServerMessage) => void>();
  private openListeners = new Set<() => void>();
  private subscriptions = new Map<string, { sinceSeq: number; limit?: number }>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private activeBaseUrl: string;
  private readonly candidateUrls: string[];
  private initialResolvePromise: Promise<void> | null = null;
  private resolvingPromise: Promise<boolean> | null = null;
  public readonly connection: DaemonConnection;

  constructor(connection: DaemonConnection) {
    const baseUrl = normalizeBaseUrl(connection.baseUrl);
    const fallbackUrl = connection.fallbackUrl ? normalizeBaseUrl(connection.fallbackUrl) : "";
    const hasFallback = Boolean(fallbackUrl && fallbackUrl !== baseUrl);
    this.connection = {
      baseUrl,
      ...(hasFallback ? { fallbackUrl } : {}),
      token: connection.token.trim(),
    };
    this.activeBaseUrl = baseUrl;
    this.candidateUrls = hasFallback ? [baseUrl, fallbackUrl] : [baseUrl];
  }

  private get baseUrl(): string {
    return this.activeBaseUrl;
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

  async resolveActiveEndpoint(): Promise<boolean> {
    if (this.candidateUrls.length <= 1 || this.closed) {
      return false;
    }
    if (this.resolvingPromise) {
      return this.resolvingPromise;
    }
    this.resolvingPromise = (async () => {
      const winner = await resolveReachableBaseUrl(this.candidateUrls);
      const changed = Boolean(winner && winner !== this.activeBaseUrl);
      if (changed) {
        this.activeBaseUrl = winner;
        if (this.ws) {
          const old = this.ws;
          this.ws = null;
          this.clearPongTimer();
          try {
            old.close();
          } catch {
            // Ignore close errors.
          }
          if (!this.closed) {
            this.openSocket();
          }
        }
      }
      return changed;
    })().finally(() => {
      this.resolvingPromise = null;
    });
    return this.resolvingPromise;
  }

  private openSocket(): void {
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
        this.reconnectTimer = setTimeout(() => {
          void this.resolveActiveEndpoint().finally(() => this.openSocket());
        }, 1000);
      }
    };
  }

  connect(): void {
    if (this.closed) return;
    if (this.candidateUrls.length > 1 && !this.initialResolvePromise) {
      this.initialResolvePromise = this.resolveActiveEndpoint().then(() => {
        this.openSocket();
      });
      return;
    }
    this.openSocket();
  }

  /**
   * Revive a disconnected or half-open WebSocket (common after mobile app suspend/resume).
   */
  ensureConnected(): void {
    if (this.closed) return;
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      void this.resolveActiveEndpoint().finally(() => this.openSocket());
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
          void this.resolveActiveEndpoint().finally(() => this.openSocket());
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
    if (this.initialResolvePromise) {
      await this.initialResolvePromise;
    }
    const execute = async () => {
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
    };

    try {
      return await execute();
    } catch (err) {
      if (this.candidateUrls.length > 1 && !(err instanceof Error && err.message.startsWith("Daemon API "))) {
        const switched = await this.resolveActiveEndpoint();
        if (switched) {
          return await execute();
        }
      }
      throw err;
    }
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

  getWorkspaceBackdropUrl(workspaceId: string, updatedAt: number): string {
    return `${this.baseUrl}/workspaces/${encodeURIComponent(workspaceId)}/backdrop?token=${encodeURIComponent(this.connection.token)}&v=${encodeURIComponent(String(updatedAt))}`;
  }

  async uploadWorkspaceBackdrop(
    workspaceId: string,
    mimeType: string,
    dataBase64: string,
  ): Promise<Workspace> {
    const res = await this.request<{ workspace: Workspace }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/backdrop`,
      {
        method: "PUT",
        body: JSON.stringify({ mimeType, data: dataBase64 }),
      },
    );
    return res.workspace;
  }

  async deleteWorkspaceBackdrop(workspaceId: string): Promise<Workspace> {
    const res = await this.request<{ workspace: Workspace }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/backdrop`,
      { method: "DELETE" },
    );
    return res.workspace;
  }

  getWorkspaceIconUrl(workspaceId: string, updatedAt: number): string {
    return `${this.baseUrl}/workspaces/${encodeURIComponent(workspaceId)}/icon?token=${encodeURIComponent(this.connection.token)}&v=${encodeURIComponent(String(updatedAt))}`;
  }

  async uploadWorkspaceIcon(
    workspaceId: string,
    mimeType: string,
    dataBase64: string,
    mask?: boolean,
  ): Promise<Workspace> {
    const res = await this.request<{ workspace: Workspace }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/icon`,
      {
        method: "PUT",
        body: JSON.stringify({ mimeType, data: dataBase64, ...(mask !== undefined ? { mask } : {}) }),
      },
    );
    return res.workspace;
  }

  async deleteWorkspaceIcon(workspaceId: string): Promise<Workspace> {
    const res = await this.request<{ workspace: Workspace }>(
      `/workspaces/${encodeURIComponent(workspaceId)}/icon`,
      { method: "DELETE" },
    );
    return res.workspace;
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

  async listProjectActions(
    workspaceId: string,
    sessionId?: string | null,
  ): Promise<{ actions: ProjectAction[]; runs: ProjectActionRun[] }> {
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
    return this.request<{ actions: ProjectAction[]; runs: ProjectActionRun[] }>(
      `/workspaces/${workspaceId}/actions${qs}`,
    );
  }

  async runProjectAction(
    workspaceId: string,
    actionId: string,
    sessionId?: string | null,
  ): Promise<ProjectActionRun> {
    const res = await this.request<{ run: ProjectActionRun }>(
      `/workspaces/${workspaceId}/actions/run`,
      {
        method: "POST",
        body: JSON.stringify({ id: actionId, ...(sessionId ? { sessionId } : {}) }),
      },
    );
    return res.run;
  }

  async listSessions(): Promise<SessionSummary[]> {
    const res = await this.request<{ sessions: SessionSummary[] }>("/sessions");
    return res.sessions;
  }

  async createSession(
    workspaceId: string | null,
    title?: string,
    initialConfig?: Record<string, string>,
    options?: {
      cwd?: string | null;
      createWorktree?: boolean;
      promptText?: string;
      forkFromSessionId?: string;
      copyArtifacts?: boolean;
    },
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
        forkFromSessionId: options?.forkFromSessionId,
        copyArtifacts: options?.copyArtifacts,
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

  async setSessionResolved(sessionId: string, resolved = true): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>(`/sessions/${sessionId}/resolved`, {
      method: "POST",
      body: JSON.stringify({ resolved }),
    });
    return res.session;
  }

  async setSessionPinned(sessionId: string, pinned = true): Promise<SessionSummary> {
    const res = await this.request<{ session: SessionSummary }>(`/sessions/${sessionId}/pin`, {
      method: "POST",
      body: JSON.stringify({ pinned }),
    });
    return res.session;
  }

  async reorderPinnedSessions(sessionIds: string[]): Promise<SessionSummary[]> {
    const res = await this.request<{ sessions: SessionSummary[] }>("/sessions/pinned-order", {
      method: "POST",
      body: JSON.stringify({ sessionIds }),
    });
    return res.sessions;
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

  async searchSessions(query: string, limit = 20): Promise<SessionSearchMatch[]> {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      return [];
    }
    const qs = new URLSearchParams({ q: trimmed, limit: String(limit) });
    const res = await this.request<{ matches: SessionSearchMatch[] }>(
      `/sessions/search?${qs.toString()}`,
    );
    return res.matches;
  }

  async getConfig(): Promise<EditableDaemonConfig> {
    const res = await this.request<{ config: EditableDaemonConfig }>("/config");
    return res.config;
  }

  async updateConfig(
    patch: Partial<EditableDaemonConfig>,
  ): Promise<{ config: EditableDaemonConfig; restartRequired: boolean }> {
    return this.request<{ config: EditableDaemonConfig; restartRequired: boolean }>("/config", {
      method: "POST",
      body: JSON.stringify(patch),
    });
  }

  async getProjectSettings(): Promise<ProjectsSettingsResponse> {
    return this.request<ProjectsSettingsResponse>("/config/projects");
  }

  async getAccountQuota(refresh = false): Promise<AccountQuota> {
    return this.request<AccountQuota>(refresh ? "/usage?refresh=1" : "/usage");
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<Workspace> {
    const res = await this.request<{ workspace: Workspace }>(`/workspaces/${workspaceId}/rename`, {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    return res.workspace;
  }

  async updateWorkspaceFolders(
    workspaceId: string,
    body: { path?: string; folders?: string[] },
  ): Promise<{ workspace: Workspace; folders: string[] }> {
    return this.request<{ workspace: Workspace; folders: string[] }>(
      `/workspaces/${workspaceId}/folders`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
  }

  async setWorkspaceArchived(workspaceId: string, archived: boolean): Promise<Workspace> {
    const res = await this.request<{ workspace: Workspace }>(`/workspaces/${workspaceId}/archive`, {
      method: "POST",
      body: JSON.stringify({ archived }),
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

  async shareArtifact(sessionId: string, name: string): Promise<ArtifactShareResponse> {
    return this.request<ArtifactShareResponse>(`/sessions/${sessionId}/artifacts/share`, {
      method: "POST",
      body: JSON.stringify({ name }),
    });
  }

  async listArtifactShares(sessionId: string): Promise<ArtifactShare[]> {
    const res = await this.request<{ shares: ArtifactShare[] }>(
      `/sessions/${sessionId}/artifacts/shares`,
    );
    return res.shares;
  }

  async revokeArtifactShare(sessionId: string, shareId: string): Promise<void> {
    await this.request(`/sessions/${sessionId}/artifacts/shares/${shareId}`, {
      method: "DELETE",
    });
  }

  async setArtifactTitle(
    sessionId: string,
    name: string,
    title: string,
  ): Promise<{ name: string; title: string | null; share?: ArtifactShare }> {
    return this.request<{ name: string; title: string | null; share?: ArtifactShare }>(
      `/sessions/${sessionId}/artifacts/title`,
      {
        method: "POST",
        body: JSON.stringify({ name, title }),
      },
    );
  }

  async getGitRepos(
    workspaceId: string,
    sessionId?: string,
    forceRefresh = false,
    uncommittedOnly = false,
    rev?: string,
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
    if (rev) {
      q.set("rev", rev);
    }
    const qs = q.toString();
    const res = await this.request<{ repos: GitRepoSummary[] }>(
      `/workspaces/${workspaceId}/git/repos${qs ? `?${qs}` : ""}`,
    );
    return res.repos;
  }

  async getGitLog(
    workspaceId: string,
    repoPath: string,
    scope: "stack" | "history" = "stack",
    limit = 40,
    offset = 0,
  ): Promise<{ vcs: "git" | "jj"; commits: GitCommitSummary[]; hasMore: boolean }> {
    const q = new URLSearchParams({
      repo: repoPath,
      scope,
      limit: String(limit),
      offset: String(offset),
    });
    return this.request<{ vcs: "git" | "jj"; commits: GitCommitSummary[]; hasMore: boolean }>(
      `/workspaces/${workspaceId}/git/log?${q.toString()}`,
    );
  }

  async getGitDiff(
    workspaceId: string,
    repoPath: string,
    filePath: string,
    section: GitFileSection,
    oldPath?: string,
    baseRev?: string,
    rev?: string,
  ): Promise<GitFileDiff> {
    const q = new URLSearchParams({ repo: repoPath, file: filePath, section });
    if (oldPath) {
      q.set("oldPath", oldPath);
    }
    if (baseRev) {
      q.set("baseRev", baseRev);
    }
    if (rev) {
      q.set("rev", rev);
    }
    const res = await this.request<{ diff: GitFileDiff }>(
      `/workspaces/${workspaceId}/git/diff?${q.toString()}`,
    );
    return res.diff;
  }

  getGitFileBlobUrl(
    workspaceId: string,
    repoPath: string,
    filePath: string,
    side: "before" | "after",
    section: GitFileSection,
    oldPath?: string,
    baseRev?: string,
    rev?: string,
  ): string {
    const q = new URLSearchParams({
      repo: repoPath,
      file: filePath,
      side,
      section,
      token: this.connection.token,
    });
    if (oldPath) {
      q.set("oldPath", oldPath);
    }
    if (baseRev) {
      q.set("baseRev", baseRev);
    }
    if (rev) {
      q.set("rev", rev);
    }
    return `${this.baseUrl}/workspaces/${workspaceId}/git/file-blob?${q.toString()}`;
  }

  async commitJjToMain(
    workspaceId: string,
    repoPath: string,
    rev?: string,
  ): Promise<{ ok: true; baseBranch: string; changeId: string }> {
    return this.request<{ ok: true; baseBranch: string; changeId: string }>(
      `/workspaces/${workspaceId}/git/commit`,
      {
        method: "POST",
        body: JSON.stringify({ repo: repoPath, ...(rev ? { rev } : {}) }),
      },
    );
  }

  async checkoutJjCommit(
    workspaceId: string,
    repoPath: string,
    rev: string,
  ): Promise<{ ok: true; rev: string }> {
    return this.request<{ ok: true; rev: string }>(
      `/workspaces/${workspaceId}/git/checkout`,
      {
        method: "POST",
        body: JSON.stringify({ repo: repoPath, rev }),
      },
    );
  }

  async rebaseJjCommit(
    workspaceId: string,
    repoPath: string,
    sourceRev: string,
    destRev: string,
  ): Promise<{ ok: true; sourceRev: string; destRev: string }> {
    return this.request<{ ok: true; sourceRev: string; destRev: string }>(
      `/workspaces/${workspaceId}/git/rebase`,
      {
        method: "POST",
        body: JSON.stringify({ repo: repoPath, sourceRev, destRev }),
      },
    );
  }

  async abandonJjCommit(
    workspaceId: string,
    repoPath: string,
    rev: string,
  ): Promise<{ ok: true; rev: string }> {
    return this.request<{ ok: true; rev: string }>(
      `/workspaces/${workspaceId}/git/abandon`,
      {
        method: "POST",
        body: JSON.stringify({ repo: repoPath, rev }),
      },
    );
  }

  async forgetJjWorkspace(
    workspaceId: string,
    repoPath: string,
    workspaceName: string,
  ): Promise<{ ok: true; workspaceName: string }> {
    return this.request<{ ok: true; workspaceName: string }>(
      `/workspaces/${workspaceId}/git/forget-workspace`,
      {
        method: "POST",
        body: JSON.stringify({ repo: repoPath, workspaceName }),
      },
    );
  }

  async listSchedules(workspaceId?: string): Promise<Schedule[]> {
    const q = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    const res = await this.request<{ schedules: Schedule[] }>(`/schedules${q}`);
    return res.schedules;
  }

  async createSchedule(input: {
    workspaceId: string;
    sessionId?: string | null;
    name: string;
    prompt: string;
    cron: string;
    enabled?: boolean;
    cwd?: string | null;
    configOptions?: Record<string, string>;
  }): Promise<Schedule> {
    const res = await this.request<{ schedule: Schedule }>("/schedules", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return res.schedule;
  }

  async updateSchedule(
    scheduleId: string,
    patch: Partial<{
      workspaceId: string;
      sessionId: string | null;
      name: string;
      prompt: string;
      cron: string;
      enabled: boolean;
      cwd: string | null;
      configOptions: Record<string, string>;
    }>,
  ): Promise<Schedule> {
    const res = await this.request<{ schedule: Schedule }>(`/schedules/${scheduleId}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    return res.schedule;
  }

  async deleteSchedule(scheduleId: string): Promise<void> {
    await this.request<{ ok: boolean }>(`/schedules/${scheduleId}`, { method: "DELETE" });
  }

  async runScheduleNow(scheduleId: string): Promise<ScheduleRun> {
    const res = await this.request<{ run: ScheduleRun }>(`/schedules/${scheduleId}/run`, {
      method: "POST",
    });
    return res.run;
  }

  async listScheduleRuns(scheduleId: string, limit = 30): Promise<ScheduleRun[]> {
    const res = await this.request<{ runs: ScheduleRun[] }>(
      `/schedules/${scheduleId}/runs?limit=${limit}`,
    );
    return res.runs;
  }
}
