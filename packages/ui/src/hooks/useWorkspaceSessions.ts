import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  errorMessage,
  type AcpListedSession,
  type ChatBinding,
  type ChatPlatform,
  type PromptPayload,
  type SessionSummary,
  type SessionVcsStatus,
  type Workspace,
  type WorkspaceVcsStatus,
  type WorkspaceWorktree,
} from "@lagrange/shared";
import type { LagrangeClient } from "../api";
import type { DraftWorktreeSelection } from "../components/ChatView";
import type { PlatformAdapter } from "../platform";
import { readStorage, writeStorage } from "../utils";
import { INITIAL_MESSAGE_LIMIT } from "./useSessionEvents";

export function groupChatBindings(list: ChatBinding[]): Record<string, ChatBinding[]> {
  const map: Record<string, ChatBinding[]> = {};
  for (const b of list) {
    const existing = map[b.sessionId];
    if (existing) {
      existing.push(b);
    } else {
      map[b.sessionId] = [b];
    }
  }
  return map;
}

export function upsertSession(
  prev: SessionSummary[],
  incoming: SessionSummary,
): SessionSummary[] {
  const exists = prev.some((s) => s.id === incoming.id);
  const next = exists
    ? prev.map((s) => (s.id === incoming.id ? incoming : s))
    : [incoming, ...prev];
  return next.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function sortWorkspacesByIds(list: Workspace[], orderedIds: string[]): Workspace[] {
  const rank = new Map(orderedIds.map((id, idx) => [id, idx]));
  return [...list].sort(
    (a, b) =>
      (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
      (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );
}

interface UseWorkspaceSessionsOptions {
  client: LagrangeClient | null;
  platform: PlatformAdapter;
  isCompact: boolean;
  isMobile: boolean;
  sidePanelOpen: boolean;
  onResetToChat: (closeSidebarIfCompact?: boolean) => void;
  onOpenSideSession: () => void;
  runWithComposerFocus: (update: () => void) => void;
  focusComposerDelayed: () => void;
  onOpenImportModal: () => void;
  onBootError: (err: string) => void;
}

export function useWorkspaceSessions({
  client,
  platform,
  isCompact,
  isMobile,
  sidePanelOpen,
  onResetToChat,
  onOpenSideSession,
  runWithComposerFocus,
  focusComposerDelayed,
  onOpenImportModal,
  onBootError,
}: UseWorkspaceSessionsOptions) {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [vcsStatusByWs, setVcsStatusByWs] = useState<Record<string, WorkspaceVcsStatus>>({});
  const [vcsStatusBySession, setVcsStatusBySession] = useState<Record<string, SessionVcsStatus>>(
    {},
  );
  const [chatBindingsBySession, setChatBindingsBySession] = useState<
    Record<string, ChatBinding[]>
  >({});
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [selectedSideSessionId, setSelectedSideSessionId] = useState<string | null>(null);
  const [sideDraft, setSideDraft] = useState(false);
  const [sideDraftConfig, setSideDraftConfig] = useState<Record<string, string>>({});
  const [externalSessions, setExternalSessions] = useState<AcpListedSession[]>([]);
  const [loadingExternal, setLoadingExternal] = useState(false);
  const [draftWorkspaceId, setDraftWorkspaceId] = useState<string | null>(null);
  const [draftConfig, setDraftConfig] = useState<Record<string, string>>({});
  const [draftWorktrees, setDraftWorktrees] = useState<WorkspaceWorktree[]>([]);
  const [draftWorktree, setDraftWorktree] = useState<DraftWorktreeSelection>({ mode: "main" });

  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const openSideSessionIdRef = useRef<string | null>(null);
  const onBootErrorRef = useRef(onBootError);
  onBootErrorRef.current = onBootError;

  const fallbackConfigOptions = useMemo(() => {
    const source = sessions.find((s) => s.configOptions.length > 0)?.configOptions ?? [];
    return source
      .filter((opt) => opt.id !== "mode")
      .map((opt) => {
        if (
          opt.id === "thought_level" &&
          opt.options.some((choice) => choice.value === "medium")
        ) {
          return { ...opt, currentValue: "medium" };
        }
        return opt;
      });
  }, [sessions]);

  const visibleSessions = useMemo(() => {
    const archivedParentIds = new Set(
      sessions.filter((s) => !s.parentSessionId && s.archived).map((s) => s.id),
    );
    return sessions.filter(
      (s) => !s.parentSessionId || s.archived || !archivedParentIds.has(s.parentSessionId),
    );
  }, [sessions]);

  const activeSession = useMemo(() => {
    const found = sessions.find((s) => s.id === activeSessionId) ?? null;
    if (found && found.configOptions.length === 0 && fallbackConfigOptions.length > 0) {
      return { ...found, configOptions: fallbackConfigOptions };
    }
    return found;
  }, [sessions, activeSessionId, fallbackConfigOptions]);

  useEffect(() => {
    setSideDraft(false);
    setSideDraftConfig({});
  }, [activeSessionId]);

  const activeSideSessions = useMemo(() => {
    if (!activeSessionId) {
      return [];
    }
    return sessions.filter((s) => s.parentSessionId === activeSessionId && !s.archived);
  }, [sessions, activeSessionId]);

  const activeSideSession = useMemo(() => {
    if (!activeSessionId) {
      return null;
    }
    const selected = selectedSideSessionId
      ? (sessions.find(
          (s) => s.id === selectedSideSessionId && s.parentSessionId === activeSessionId,
        ) ?? null)
      : null;
    const found = selected ?? activeSideSessions[0] ?? null;
    if (found && found.configOptions.length === 0 && fallbackConfigOptions.length > 0) {
      return { ...found, configOptions: fallbackConfigOptions };
    }
    return found;
  }, [sessions, activeSessionId, activeSideSessions, selectedSideSessionId, fallbackConfigOptions]);

  const openSideSessionId = sidePanelOpen && !sideDraft ? (activeSideSession?.id ?? null) : null;
  openSideSessionIdRef.current = openSideSessionId;

  useEffect(() => {
    if (
      !client ||
      !openSideSessionId ||
      document.visibilityState === "hidden" ||
      !activeSideSession?.unread
    ) {
      return;
    }
    setSessions((prev) =>
      prev.map((s) => (s.id === openSideSessionId ? { ...s, unread: false } : s)),
    );
    void client.markRead(openSideSessionId);
  }, [client, openSideSessionId, activeSideSession?.unread]);

  const draftSideSession = useMemo<SessionSummary | null>(() => {
    if (!activeSession) {
      return null;
    }
    const baseConfig =
      activeSession.configOptions.length > 0
        ? activeSession.configOptions.filter((opt) => opt.id !== "mode")
        : fallbackConfigOptions;
    return {
      id: "__side_draft__",
      workspaceId: activeSession.workspaceId,
      acpSessionId: null,
      cwd: activeSession.cwd,
      parentSessionId: activeSession.id,
      title: "New side chat",
      status: "idle",
      unread: false,
      archived: false,
      pinned: false,
      pinnedOrder: null,
      resolved: false,
      queuedCount: 0,
      configOptions: baseConfig.map((opt) => ({
        ...opt,
        currentValue: sideDraftConfig[opt.id] ?? opt.currentValue,
      })),
      touchedFiles: [],
      pendingApproval: null,
      contextUsage: activeSession.contextUsage,
      createdAt: 0,
      updatedAt: 0,
    };
  }, [activeSession, fallbackConfigOptions, sideDraftConfig]);

  const activeWorkspace = useMemo(
    () =>
      workspaces.find((w) => w.id === activeSession?.workspaceId) ??
      (draftWorkspaceId ? workspaces.find((w) => w.id === draftWorkspaceId) : null) ??
      workspaces[0] ??
      null,
    [workspaces, activeSession, draftWorkspaceId],
  );

  const draftConfigOptions = useMemo(
    () =>
      fallbackConfigOptions.map((opt) => ({
        ...opt,
        currentValue: draftConfig[opt.id] ?? opt.currentValue,
      })),
    [fallbackConfigOptions, draftConfig],
  );

  const draftSession = useMemo<SessionSummary>(
    () => ({
      id: "__draft__",
      workspaceId: draftWorkspaceId ?? "",
      acpSessionId: null,
      cwd: null,
      title: "New conversation",
      status: "idle",
      unread: false,
      archived: false,
      pinned: false,
      pinnedOrder: null,
      resolved: false,
      queuedCount: 0,
      configOptions: draftConfigOptions,
      touchedFiles: [],
      pendingApproval: null,
      contextUsage: null,
      createdAt: 0,
      updatedAt: 0,
    }),
    [draftWorkspaceId, draftConfigOptions],
  );

  const hydrateSnapshot = useCallback(async (c: LagrangeClient) => {
    const [wsList, sessList, vcsSnapshot, chatList] = await Promise.all([
      c.listWorkspaces(),
      c.listSessions(),
      c.listWorkspaceVcsStatuses().catch(() => ({
        statuses: [] as WorkspaceVcsStatus[],
        sessionStatuses: [] as SessionVcsStatus[],
      })),
      c.listChatBindings().catch(() => [] as ChatBinding[]),
    ]);
    const currentActiveId = activeSessionIdRef.current;
    const clearUnread = Boolean(
      currentActiveId &&
        document.visibilityState !== "hidden" &&
        sessList.some((s) => s.id === currentActiveId && s.unread),
    );
    setWorkspaces(wsList);
    setVcsStatusByWs(Object.fromEntries(vcsSnapshot.statuses.map((st) => [st.workspaceId, st])));
    setVcsStatusBySession(
      Object.fromEntries(vcsSnapshot.sessionStatuses.map((st) => [st.sessionId, st])),
    );
    setChatBindingsBySession(groupChatBindings(chatList));
    setSessions(
      clearUnread
        ? sessList.map((s) => (s.id === currentActiveId ? { ...s, unread: false } : s))
        : sessList,
    );
    if (clearUnread && currentActiveId) {
      void c.markRead(currentActiveId);
    }
    return { wsList, sessList };
  }, []);

  // Subscribe to workspace/session WebSocket events and hydrate initial snapshot
  useEffect(() => {
    setWorkspaces([]);
    setSessions([]);
    setActiveSessionId(null);

    if (!client) {
      return;
    }

    let cancelled = false;

    const unsub = client.onMessage((msg) => {
      if (msg.type === "session_updated") {
        let incoming = msg.session;
        if (
          incoming.unread &&
          (incoming.id === activeSessionIdRef.current ||
            incoming.id === openSideSessionIdRef.current) &&
          document.visibilityState !== "hidden"
        ) {
          incoming = { ...incoming, unread: false };
          void client.markRead(incoming.id);
        }
        setSessions((prev) => upsertSession(prev, incoming));
      } else if (msg.type === "session_deleted") {
        setVcsStatusBySession((prev) => {
          if (!(msg.sessionId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[msg.sessionId];
          return next;
        });
        setSessions((prev) => {
          const remaining = prev.filter((s) => s.id !== msg.sessionId);
          setActiveSessionId((cur) => {
            if (cur !== msg.sessionId) {
              return cur;
            }
            const next = remaining.find((s) => !s.archived && !s.parentSessionId) ?? null;
            return next?.id ?? null;
          });
          return remaining;
        });
      } else if (msg.type === "workspace_updated") {
        setWorkspaces((prev) => {
          const exists = prev.some((w) => w.id === msg.workspace.id);
          return exists
            ? prev.map((w) => (w.id === msg.workspace.id ? msg.workspace : w))
            : [...prev, msg.workspace];
        });
      } else if (msg.type === "workspace_deleted") {
        setWorkspaces((prev) => prev.filter((w) => w.id !== msg.workspaceId));
        setDraftWorkspaceId((cur) => (cur === msg.workspaceId ? null : cur));
        setSessions((prev) => {
          const remaining = prev.filter((s) => s.workspaceId !== msg.workspaceId);
          setActiveSessionId((cur) => {
            if (!cur || remaining.some((s) => s.id === cur)) {
              return cur;
            }
            const next = remaining.find((s) => !s.archived && !s.parentSessionId) ?? null;
            return next?.id ?? null;
          });
          return remaining;
        });
      } else if (msg.type === "workspaces_reordered") {
        setWorkspaces((prev) => sortWorkspacesByIds(prev, msg.workspaceIds));
      } else if (msg.type === "workspace_vcs_updated") {
        setVcsStatusByWs((prev) => ({
          ...prev,
          [msg.status.workspaceId]: msg.status,
        }));
      } else if (msg.type === "session_vcs_updated") {
        setVcsStatusBySession((prev) => ({
          ...prev,
          [msg.status.sessionId]: msg.status,
        }));
      } else if (msg.type === "chat_bindings_updated") {
        setChatBindingsBySession(groupChatBindings(msg.bindings));
      }
    });

    void (async () => {
      try {
        const { wsList, sessList } = await hydrateSnapshot(client);
        if (cancelled) {
          return;
        }
        const savedSessionId = readStorage(sessionStorage, "lagrange:activeSessionId");
        const topLevel = sessList.filter((s) => !s.parentSessionId);
        const restored = savedSessionId ? topLevel.find((s) => s.id === savedSessionId) : undefined;
        const firstActive = restored ?? topLevel.find((s) => !s.archived) ?? topLevel[0];
        if (firstActive) {
          setActiveSessionId(firstActive.id);
        }
        void client.syncAcpSessions(wsList[0]?.id);
      } catch (err) {
        if (!cancelled) {
          onBootErrorRef.current(errorMessage(err));
        }
      }
    })();

    return () => {
      cancelled = true;
      unsub();
    };
  }, [client, hydrateSnapshot]);

  // Load available worktrees whenever a project is selected in draft new-session mode
  useEffect(() => {
    setDraftWorktree({ mode: "main" });
    if (!client || activeSessionId !== null || !draftWorkspaceId) {
      setDraftWorktrees([]);
      return;
    }
    let cancelled = false;
    void client
      .listWorktrees(draftWorkspaceId)
      .then((list) => {
        if (!cancelled) {
          setDraftWorktrees(list);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDraftWorktrees([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, activeSessionId, draftWorkspaceId]);

  useEffect(() => {
    writeStorage(sessionStorage, "lagrange:activeSessionId", activeSessionId);
  }, [activeSessionId]);

  const handleAddWorkspace = useCallback(async () => {
    if (!client || !platform.pickWorkspaceFolder) {
      return;
    }
    const folder = await platform.pickWorkspaceFolder();
    if (!folder) {
      return;
    }
    const ws = await client.addWorkspace(folder);
    setDraftWorkspaceId(ws.id);
    setActiveSessionId(null);
    onResetToChat(true);
    if (!isCompact) {
      focusComposerDelayed();
    }
  }, [client, platform, isCompact, onResetToChat, focusComposerDelayed]);

  const handleNewSession = useCallback(
    async (workspaceId?: string) => {
      if (!client) {
        return;
      }
      const targetWs = workspaceId
        ? (workspaces.find((w) => w.id === workspaceId) ?? null)
        : activeWorkspace;
      const nextDraftWsId = targetWs && targetWs.name !== "General" ? targetWs.id : null;
      runWithComposerFocus(() => {
        setDraftWorkspaceId(nextDraftWsId);
        setActiveSessionId(null);
        onResetToChat(true);
      });
    },
    [client, workspaces, activeWorkspace, onResetToChat, runWithComposerFocus],
  );

  const handlePickNewDraftProject = useCallback(async () => {
    if (!client || !platform.pickWorkspaceFolder) {
      return;
    }
    const folder = await platform.pickWorkspaceFolder();
    if (!folder) {
      return;
    }
    const ws = await client.addWorkspace(folder);
    setDraftWorkspaceId(ws.id);
    if (!isMobile) {
      focusComposerDelayed();
    }
  }, [client, platform, isMobile, focusComposerDelayed]);

  const handleSendDraftPrompt = useCallback(
    async (payload: PromptPayload) => {
      if (!client) {
        throw new Error("Not connected to Lagrange daemon.");
      }
      const initialConfig: Record<string, string> = {};
      for (const opt of draftConfigOptions) {
        initialConfig[opt.id] = opt.currentValue;
      }
      const createOpts =
        draftWorkspaceId && draftWorktree.mode === "new"
          ? { createWorktree: true, promptText: payload.text }
          : draftWorkspaceId && draftWorktree.mode === "existing"
            ? { cwd: draftWorktree.path }
            : undefined;
      const created = await client.createSession(
        draftWorkspaceId,
        undefined,
        initialConfig,
        createOpts,
      );
      setDraftWorktree({ mode: "main" });
      setSessions((prev) => upsertSession(prev, created));
      client.subscribeSession(created.id, 0, INITIAL_MESSAGE_LIMIT);
      setActiveSessionId(created.id);
      await client.sendPrompt(created.id, payload);
    },
    [client, draftWorkspaceId, draftConfigOptions, draftWorktree],
  );

  const handleSelectSession = useCallback(
    (session: SessionSummary) => {
      if (session.parentSessionId) {
        setActiveSessionId(session.parentSessionId);
        setSelectedSideSessionId(session.id);
        setSideDraft(false);
        onOpenSideSession();
        return;
      }
      runWithComposerFocus(() => {
        setActiveSessionId(session.id);
        setSelectedSideSessionId(null);
        onResetToChat(true);
      });
    },
    [onOpenSideSession, onResetToChat, runWithComposerFocus],
  );

  const pickNextActiveSession = useCallback(
    (excludeId: string, preferredWorkspaceId: string): string | null => {
      const next =
        visibleSessions.find(
          (s) =>
            !s.parentSessionId &&
            s.id !== excludeId &&
            !s.archived &&
            s.workspaceId === preferredWorkspaceId,
        ) ??
        visibleSessions.find((s) => !s.parentSessionId && s.id !== excludeId && !s.archived) ??
        null;
      return next?.id ?? null;
    },
    [visibleSessions],
  );

  const handleArchiveSession = useCallback(
    async (session: SessionSummary) => {
      if (!client) {
        return;
      }
      const nextArchived = !session.archived;
      await client.setSessionArchived(session.id, nextArchived);
      if (nextArchived && session.id === activeSessionId) {
        setActiveSessionId(pickNextActiveSession(session.id, session.workspaceId));
        onResetToChat(true);
      }
    },
    [client, activeSessionId, pickNextActiveSession, onResetToChat],
  );

  const handleToggleArchiveActive = useCallback(async () => {
    if (!activeSession) {
      return;
    }
    await handleArchiveSession(activeSession);
  }, [activeSession, handleArchiveSession]);

  const handleToggleResolveSession = useCallback(
    async (session: SessionSummary) => {
      if (!client) {
        return;
      }
      const nextResolved = !session.resolved;
      setSessions((prev) =>
        prev.map((s) => (s.id === session.id ? { ...s, resolved: nextResolved } : s)),
      );
      await client.setSessionResolved(session.id, nextResolved);
    },
    [client],
  );

  const handleToggleResolveActive = useCallback(async () => {
    if (!activeSession || activeSession.archived) {
      return;
    }
    await handleToggleResolveSession(activeSession);
  }, [activeSession, handleToggleResolveSession]);

  const handleTogglePinSession = useCallback(
    async (session: SessionSummary) => {
      if (!client) {
        return;
      }
      const nextPinned = !session.pinned;
      setSessions((prev) => {
        const maxOrder = prev.reduce(
          (max, s) => (s.pinned && s.pinnedOrder !== null ? Math.max(max, s.pinnedOrder) : max),
          -1,
        );
        return prev.map((s) =>
          s.id === session.id
            ? { ...s, pinned: nextPinned, pinnedOrder: nextPinned ? maxOrder + 1 : null }
            : s,
        );
      });
      await client.setSessionPinned(session.id, nextPinned);
    },
    [client],
  );

  const handleReorderPinnedSessions = useCallback(
    async (orderedIds: string[]) => {
      const rank = new Map(orderedIds.map((id, idx) => [id, idx]));
      setSessions((prev) =>
        prev.map((s) =>
          s.pinned && rank.has(s.id) ? { ...s, pinnedOrder: rank.get(s.id)! } : s,
        ),
      );
      if (client) {
        await client.reorderPinnedSessions(orderedIds);
      }
    },
    [client],
  );

  const handleRenameSession = useCallback(
    async (session: SessionSummary, title: string) => {
      if (!client) {
        return;
      }
      await client.renameSession(session.id, title);
    },
    [client],
  );

  const handleOpenSessionFolder = useCallback(
    (session: SessionSummary, workspace: Workspace) => {
      void platform.openFolder?.(session.cwd || workspace.path);
    },
    [platform],
  );

  const handleDeleteSession = useCallback(
    async (session: SessionSummary) => {
      if (!client) {
        return;
      }
      if (session.id === activeSessionId) {
        setActiveSessionId(pickNextActiveSession(session.id, session.workspaceId));
        onResetToChat(true);
      }
      await client.deleteSession(session.id);
    },
    [client, activeSessionId, pickNextActiveSession, onResetToChat],
  );

  const handleToggleChatPause = useCallback(
    async (session: SessionSummary, chatPlatform: ChatPlatform, paused: boolean) => {
      if (!client) {
        return;
      }
      const bindings = await client.setChatPaused(session.id, chatPlatform, paused);
      setChatBindingsBySession(groupChatBindings(bindings));
    },
    [client],
  );

  const handleUnbindChat = useCallback(
    async (session: SessionSummary, chatPlatform: ChatPlatform) => {
      if (!client) {
        return;
      }
      const bindings = await client.unbindChatSession(session.id, chatPlatform);
      setChatBindingsBySession(groupChatBindings(bindings));
    },
    [client],
  );

  const handleOpenWorkspaceFolder = useCallback(
    (workspace: Workspace) => {
      void platform.openFolder?.(workspace.path);
    },
    [platform],
  );

  const handleRenameWorkspace = useCallback(
    async (workspace: Workspace, name: string) => {
      if (!client) {
        return;
      }
      const updated = await client.renameWorkspace(workspace.id, name);
      setWorkspaces((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
    },
    [client],
  );

  const handleArchiveWorkspace = useCallback(
    async (workspace: Workspace, archived?: boolean) => {
      if (!client) {
        return;
      }
      const nextArchived = archived ?? !workspace.archived;
      const updated = await client.setWorkspaceArchived(workspace.id, nextArchived);
      setWorkspaces((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
      if (nextArchived) {
        if (activeSession?.workspaceId === workspace.id) {
          const archivedWsIds = new Set(
            workspaces.filter((w) => w.archived || w.id === workspace.id).map((w) => w.id),
          );
          const next =
            sessions.find(
              (s) => !s.parentSessionId && !archivedWsIds.has(s.workspaceId) && !s.archived,
            ) ?? null;
          setActiveSessionId(next?.id ?? null);
          onResetToChat(false);
        }
        if (draftWorkspaceId === workspace.id) {
          setDraftWorkspaceId(null);
        }
      }
    },
    [client, activeSession, workspaces, sessions, draftWorkspaceId, onResetToChat],
  );

  const handleDeleteWorkspace = useCallback(
    async (workspace: Workspace) => {
      if (!client) {
        return;
      }
      if (activeSession?.workspaceId === workspace.id) {
        const next =
          sessions.find(
            (s) => !s.parentSessionId && s.workspaceId !== workspace.id && !s.archived,
          ) ?? null;
        setActiveSessionId(next?.id ?? null);
        onResetToChat(false);
      }
      if (draftWorkspaceId === workspace.id) {
        setDraftWorkspaceId(null);
      }
      await client.deleteWorkspace(workspace.id);
    },
    [client, activeSession, sessions, draftWorkspaceId, onResetToChat],
  );

  const handleReorderWorkspaces = useCallback(
    async (orderedIds: string[]) => {
      setWorkspaces((prev) => sortWorkspacesByIds(prev, orderedIds));
      if (client) {
        const updated = await client.reorderWorkspaces(orderedIds);
        setWorkspaces(updated);
      }
    },
    [client],
  );

  const handleOpenImport = useCallback(async () => {
    if (!client) {
      return;
    }
    onOpenImportModal();
    setLoadingExternal(true);
    try {
      const list = await client.listAcpSessions(activeWorkspace?.id);
      setExternalSessions(list);
    } finally {
      setLoadingExternal(false);
    }
  }, [client, activeWorkspace, onOpenImportModal]);

  const handleImportSession = useCallback(
    async (ext: AcpListedSession) => {
      if (!client) {
        return;
      }
      let targetWsId = activeWorkspace?.id;
      if (!targetWsId && platform.pickWorkspaceFolder) {
        const folder = await platform.pickWorkspaceFolder();
        if (!folder) {
          return;
        }
        const ws = await client.addWorkspace(folder);
        targetWsId = ws.id;
      }
      if (!targetWsId) {
        return;
      }
      const imported = await client.importAcpSession(
        targetWsId,
        ext.sessionId,
        ext.title,
        ext.updatedAt,
      );
      setActiveSessionId(imported.id);
      onResetToChat(true);
    },
    [client, activeWorkspace, platform, onResetToChat],
  );

  const setDraftConfigValue = useCallback(async (configId: string, value: string) => {
    setDraftConfig((prev) => ({ ...prev, [configId]: value }));
  }, []);

  const handleSendActivePrompt = useCallback(
    async (payload: PromptPayload) => {
      if (client && activeSessionId) {
        await client.sendPrompt(activeSessionId, payload);
      }
    },
    [client, activeSessionId],
  );

  const handleCancelActive = useCallback(async () => {
    if (client && activeSessionId) {
      await client.cancelSession(activeSessionId);
    }
  }, [client, activeSessionId]);

  const handleSetActiveConfig = useCallback(
    async (configId: string, value: string) => {
      if (client && activeSessionId) {
        await client.setConfigOption(activeSessionId, configId, value);
      }
    },
    [client, activeSessionId],
  );

  const handleResolveActivePermission = useCallback(
    async (requestId: string, optionId: string) => {
      if (client && activeSessionId) {
        await client.resolvePermission(activeSessionId, requestId, optionId);
      }
    },
    [client, activeSessionId],
  );

  const setSideDraftConfigValue = useCallback(async (configId: string, value: string) => {
    setSideDraftConfig((prev) => ({ ...prev, [configId]: value }));
  }, []);

  const handleSendSideDraftPrompt = useCallback(
    async (payload: PromptPayload) => {
      if (!client || !activeSessionId) {
        throw new Error("Not connected to Lagrange daemon.");
      }
      const forked = await client.forkSession(activeSessionId, true);
      setSessions((prev) => upsertSession(prev, forked));
      setSelectedSideSessionId(forked.id);
      setSideDraft(false);
      client.subscribeSession(forked.id, 0, INITIAL_MESSAGE_LIMIT);
      for (const [configId, value] of Object.entries(sideDraftConfig)) {
        const parentVal = activeSession?.configOptions.find((o) => o.id === configId)?.currentValue;
        if (value !== parentVal) {
          await client.setConfigOption(forked.id, configId, value);
        }
      }
      setSideDraftConfig({});
      await client.sendPrompt(forked.id, payload);
    },
    [client, activeSessionId, activeSession, sideDraftConfig],
  );

  const activeSideSessionId = activeSideSession?.id ?? null;

  const handleSendSidePrompt = useCallback(
    async (payload: PromptPayload) => {
      if (client && activeSideSessionId) {
        await client.sendPrompt(activeSideSessionId, payload);
      }
    },
    [client, activeSideSessionId],
  );

  const handleCancelSide = useCallback(async () => {
    if (client && activeSideSessionId) {
      await client.cancelSession(activeSideSessionId);
    }
  }, [client, activeSideSessionId]);

  const handleSetSideConfig = useCallback(
    async (configId: string, value: string) => {
      if (client && activeSideSessionId) {
        await client.setConfigOption(activeSideSessionId, configId, value);
      }
    },
    [client, activeSideSessionId],
  );

  const handleResolveSidePermission = useCallback(
    async (requestId: string, optionId: string) => {
      if (client && activeSideSessionId) {
        await client.resolvePermission(activeSideSessionId, requestId, optionId);
      }
    },
    [client, activeSideSessionId],
  );

  return {
    workspaces,
    vcsStatusByWs,
    vcsStatusBySession,
    chatBindingsBySession,
    sessions: visibleSessions,
    activeSessionId,
    activeSession,
    activeSideSessions,
    activeSideSession,
    setSelectedSideSessionId,
    sideDraft,
    setSideDraft,
    draftSideSession,
    setSideDraftConfigValue,
    activeWorkspace,
    draftWorkspaceId,
    setDraftWorkspaceId,
    draftSession,
    draftWorktrees,
    draftWorktree,
    setDraftWorktree,
    setDraftConfigValue,
    externalSessions,
    loadingExternal,
    hydrateSnapshot,
    handleAddWorkspace,
    handleNewSession,
    handlePickNewDraftProject,
    handleSendDraftPrompt,
    handleSelectSession,
    handleArchiveSession,
    handleToggleArchiveActive,
    handleToggleResolveSession,
    handleToggleResolveActive,
    handleTogglePinSession,
    handleReorderPinnedSessions,
    handleRenameSession,
    handleOpenSessionFolder,
    handleDeleteSession,
    handleToggleChatPause,
    handleUnbindChat,
    handleOpenWorkspaceFolder,
    handleRenameWorkspace,
    handleArchiveWorkspace,
    handleDeleteWorkspace,
    handleReorderWorkspaces,
    handleOpenImport,
    handleImportSession,
    handleSendActivePrompt,
    handleCancelActive,
    handleSetActiveConfig,
    handleResolveActivePermission,
    handleSendSideDraftPrompt,
    handleSendSidePrompt,
    handleCancelSide,
    handleSetSideConfig,
    handleResolveSidePermission,
  };
}
