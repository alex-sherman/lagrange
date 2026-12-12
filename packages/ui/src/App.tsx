import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AcpListedSession,
  PromptPayload,
  SessionEvent,
  SessionSummary,
  Workspace,
  WorkspaceVcsStatus,
  WorkspaceWorktree,
} from "@lagrange/shared";
import { LagrangeClient } from "./api";
import { ArtifactsView } from "./components/ArtifactsView";
import { ChatView, type DraftWorktreeSelection } from "./components/ChatView";
import { ConnectionScreen } from "./components/ConnectionScreen";
import { MobileConnectModal } from "./components/MobileConnectModal";
import { QuickSwitcher, type PaletteCommand } from "./components/QuickSwitcher";
import { ReviewView, type ReviewComment } from "./components/ReviewView";
import { Sidebar } from "./components/Sidebar";
import { PlatformProvider, type DaemonConnection, type PlatformAdapter } from "./platform";

type MainMode = "chat" | "review" | "artifacts";
type ModalMode = null | "sessions" | "commands" | "import" | "mobile-info";

const INITIAL_MESSAGE_LIMIT = 20;

interface AppCommand extends PaletteCommand {
  hotkey?: { key: string; shift?: boolean; alt?: boolean };
  onHotkey?: () => void;
}

function sortWorkspacesByIds(list: Workspace[], orderedIds: string[]): Workspace[] {
  const rank = new Map(orderedIds.map((id, idx) => [id, idx]));
  return [...list].sort(
    (a, b) =>
      (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
      (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(query).matches : false,
  );

  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);

  return matches;
}

function useIsCompactViewport(forceMobile: boolean): boolean {
  const isNarrow = useMediaQuery("(max-width: 820px)");
  return forceMobile || isNarrow;
}

export interface AppProps {
  platform: PlatformAdapter;
}

export function App({ platform }: AppProps) {
  return (
    <PlatformProvider value={platform}>
      <AppInner platform={platform} />
    </PlatformProvider>
  );
}

function AppInner({ platform }: AppProps) {
  const isMobile = platform.kind === "mobile";
  const isCompact = useIsCompactViewport(isMobile);
  const isTabletOrWider = useMediaQuery("(min-width: 700px)");
  const shouldAutoFocusComposer = !isMobile || isTabletOrWider;

  const [connection, setConnection] = useState<DaemonConnection | null>(null);
  const [connectionLoaded, setConnectionLoaded] = useState(false);
  const [editingConnection, setEditingConnection] = useState(false);
  const [client, setClient] = useState<LagrangeClient | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [vcsStatusByWs, setVcsStatusByWs] = useState<Record<string, WorkspaceVcsStatus>>({});
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [eventsBySession, setEventsBySession] = useState<Record<string, SessionEvent[]>>({});
  const [hasMoreBySession, setHasMoreBySession] = useState<Record<string, boolean>>({});
  const [loadingOlderBySession, setLoadingOlderBySession] = useState<Record<string, boolean>>({});

  const [sidebarOpen, setSidebarOpen] = useState(!isCompact);
  const [mainMode, setMainMode] = useState<MainMode>(() => {
    try {
      const saved = sessionStorage.getItem("lagrange:mainMode");
      if (saved === "review" || saved === "artifacts") {
        return saved;
      }
      return "chat";
    } catch {
      return "chat";
    }
  });
  const [selectedArtifactName, setSelectedArtifactName] = useState<string | null>(null);
  const [modalMode, setModalMode] = useState<ModalMode>(null);
  const [externalSessions, setExternalSessions] = useState<AcpListedSession[]>([]);
  const [loadingExternal, setLoadingExternal] = useState(false);
  const [draftWorkspaceId, setDraftWorkspaceId] = useState<string | null>(null);
  const [draftConfig, setDraftConfig] = useState<Record<string, string>>({});
  const [draftWorktrees, setDraftWorktrees] = useState<WorkspaceWorktree[]>([]);
  const [draftWorktree, setDraftWorktree] = useState<DraftWorktreeSelection>({ mode: "main" });
  const [reviewCommentsByWs, setReviewCommentsByWs] = useState<Record<string, ReviewComment[]>>(
    {},
  );

  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const pendingEventsRef = useRef<SessionEvent[]>([]);
  const rafRef = useRef<number | null>(null);
  const eventsRef = useRef<Record<string, SessionEvent[]>>({});
  eventsRef.current = eventsBySession;
  const loadingOlderRef = useRef<Set<string>>(new Set());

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
  const activeSession = useMemo(() => {
    const found = sessions.find((s) => s.id === activeSessionId) ?? null;
    if (found && found.configOptions.length === 0 && fallbackConfigOptions.length > 0) {
      return { ...found, configOptions: fallbackConfigOptions };
    }
    return found;
  }, [sessions, activeSessionId, fallbackConfigOptions]);
  const activeWorkspace = useMemo(
    () =>
      workspaces.find((w) => w.id === activeSession?.workspaceId) ??
      (draftWorkspaceId ? workspaces.find((w) => w.id === draftWorkspaceId) : null) ??
      workspaces[0] ??
      null,
    [workspaces, activeSession, draftWorkspaceId],
  );
  const draftConfigOptions = useMemo(() => {
    return fallbackConfigOptions.map((opt) => ({
      ...opt,
      currentValue: draftConfig[opt.id] ?? opt.currentValue,
    }));
  }, [fallbackConfigOptions, draftConfig]);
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

  // Resolve initial connection from platform adapter
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const conn = await platform.getConnection();
        if (!cancelled) {
          setConnection(conn);
          setConnectionLoaded(true);
        }
      } catch (err) {
        if (!cancelled) {
          setBootError(err instanceof Error ? err.message : String(err));
          setConnectionLoaded(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [platform]);

  const hydrateSnapshot = useCallback(async (c: LagrangeClient) => {
    const activeId = activeSessionIdRef.current;
    const existingEvents = activeId ? (eventsRef.current[activeId] ?? []) : [];
    const lastSeq = existingEvents[existingEvents.length - 1]?.seq ?? 0;

    const [wsList, sessList, vcsList, missedPage] = await Promise.all([
      c.listWorkspaces(),
      c.listSessions(),
      c.listWorkspaceVcsStatuses().catch(() => [] as WorkspaceVcsStatus[]),
      activeId && lastSeq > 0
        ? c.listEventsPage(activeId, { since: lastSeq }).catch(() => null)
        : Promise.resolve(null),
    ]);
    const currentActiveId = activeSessionIdRef.current;
    const clearUnread = Boolean(
      currentActiveId &&
        document.visibilityState !== "hidden" &&
        sessList.some((s) => s.id === currentActiveId && s.unread),
    );
    setWorkspaces(wsList);
    setVcsStatusByWs(Object.fromEntries(vcsList.map((st) => [st.workspaceId, st])));
    setSessions(
      clearUnread
        ? sessList.map((s) => (s.id === currentActiveId ? { ...s, unread: false } : s))
        : sessList,
    );
    if (activeId && missedPage && missedPage.events.length > 0) {
      setEventsBySession((prev) => {
        const cur = prev[activeId] ?? [];
        const seen = new Set(cur.map((e) => e.seq));
        const fresh = missedPage.events.filter((e) => !seen.has(e.seq));
        return fresh.length > 0 ? { ...prev, [activeId]: [...cur, ...fresh] } : prev;
      });
    }
    if (clearUnread && currentActiveId) {
      void c.markRead(currentActiveId);
    }
    return { wsList, sessList };
  }, []);

  // Boot: connect to daemon whenever connection changes
  useEffect(() => {
    if (!connection) {
      setClient(null);
      return;
    }

    let cancelled = false;
    let instance: LagrangeClient | null = null;
    let unsub: (() => void) | null = null;

    setBootError(null);
    setWorkspaces([]);
    setSessions([]);
    setActiveSessionId(null);
    setEventsBySession({});
    setHasMoreBySession({});

    void (async () => {
      try {
        instance = new LagrangeClient(connection);

        const flushPendingEvents = () => {
          rafRef.current = null;
          const batch = pendingEventsRef.current;
          if (batch.length === 0) return;
          pendingEventsRef.current = [];
          setEventsBySession((prev) => {
            let next: Record<string, SessionEvent[]> | null = null;
            const cloned = new Set<string>();
            for (const ev of batch) {
              const map = next ?? prev;
              const cur = map[ev.sessionId] ?? [];
              const lastSeq = cur[cur.length - 1]?.seq ?? 0;
              if (ev.seq <= lastSeq) continue;
              if (!next) next = { ...prev };
              if (!cloned.has(ev.sessionId)) {
                next[ev.sessionId] = [...cur];
                cloned.add(ev.sessionId);
              }
              next[ev.sessionId]!.push(ev);
            }
            return next ?? prev;
          });
        };

        const enqueueEvents = (items: SessionEvent[]) => {
          if (items.length === 0) return;
          pendingEventsRef.current.push(...items);
          if (rafRef.current === null) {
            rafRef.current = requestAnimationFrame(flushPendingEvents);
          }
        };

        unsub = instance.onMessage((msg) => {
          if (msg.type === "session_event") {
            enqueueEvents([msg.event]);
          } else if (msg.type === "session_events") {
            if (msg.replace) {
              pendingEventsRef.current = pendingEventsRef.current.filter(
                (e) => e.sessionId !== msg.sessionId,
              );
              setEventsBySession((prev) => ({ ...prev, [msg.sessionId]: msg.events }));
              setHasMoreBySession((prev) => ({ ...prev, [msg.sessionId]: Boolean(msg.hasMore) }));
            } else {
              enqueueEvents(msg.events);
            }
          } else if (msg.type === "session_updated") {
            let incoming = msg.session;
            if (
              incoming.unread &&
              incoming.id === activeSessionIdRef.current &&
              document.visibilityState !== "hidden"
            ) {
              incoming = { ...incoming, unread: false };
              void instance?.markRead(incoming.id);
            }
            setSessions((prev) => {
              const exists = prev.some((s) => s.id === incoming.id);
              const next = exists
                ? prev.map((s) => (s.id === incoming.id ? incoming : s))
                : [incoming, ...prev];
              return next.sort((a, b) => b.updatedAt - a.updatedAt);
            });
          } else if (msg.type === "session_deleted") {
            setSessions((prev) => {
              const remaining = prev.filter((s) => s.id !== msg.sessionId);
              setActiveSessionId((cur) => {
                if (cur !== msg.sessionId) {
                  return cur;
                }
                const next = remaining.find((s) => !s.archived) ?? null;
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
            setSessions((prev) => prev.filter((s) => s.workspaceId !== msg.workspaceId));
          } else if (msg.type === "workspaces_reordered") {
            setWorkspaces((prev) => sortWorkspacesByIds(prev, msg.workspaceIds));
          } else if (msg.type === "workspace_vcs_updated") {
            setVcsStatusByWs((prev) => ({
              ...prev,
              [msg.status.workspaceId]: msg.status,
            }));
          }
        });

        instance.connect();
        if (cancelled) return;
        setClient(instance);

        const { wsList, sessList } = await hydrateSnapshot(instance);
        if (cancelled) return;
        let savedSessionId: string | null = null;
        try {
          savedSessionId = sessionStorage.getItem("lagrange:activeSessionId");
        } catch {
          savedSessionId = null;
        }
        const restored = savedSessionId ? sessList.find((s) => s.id === savedSessionId) : undefined;
        const firstActive = restored ?? sessList.find((s) => !s.archived) ?? sessList[0];
        if (firstActive) {
          setActiveSessionId(firstActive.id);
        }
        void instance.syncAcpSessions(wsList[0]?.id);
      } catch (err) {
        if (!cancelled) {
          setBootError(err instanceof Error ? err.message : String(err));
        }
      }
    })();

    return () => {
      cancelled = true;
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      unsub?.();
      instance?.disconnect();
    };
  }, [connection, hydrateSnapshot]);

  const subscribeWithLastSeq = useCallback((c: LagrangeClient, sessionId: string) => {
    const existing = eventsRef.current[sessionId] ?? [];
    const lastSeq = existing[existing.length - 1]?.seq ?? 0;
    c.subscribeSession(sessionId, lastSeq, lastSeq === 0 ? INITIAL_MESSAGE_LIMIT : undefined);
  }, []);

  const handleLoadOlder = useCallback(
    async (sessionId: string) => {
      if (!client || loadingOlderRef.current.has(sessionId)) {
        return;
      }
      const existing = eventsRef.current[sessionId] ?? [];
      const oldestSeq = existing[0]?.seq;
      if (!oldestSeq) {
        return;
      }
      loadingOlderRef.current.add(sessionId);
      setLoadingOlderBySession((prev) => ({ ...prev, [sessionId]: true }));
      try {
        const page = await client.listEventsPage(sessionId, {
          before: oldestSeq,
          limit: INITIAL_MESSAGE_LIMIT,
        });
        if (page.events.length > 0) {
          setEventsBySession((prev) => {
            const cur = prev[sessionId] ?? [];
            const seen = new Set(cur.map((e) => e.seq));
            const older = page.events.filter((e) => !seen.has(e.seq));
            if (older.length === 0) {
              return prev;
            }
            return { ...prev, [sessionId]: [...older, ...cur] };
          });
        }
        setHasMoreBySession((prev) => ({ ...prev, [sessionId]: page.hasMore }));
      } finally {
        loadingOlderRef.current.delete(sessionId);
        setLoadingOlderBySession((prev) => ({ ...prev, [sessionId]: false }));
      }
    },
    [client],
  );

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
    try {
      if (activeSessionId) {
        sessionStorage.setItem("lagrange:activeSessionId", activeSessionId);
      } else {
        sessionStorage.removeItem("lagrange:activeSessionId");
      }
      sessionStorage.setItem("lagrange:mainMode", mainMode);
    } catch {
      // Ignore storage errors
    }
  }, [activeSessionId, mainMode]);

  // Subscribe to active session's event stream & mark read (unsubscribe on switch)
  useEffect(() => {
    if (!client || !activeSessionId) return;
    subscribeWithLastSeq(client, activeSessionId);
    void client.markRead(activeSessionId);
    return () => {
      client.unsubscribeSession(activeSessionId);
    };
  }, [client, activeSessionId, subscribeWithLastSeq]);

  const focusComposer = useCallback((stateUpdate?: () => void) => {
    stateUpdate?.();
    const el = composerRef.current;
    if (!el) {
      return;
    }
    // Un-hide the mounted ChatView synchronously inside the user gesture so iOS/iPadOS WebKit allows focus().
    const chatView = el.closest<HTMLElement>(".chat-view");
    if (chatView && chatView.style.display === "none") {
      chatView.style.display = "";
    }
    el.focus();
  }, []);

  // Focus the chat composer whenever returning to chat mode on desktop or tablet
  useEffect(() => {
    if (shouldAutoFocusComposer && mainMode === "chat" && !modalMode) {
      composerRef.current?.focus();
    }
  }, [shouldAutoFocusComposer, mainMode, activeSessionId, modalMode]);

  // Refresh daemon state and replay missed events when resuming from background or reconnecting
  useEffect(() => {
    if (!client) return;
    let lastRefresh = 0;
    const refresh = () => {
      if (document.visibilityState === "hidden" || Date.now() - lastRefresh < 1500) return;
      lastRefresh = Date.now();
      client.ensureConnected();
      if (activeSessionId) {
        subscribeWithLastSeq(client, activeSessionId);
      }
      void hydrateSnapshot(client).catch(() => {});
    };
    const unsubOpen = client.onOpen(() => void hydrateSnapshot(client).catch(() => {}));
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      unsubOpen();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [client, activeSessionId, subscribeWithLastSeq, hydrateSnapshot]);

  const handleAddWorkspace = useCallback(async () => {
    if (!client || !platform.pickWorkspaceFolder) return;
    const folder = await platform.pickWorkspaceFolder();
    if (!folder) return;
    const ws = await client.addWorkspace(folder);
    setDraftWorkspaceId(ws.id);
    setActiveSessionId(null);
    setMainMode("chat");
    if (isCompact) {
      setSidebarOpen(false);
    } else {
      setTimeout(() => composerRef.current?.focus(), 30);
    }
  }, [client, platform, isCompact]);

  const handleNewSession = useCallback(
    async (workspaceId?: string) => {
      if (!client) return;
      const targetWs = workspaceId
        ? workspaces.find((w) => w.id === workspaceId) ?? null
        : activeWorkspace;
      const nextDraftWsId = targetWs && targetWs.name !== "General" ? targetWs.id : null;
      const update = () => {
        setDraftWorkspaceId(nextDraftWsId);
        setActiveSessionId(null);
        setMainMode("chat");
        if (isCompact) {
          setSidebarOpen(false);
        }
      };
      if (shouldAutoFocusComposer) {
        focusComposer(update);
      } else {
        update();
      }
    },
    [client, workspaces, activeWorkspace, isCompact, shouldAutoFocusComposer, focusComposer],
  );

  const handlePickNewDraftProject = useCallback(async () => {
    if (!client || !platform.pickWorkspaceFolder) return;
    const folder = await platform.pickWorkspaceFolder();
    if (!folder) return;
    const ws = await client.addWorkspace(folder);
    setDraftWorkspaceId(ws.id);
    if (!isMobile) {
      setTimeout(() => composerRef.current?.focus(), 30);
    }
  }, [client, platform, isMobile]);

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
      setSessions((prev) => {
        const exists = prev.some((s) => s.id === created.id);
        const next = exists ? prev.map((s) => (s.id === created.id ? created : s)) : [created, ...prev];
        return next.sort((a, b) => b.updatedAt - a.updatedAt);
      });
      client.subscribeSession(created.id, 0, INITIAL_MESSAGE_LIMIT);
      setActiveSessionId(created.id);
      await client.sendPrompt(created.id, payload);
    },
    [client, draftWorkspaceId, draftConfigOptions, draftWorktree],
  );

  const handleSelectSession = useCallback(
    (session: SessionSummary) => {
      const update = () => {
        setActiveSessionId(session.id);
        setMainMode("chat");
        if (isCompact) {
          setSidebarOpen(false);
        }
      };
      if (shouldAutoFocusComposer) {
        focusComposer(update);
      } else {
        update();
      }
    },
    [isCompact, shouldAutoFocusComposer, focusComposer],
  );

  const pickNextActiveSession = useCallback(
    (excludeId: string, preferredWorkspaceId: string): string | null => {
      const next =
        sessions.find(
          (s) => s.id !== excludeId && !s.archived && s.workspaceId === preferredWorkspaceId,
        ) ??
        sessions.find((s) => s.id !== excludeId && !s.archived) ??
        null;
      return next?.id ?? null;
    },
    [sessions],
  );

  const handleArchiveSession = useCallback(
    async (session: SessionSummary) => {
      if (!client) return;
      const nextArchived = !session.archived;
      await client.setSessionArchived(session.id, nextArchived);
      if (nextArchived && session.id === activeSessionId) {
        setActiveSessionId(pickNextActiveSession(session.id, session.workspaceId));
      }
    },
    [client, activeSessionId, pickNextActiveSession],
  );

  const handleToggleArchiveActive = useCallback(async () => {
    if (!activeSession) return;
    await handleArchiveSession(activeSession);
  }, [activeSession, handleArchiveSession]);

  const handleRenameSession = useCallback(
    async (session: SessionSummary, title: string) => {
      if (!client) return;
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
      if (!client) return;
      if (session.id === activeSessionId) {
        setActiveSessionId(pickNextActiveSession(session.id, session.workspaceId));
      }
      await client.deleteSession(session.id);
    },
    [client, activeSessionId, pickNextActiveSession],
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
    if (!client) return;
    setModalMode("import");
    setLoadingExternal(true);
    try {
      const list = await client.listAcpSessions(activeWorkspace?.id);
      setExternalSessions(list);
    } finally {
      setLoadingExternal(false);
    }
  }, [client, activeWorkspace]);

  const handleImportSession = useCallback(
    async (ext: AcpListedSession) => {
      if (!client) return;
      let targetWsId = activeWorkspace?.id;
      if (!targetWsId && platform.pickWorkspaceFolder) {
        const folder = await platform.pickWorkspaceFolder();
        if (!folder) return;
        const ws = await client.addWorkspace(folder);
        targetWsId = ws.id;
      }
      if (!targetWsId) return;
      const imported = await client.importAcpSession(
        targetWsId,
        ext.sessionId,
        ext.title,
        ext.updatedAt,
      );
      setActiveSessionId(imported.id);
      setMainMode("chat");
    },
    [client, activeWorkspace, platform],
  );

  const handleSaveConnection = useCallback(
    async (conn: DaemonConnection) => {
      if (platform.saveConnection) {
        await platform.saveConnection(conn);
      }
      setConnection(conn);
      setEditingConnection(false);
      setBootError(null);
    },
    [platform],
  );

  const commands = useMemo<AppCommand[]>(() => {
    const list: AppCommand[] = [
      {
        id: "switch-session",
        label: "Switch Session",
        shortcut: "Ctrl+K",
        hotkey: { key: "k" },
        run: () => setModalMode("sessions"),
        onHotkey: () => setModalMode((m) => (m === "sessions" ? null : "sessions")),
      },
      {
        id: "import-antigravity",
        label: "Import Antigravity Conversation",
        run: () => void handleOpenImport(),
      },
      {
        id: "toggle-review",
        label: "Toggle Chat / Multi-Repo Review",
        shortcut: "Ctrl+G",
        hotkey: { key: "g" },
        run: () => {
          if (mainMode === "review") {
            if (shouldAutoFocusComposer) {
              focusComposer(() => setMainMode("chat"));
            } else {
              setMainMode("chat");
            }
          } else {
            setMainMode("review");
          }
        },
      },
      {
        id: "toggle-artifacts",
        label: "Toggle Artifacts Viewer",
        shortcut: "Ctrl+T",
        hotkey: { key: "t" },
        run: () => {
          if (mainMode === "artifacts") {
            if (shouldAutoFocusComposer) {
              focusComposer(() => setMainMode("chat"));
            } else {
              setMainMode("chat");
            }
          } else if (activeSessionId) {
            setMainMode("artifacts");
          }
        },
      },
      {
        id: "toggle-sidebar",
        label: "Toggle Sidebar",
        shortcut: "Ctrl+B",
        hotkey: { key: "b" },
        run: () => setSidebarOpen((o) => !o),
      },
      {
        id: "new-session",
        label: "New Session in Active Workspace",
        shortcut: "Ctrl+N",
        hotkey: { key: "n" },
        run: () => void handleNewSession(),
      },
    ];

    if (platform.pickWorkspaceFolder) {
      list.push({
        id: "add-workspace",
        label: "Add Workspace Folder",
        shortcut: "Ctrl+Shift+N",
        hotkey: { key: "n", shift: true },
        run: () => void handleAddWorkspace(),
      });
    }

    if (!isMobile) {
      list.push({
        id: "mobile-lan-info",
        label: "Pair Mobile App (QR / LAN)",
        run: () => setModalMode("mobile-info"),
      });
    } else {
      list.push({
        id: "change-daemon",
        label: "Change Daemon Connection",
        run: () => setEditingConnection(true),
      });
    }

    list.push(
      {
        id: "focus-composer",
        label: "Focus Prompt Composer",
        shortcut: "Ctrl+L",
        hotkey: { key: "l" },
        run: () => {
          focusComposer(() => setMainMode("chat"));
        },
      },
      {
        id: "archive-session",
        label: activeSession?.archived ? "Unarchive Active Conversation" : "Archive Active Conversation",
        shortcut: "Ctrl+Alt+A",
        hotkey: { key: "a", alt: true },
        run: () => void handleToggleArchiveActive(),
      },
      {
        id: "cancel-turn",
        label: "Cancel Active Agent Turn",
        shortcut: "Ctrl+.",
        hotkey: { key: "." },
        run: () => {
          if (client && activeSessionId) void client.cancelSession(activeSessionId);
        },
      },
    );

    return list;
  }, [
    handleNewSession,
    handleAddWorkspace,
    handleOpenImport,
    handleToggleArchiveActive,
    client,
    activeSessionId,
    activeSession?.archived,
    platform.pickWorkspaceFolder,
    isMobile,
    mainMode,
    shouldAutoFocusComposer,
    focusComposer,
  ]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && modalMode) {
        e.preventDefault();
        setModalMode(null);
        return;
      }

      const ctrl = e.ctrlKey || e.metaKey;
      if (!ctrl) return;

      const key = e.key.toLowerCase();
      if (key === "p" && e.shiftKey && !e.altKey) {
        e.preventDefault();
        setModalMode((m) => (m === "commands" ? null : "commands"));
        return;
      }

      const cmd = commands.find((c) => {
        if (!c.hotkey) return false;
        if (Boolean(c.hotkey.shift) !== e.shiftKey) return false;
        if (Boolean(c.hotkey.alt) !== e.altKey) return false;
        if (c.hotkey.key === key) return true;
        if (c.hotkey.alt && c.hotkey.key.length === 1 && /^[a-z]$/.test(c.hotkey.key)) {
          return e.code === `Key${c.hotkey.key.toUpperCase()}`;
        }
        return false;
      });
      if (cmd) {
        e.preventDefault();
        (cmd.onHotkey ?? cmd.run)();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalMode, commands]);

  if (!connectionLoaded) {
    return (
      <div className="empty-state">
        <div style={{ color: "var(--text-muted)" }}>Starting Lagrange...</div>
      </div>
    );
  }

  if (isMobile && (!connection || editingConnection || bootError)) {
    return (
      <ConnectionScreen
        initialConnection={connection}
        initialError={bootError}
        canCancel={Boolean(connection && !bootError)}
        onConnected={(conn) => void handleSaveConnection(conn)}
        onCancel={() => setEditingConnection(false)}
      />
    );
  }

  if (bootError) {
    return (
      <div className="empty-state">
        <div style={{ color: "var(--danger)", fontWeight: 600 }}>Failed to connect to Lagrange daemon</div>
        <div style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}>{bootError}</div>
      </div>
    );
  }

  return (
    <div className={`app-shell${isMobile ? " platform-mobile" : ""}${isCompact ? " layout-compact" : ""}`}>
      <header
        className="topbar"
        onDoubleClick={() => void platform.windowControls?.toggleMaximize()}
      >
        <div className="topbar-left">
          {isCompact && (
            <button
              type="button"
              className="topbar-nav-btn"
              aria-label="Toggle sessions sidebar"
              onClick={() => setSidebarOpen((o) => !o)}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <line x1="2" y1="4" x2="14" y2="4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                <line x1="2" y1="8" x2="14" y2="8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                <line x1="2" y1="12" x2="14" y2="12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </button>
          )}
          <span className="brand-badge">Lagrange</span>
        </div>

        <div className="topbar-right">
          {isCompact && (
            <div className="topbar-mobile-actions">
              <div className="mode-toggle" role="tablist" aria-label="View mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mainMode === "chat"}
                  className={`mode-toggle-btn${mainMode === "chat" ? " active" : ""}`}
                  onClick={() => {
                    if (shouldAutoFocusComposer) {
                      focusComposer(() => setMainMode("chat"));
                    } else {
                      setMainMode("chat");
                    }
                  }}
                >
                  Chat
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mainMode === "review"}
                  className={`mode-toggle-btn${mainMode === "review" ? " active" : ""}`}
                  onClick={() => setMainMode("review")}
                >
                  Diff
                </button>
              </div>
              {isMobile && (
                <button
                  type="button"
                  className="topbar-nav-btn"
                  aria-label="Daemon connection settings"
                  title="Connection settings"
                  onClick={() => setEditingConnection(true)}
                >
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <circle cx="8" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.4" />
                    <path
                      d="M8 1.5v1.8M8 12.7v1.8M1.5 8h1.8M12.7 8h1.8M3.4 3.4l1.3 1.3M11.3 11.3l1.3 1.3M12.6 3.4l-1.3 1.3M4.7 11.3l-1.3 1.3"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                    />
                  </svg>
                </button>
              )}
            </div>
          )}

          {!isMobile && client && (
            <button
              type="button"
              className="win-btn topbar-pair-btn"
              aria-label="Pair Mobile App (QR)"
              title="Pair Mobile App (QR)"
              onClick={() => setModalMode("mobile-info")}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="2" y="2" width="4.5" height="4.5" rx="0.6" stroke="currentColor" strokeWidth="1.3" />
                <rect x="9.5" y="2" width="4.5" height="4.5" rx="0.6" stroke="currentColor" strokeWidth="1.3" />
                <rect x="2" y="9.5" width="4.5" height="4.5" rx="0.6" stroke="currentColor" strokeWidth="1.3" />
                <rect x="9.5" y="9.5" width="2" height="2" fill="currentColor" />
                <rect x="12" y="12" width="2" height="2" fill="currentColor" />
              </svg>
            </button>
          )}

          {platform.windowControls && (
            <div className="window-controls">
              <button
                type="button"
                className="win-btn"
                aria-label="Minimize"
                title="Minimize"
                onClick={() => void platform.windowControls?.minimize()}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <line x1="0" y1="5" x2="10" y2="5" stroke="currentColor" strokeWidth="1.2" />
                </svg>
              </button>
              <button
                type="button"
                className="win-btn"
                aria-label="Maximize"
                title="Maximize / Restore"
                onClick={() => void platform.windowControls?.toggleMaximize()}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <rect
                    x="0.75"
                    y="0.75"
                    width="8.5"
                    height="8.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.2"
                  />
                </svg>
              </button>
              <button
                type="button"
                className="win-btn win-btn-close"
                aria-label="Close"
                title="Close"
                onClick={() => void platform.windowControls?.close()}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <line x1="1" y1="1" x2="9" y2="9" stroke="currentColor" strokeWidth="1.2" />
                  <line x1="9" y1="1" x2="1" y2="9" stroke="currentColor" strokeWidth="1.2" />
                </svg>
              </button>
            </div>
          )}
        </div>
      </header>

      <div className="workspace-body">
        {isCompact && sidebarOpen && (
          <div
            className="sidebar-backdrop"
            onClick={() => setSidebarOpen(false)}
            aria-hidden="true"
          />
        )}
        {sidebarOpen && (
          <Sidebar
            workspaces={workspaces}
            vcsStatusByWs={vcsStatusByWs}
            sessions={sessions}
            activeSessionId={activeSessionId}
            activeWorkspaceId={activeWorkspace?.id ?? null}
            onSelectSession={handleSelectSession}
            onNewSession={(wsId) => void handleNewSession(wsId)}
            onReorderWorkspaces={(ids) => void handleReorderWorkspaces(ids)}
            onRenameSession={handleRenameSession}
            onArchiveSession={handleArchiveSession}
            onOpenSessionFolder={handleOpenSessionFolder}
            onDeleteSession={handleDeleteSession}
          />
        )}

        <main className="main-pane">
          {mainMode === "review" && client && activeWorkspace && (
            <ReviewView
              client={client}
              workspace={activeWorkspace}
              activeSessionId={activeSessionId}
              compact={isCompact}
              comments={reviewCommentsByWs[activeWorkspace.id] ?? []}
              onCommentsChange={(updater) =>
                setReviewCommentsByWs((prev) => ({
                  ...prev,
                  [activeWorkspace.id]: updater(prev[activeWorkspace.id] ?? []),
                }))
              }
            />
          )}
          {mainMode === "artifacts" && client && activeSession && (
            <ArtifactsView
              client={client}
              sessionId={activeSession.id}
              initialArtifactName={selectedArtifactName}
              onClose={() => {
                if (shouldAutoFocusComposer) {
                  focusComposer(() => setMainMode("chat"));
                } else {
                  setMainMode("chat");
                }
              }}
            />
          )}
          {activeSession && client ? (
            <ChatView
              hidden={
                (mainMode === "review" && Boolean(activeWorkspace)) || mainMode === "artifacts"
              }
              session={activeSession}
              events={eventsBySession[activeSession.id] ?? []}
              hasMore={Boolean(hasMoreBySession[activeSession.id])}
              loadingOlder={Boolean(loadingOlderBySession[activeSession.id])}
              composerRef={composerRef}
              scrollKeysEnabled={!modalMode && shouldAutoFocusComposer}
              reviewComments={
                activeWorkspace ? (reviewCommentsByWs[activeWorkspace.id] ?? []) : []
              }
              onRemoveReviewComment={(id) => {
                if (!activeWorkspace) {
                  return;
                }
                setReviewCommentsByWs((prev) => ({
                  ...prev,
                  [activeWorkspace.id]: (prev[activeWorkspace.id] ?? []).filter(
                    (c) => c.id !== id,
                  ),
                }));
              }}
              onClearReviewComments={() => {
                if (!activeWorkspace) {
                  return;
                }
                setReviewCommentsByWs((prev) => ({ ...prev, [activeWorkspace.id]: [] }));
              }}
              onLoadOlder={() => handleLoadOlder(activeSession.id)}
              onSendPrompt={async (payload: PromptPayload) => {
                await client.sendPrompt(activeSession.id, payload);
              }}
              onCancel={async () => {
                await client.cancelSession(activeSession.id);
              }}
              onSetConfig={async (configId, value) => {
                await client.setConfigOption(activeSession.id, configId, value);
              }}
              onResolvePermission={async (requestId, optionId) => {
                await client.resolvePermission(activeSession.id, requestId, optionId);
              }}
              onToggleArchive={async () => {
                await handleToggleArchiveActive();
              }}
              onOpenArtifact={(name) => {
                setSelectedArtifactName(name);
                setMainMode("artifacts");
              }}
            />
          ) : client ? (
            <ChatView
              hidden={mainMode === "review" && Boolean(activeWorkspace)}
              session={draftSession}
              events={[]}
              composerRef={composerRef}
              scrollKeysEnabled={!modalMode && shouldAutoFocusComposer}
              reviewComments={
                draftWorkspaceId ? (reviewCommentsByWs[draftWorkspaceId] ?? []) : []
              }
              onRemoveReviewComment={(id) => {
                if (!draftWorkspaceId) {
                  return;
                }
                setReviewCommentsByWs((prev) => ({
                  ...prev,
                  [draftWorkspaceId]: (prev[draftWorkspaceId] ?? []).filter((c) => c.id !== id),
                }));
              }}
              onClearReviewComments={() => {
                if (!draftWorkspaceId) {
                  return;
                }
                setReviewCommentsByWs((prev) => ({ ...prev, [draftWorkspaceId]: [] }));
              }}
              projectPicker={{
                workspaces,
                selectedWorkspaceId: draftWorkspaceId,
                onSelectWorkspace: setDraftWorkspaceId,
                onPickNewProject: handlePickNewDraftProject,
              }}
              worktreePicker={
                draftWorkspaceId && draftWorktrees.length > 0
                  ? {
                      worktrees: draftWorktrees,
                      selection: draftWorktree,
                      onSelect: setDraftWorktree,
                    }
                  : undefined
              }
              onSendPrompt={handleSendDraftPrompt}
              onCancel={async () => {}}
              onSetConfig={async (configId, value) => {
                setDraftConfig((prev) => ({ ...prev, [configId]: value }));
              }}
              onResolvePermission={async () => {}}
              onToggleArchive={async () => {}}
            />
          ) : null}
        </main>
      </div>

      {modalMode && modalMode !== "mobile-info" && (
        <QuickSwitcher
          mode={modalMode}
          workspaces={workspaces}
          sessions={sessions}
          activeSessionId={activeSessionId}
          externalSessions={externalSessions}
          loadingExternal={loadingExternal}
          commands={commands}
          onSelectSession={handleSelectSession}
          onImportSession={(ext) => void handleImportSession(ext)}
          onClose={() => setModalMode(null)}
        />
      )}

      {modalMode === "mobile-info" && client && (
        <MobileConnectModal client={client} onClose={() => setModalMode(null)} />
      )}
    </div>
  );
}
