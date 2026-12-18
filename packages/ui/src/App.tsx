import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  errorMessage,
  type AcpListedSession,
  type ChatBinding,
  type ChatPlatform,
  type PromptPayload,
  type SessionEvent,
  type SessionSummary,
  type Workspace,
  type WorkspaceVcsStatus,
  type WorkspaceWorktree,
} from "@lagrange/shared";
import { LagrangeClient } from "./api";
import { ArtifactsView } from "./components/ArtifactsView";
import { ChatView, type DraftWorktreeSelection } from "./components/ChatView";
import { ConnectionScreen } from "./components/ConnectionScreen";
import { MobileConnectModal } from "./components/MobileConnectModal";
import { QuickSwitcher, type PaletteCommand } from "./components/QuickSwitcher";
import { ReviewView, type ReviewComment } from "./components/ReviewView";
import { Sidebar } from "./components/Sidebar";
import { VcsIndicators } from "./components/VcsIndicators";
import { PlatformProvider, type DaemonConnection, type PlatformAdapter } from "./platform";
import { readStorage, resolveSessionAssetSrc, writeStorage } from "./utils";

type MainMode = "chat" | "review";
type ModalMode = null | "sessions" | "commands" | "import" | "mobile-info";

const INITIAL_MESSAGE_LIMIT = 20;
const ARTIFACTS_WIDTH_KEY = "lagrange.artifactsPanelWidth.v1";

function clampArtifactsWidth(width: number): number {
  const maxWidth =
    typeof window !== "undefined" ? Math.max(360, window.innerWidth - 320) : width;
  return Math.max(280, Math.min(maxWidth, Math.round(width)));
}

function groupChatBindings(list: ChatBinding[]): Record<string, ChatBinding[]> {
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

function upsertSession(prev: SessionSummary[], incoming: SessionSummary): SessionSummary[] {
  const exists = prev.some((s) => s.id === incoming.id);
  const next = exists
    ? prev.map((s) => (s.id === incoming.id ? incoming : s))
    : [incoming, ...prev];
  return next.sort((a, b) => b.updatedAt - a.updatedAt);
}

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
  const [chatBindingsBySession, setChatBindingsBySession] = useState<
    Record<string, ChatBinding[]>
  >({});
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [eventsBySession, setEventsBySession] = useState<Record<string, SessionEvent[]>>({});
  const [hasMoreBySession, setHasMoreBySession] = useState<Record<string, boolean>>({});
  const [loadingOlderBySession, setLoadingOlderBySession] = useState<Record<string, boolean>>({});

  const [sidebarOpen, setSidebarOpen] = useState(!isCompact);
  const [mainMode, setMainMode] = useState<MainMode>(() =>
    readStorage(sessionStorage, "lagrange:mainMode") === "review" ? "review" : "chat",
  );
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [artifactsPanelWidth, setArtifactsPanelWidth] = useState<number>(() => {
    const fallback = typeof window !== "undefined" ? Math.round(window.innerWidth * 0.5) : 640;
    const saved = Number(readStorage(localStorage, ARTIFACTS_WIDTH_KEY));
    return Number.isFinite(saved) && saved >= 280 ? saved : fallback;
  });
  const [resizingArtifacts, setResizingArtifacts] = useState(false);
  const [selectedArtifactName, setSelectedArtifactName] = useState<string | null>(null);
  const [reviewMounted, setReviewMounted] = useState(mainMode === "review");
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

  const [sidebarDragPx, setSidebarDragPx] = useState<number | null>(null);
  const [artifactsDragPx, setArtifactsDragPx] = useState<number | null>(null);
  const swipeRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastTime: number;
    velocity: number;
    sidebarWidth: number;
    artifactsWidth: number;
    action: "pending" | "open-sidebar" | "close-sidebar" | "open-artifacts" | "close-artifacts" | "vertical";
  } | null>(null);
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
          setBootError(errorMessage(err));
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

    const [wsList, sessList, vcsList, chatList, missedPage] = await Promise.all([
      c.listWorkspaces(),
      c.listSessions(),
      c.listWorkspaceVcsStatuses().catch(() => [] as WorkspaceVcsStatus[]),
      c.listChatBindings().catch(() => [] as ChatBinding[]),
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
    setChatBindingsBySession(groupChatBindings(chatList));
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
            setSessions((prev) => upsertSession(prev, incoming));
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
            setDraftWorkspaceId((cur) => (cur === msg.workspaceId ? null : cur));
            setSessions((prev) => {
              const remaining = prev.filter((s) => s.workspaceId !== msg.workspaceId);
              setActiveSessionId((cur) => {
                if (!cur || remaining.some((s) => s.id === cur)) {
                  return cur;
                }
                const next = remaining.find((s) => !s.archived) ?? null;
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
          } else if (msg.type === "chat_bindings_updated") {
            setChatBindingsBySession(groupChatBindings(msg.bindings));
          }
        });

        instance.connect();
        if (cancelled) return;
        setClient(instance);

        const { wsList, sessList } = await hydrateSnapshot(instance);
        if (cancelled) return;
        const savedSessionId = readStorage(sessionStorage, "lagrange:activeSessionId");
        const restored = savedSessionId ? sessList.find((s) => s.id === savedSessionId) : undefined;
        const firstActive = restored ?? sessList.find((s) => !s.archived) ?? sessList[0];
        if (firstActive) {
          setActiveSessionId(firstActive.id);
        }
        void instance.syncAcpSessions(wsList[0]?.id);
      } catch (err) {
        if (!cancelled) {
          setBootError(errorMessage(err));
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
    writeStorage(sessionStorage, "lagrange:activeSessionId", activeSessionId);
    writeStorage(sessionStorage, "lagrange:mainMode", mainMode);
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

  useEffect(() => {
    if (mainMode === "review") {
      setReviewMounted(true);
      return;
    }
    if (!reviewMounted) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const raf = requestAnimationFrame(() => {
      timer = setTimeout(() => setReviewMounted(false), 0);
    });
    return () => {
      cancelAnimationFrame(raf);
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [mainMode, reviewMounted]);

  const focusComposer = useCallback((stateUpdate?: () => void) => {
    stateUpdate?.();
    const el = composerRef.current;
    if (!el) {
      return;
    }
    // Hide heavy review/artifact panes before unhiding ChatView + calling focus() so Chromium
    // doesn't force a synchronous layout pass on both views side-by-side.
    const mainPane = el.closest<HTMLElement>(".main-pane");
    const reviewEl = mainPane?.querySelector<HTMLElement>(".review-view");
    if (reviewEl) {
      reviewEl.style.display = "none";
    }
    const artifactsEl = mainPane?.querySelector<HTMLElement>(".artifacts-view");
    if (artifactsEl) {
      artifactsEl.style.display = "none";
    }
    // Un-hide the mounted ChatView synchronously inside the user gesture so iOS/iPadOS WebKit allows focus().
    const chatView = el.closest<HTMLElement>(".chat-view");
    if (chatView && chatView.style.display === "none") {
      chatView.style.display = "";
    }
    el.focus();
  }, []);

  const runWithComposerFocus = useCallback(
    (update: () => void) => {
      if (shouldAutoFocusComposer) {
        focusComposer(update);
      } else {
        update();
      }
    },
    [shouldAutoFocusComposer, focusComposer],
  );

  const toggleReviewMode = useCallback(() => {
    if (mainMode === "review") {
      runWithComposerFocus(() => setMainMode("chat"));
    } else {
      setMainMode("review");
    }
  }, [mainMode, runWithComposerFocus]);

  const closeArtifacts = useCallback(() => {
    runWithComposerFocus(() => setArtifactsOpen(false));
  }, [runWithComposerFocus]);

  const removeReviewComment = useCallback((workspaceId: string | null, id: string) => {
    if (!workspaceId) {
      return;
    }
    setReviewCommentsByWs((prev) => ({
      ...prev,
      [workspaceId]: (prev[workspaceId] ?? []).filter((c) => c.id !== id),
    }));
  }, []);

  const clearReviewComments = useCallback((workspaceId: string | null) => {
    if (!workspaceId) {
      return;
    }
    setReviewCommentsByWs((prev) => ({ ...prev, [workspaceId]: [] }));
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
    setArtifactsOpen(false);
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
      runWithComposerFocus(() => {
        setDraftWorkspaceId(nextDraftWsId);
        setActiveSessionId(null);
        setMainMode("chat");
        setArtifactsOpen(false);
        if (isCompact) {
          setSidebarOpen(false);
        }
      });
    },
    [client, workspaces, activeWorkspace, isCompact, runWithComposerFocus],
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
      setSessions((prev) => upsertSession(prev, created));
      client.subscribeSession(created.id, 0, INITIAL_MESSAGE_LIMIT);
      setActiveSessionId(created.id);
      await client.sendPrompt(created.id, payload);
    },
    [client, draftWorkspaceId, draftConfigOptions, draftWorktree],
  );

  const handleSelectSession = useCallback(
    (session: SessionSummary) => {
      runWithComposerFocus(() => {
        setActiveSessionId(session.id);
        setMainMode("chat");
        setArtifactsOpen(false);
        if (isCompact) {
          setSidebarOpen(false);
        }
      });
    },
    [isCompact, runWithComposerFocus],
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
        setMainMode("chat");
        setArtifactsOpen(false);
        if (isCompact) {
          setSidebarOpen(false);
        }
      }
    },
    [client, activeSessionId, pickNextActiveSession, isCompact],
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
        setMainMode("chat");
        setArtifactsOpen(false);
        if (isCompact) {
          setSidebarOpen(false);
        }
      }
      await client.deleteSession(session.id);
    },
    [client, activeSessionId, pickNextActiveSession, isCompact],
  );

  const handleToggleChatPause = useCallback(
    async (session: SessionSummary, platform: ChatPlatform, paused: boolean) => {
      if (!client) return;
      const bindings = await client.setChatPaused(session.id, platform, paused);
      setChatBindingsBySession(groupChatBindings(bindings));
    },
    [client],
  );

  const handleUnbindChat = useCallback(
    async (session: SessionSummary, platform: ChatPlatform) => {
      if (!client) return;
      const bindings = await client.unbindChatSession(session.id, platform);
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

  const handleDeleteWorkspace = useCallback(
    async (workspace: Workspace) => {
      if (!client) return;
      if (activeSession?.workspaceId === workspace.id) {
        const next =
          sessions.find((s) => s.workspaceId !== workspace.id && !s.archived) ?? null;
        setActiveSessionId(next?.id ?? null);
        setMainMode("chat");
        setArtifactsOpen(false);
      }
      if (draftWorkspaceId === workspace.id) {
        setDraftWorkspaceId(null);
      }
      await client.deleteWorkspace(workspace.id);
    },
    [client, activeSession, sessions, draftWorkspaceId],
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
      setArtifactsOpen(false);
      if (isCompact) {
        setSidebarOpen(false);
      }
    },
    [client, activeWorkspace, platform, isCompact],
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
        run: toggleReviewMode,
      },
      {
        id: "toggle-artifacts",
        label: "Toggle Artifacts Panel",
        shortcut: "Ctrl+T",
        hotkey: { key: "t" },
        run: () => {
          if (artifactsOpen) {
            closeArtifacts();
          } else if (activeSessionId) {
            setArtifactsOpen(true);
            if (isCompact) {
              setSidebarOpen(false);
            }
          }
        },
        onHotkey: () => {
          if (artifactsOpen) {
            const artifactsEl = document.querySelector<HTMLElement>(".artifacts-view");
            const isFocused = Boolean(
              artifactsEl && document.activeElement && artifactsEl.contains(document.activeElement),
            );
            if (isFocused) {
              closeArtifacts();
            } else {
              artifactsEl?.querySelector<HTMLElement>(".artifacts-body")?.focus({
                preventScroll: true,
              });
            }
          } else if (activeSessionId) {
            setArtifactsOpen(true);
            if (isCompact) {
              setSidebarOpen(false);
            }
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
    isCompact,
    artifactsOpen,
    toggleReviewMode,
    closeArtifacts,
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

  const handleWorkspaceTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (!isCompact || modalMode || e.touches.length !== 1) {
        swipeRef.current = null;
        return;
      }
      const touch = e.touches[0]!;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable]")) {
        swipeRef.current = null;
        return;
      }
      // Don't hijack horizontal scrolling inside code blocks or diff tables when drawers are closed.
      if (!sidebarOpen && !artifactsOpen && target) {
        let cur: HTMLElement | null = target;
        while (cur && cur !== e.currentTarget) {
          if (cur.scrollWidth > cur.clientWidth + 1) {
            const overflowX = window.getComputedStyle(cur).overflowX;
            if (overflowX === "auto" || overflowX === "scroll") {
              swipeRef.current = null;
              return;
            }
          }
          cur = cur.parentElement;
        }
      }
      swipeRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        lastX: touch.clientX,
        lastTime: performance.now(),
        velocity: 0,
        sidebarWidth: Math.min(window.innerWidth * 0.84, 310),
        artifactsWidth: window.innerWidth,
        action: "pending",
      };
    },
    [isCompact, modalMode, sidebarOpen, artifactsOpen],
  );

  const handleWorkspaceTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const s = swipeRef.current;
      if (!s || e.touches.length !== 1) {
        return;
      }
      const touch = e.touches[0]!;
      const dx = touch.clientX - s.startX;
      const dy = touch.clientY - s.startY;

      if (s.action === "pending") {
        if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
          s.action = "vertical";
          return;
        }
        if (Math.abs(dx) <= 14 || Math.abs(dx) <= Math.abs(dy) * 1.4) {
          return;
        }
        if (sidebarOpen) {
          if (dx < 0) {
            s.action = "close-sidebar";
          } else {
            return;
          }
        } else if (artifactsOpen) {
          if (dx > 0) {
            s.action = "close-artifacts";
          } else {
            return;
          }
        } else if (dx > 0) {
          s.action = "open-sidebar";
        } else if (activeSessionId) {
          s.action = "open-artifacts";
        } else {
          return;
        }
      }
      if (s.action === "vertical") {
        return;
      }

      const now = performance.now();
      const dt = now - s.lastTime;
      if (dt > 0) {
        s.velocity = (touch.clientX - s.lastX) / dt;
      }
      s.lastX = touch.clientX;
      s.lastTime = now;

      if (s.action === "open-sidebar" || s.action === "close-sidebar") {
        const base = s.action === "open-sidebar" ? 0 : s.sidebarWidth;
        const clamped = Math.max(0, Math.min(s.sidebarWidth, base + dx));
        setSidebarDragPx(clamped);
      } else if (s.action === "open-artifacts" || s.action === "close-artifacts") {
        const base = s.action === "open-artifacts" ? 0 : s.artifactsWidth;
        const clamped = Math.max(0, Math.min(s.artifactsWidth, base - dx));
        setArtifactsDragPx(clamped);
      }
    },
    [sidebarOpen, artifactsOpen, activeSessionId],
  );

  const handleWorkspaceTouchEnd = useCallback(() => {
    const s = swipeRef.current;
    swipeRef.current = null;
    if (!s || s.action === "pending" || s.action === "vertical") {
      setSidebarDragPx(null);
      setArtifactsDragPx(null);
      return;
    }
    const dx = s.lastX - s.startX;
    if (s.action === "open-sidebar" || s.action === "close-sidebar") {
      const base = s.action === "open-sidebar" ? 0 : s.sidebarWidth;
      const finalOffset = Math.max(0, Math.min(s.sidebarWidth, base + dx));
      const shouldOpen =
        s.action === "open-sidebar"
          ? finalOffset > s.sidebarWidth * 0.28 || s.velocity > 0.35
          : !(finalOffset < s.sidebarWidth * 0.72 || s.velocity < -0.35);
      setSidebarOpen(shouldOpen);
      setSidebarDragPx(null);
    } else if (s.action === "open-artifacts" || s.action === "close-artifacts") {
      const base = s.action === "open-artifacts" ? 0 : s.artifactsWidth;
      const finalOffset = Math.max(0, Math.min(s.artifactsWidth, base - dx));
      const shouldOpen =
        s.action === "open-artifacts"
          ? finalOffset > s.artifactsWidth * 0.28 || s.velocity < -0.35
          : !(finalOffset < s.artifactsWidth * 0.72 || s.velocity > 0.35);
      setArtifactsOpen(shouldOpen);
      setArtifactsDragPx(null);
    }
  }, []);

  const handleArtifactsResizeStart = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = artifactsPanelWidth;
      setResizingArtifacts(true);
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";

      const onMove = (ev: MouseEvent) => {
        setArtifactsPanelWidth(clampArtifactsWidth(startWidth + (startX - ev.clientX)));
      };
      const onUp = (ev: MouseEvent) => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        setResizingArtifacts(false);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        const finalWidth = clampArtifactsWidth(startWidth + (startX - ev.clientX));
        writeStorage(localStorage, ARTIFACTS_WIDTH_KEY, String(finalWidth));
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [artifactsPanelWidth],
  );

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

  const drawerWidth =
    typeof window !== "undefined" ? Math.min(window.innerWidth * 0.84, 310) : 310;
  const artifactsDrawerWidth = typeof window !== "undefined" ? window.innerWidth : 440;
  const sidebarProgress =
    sidebarDragPx !== null ? sidebarDragPx / drawerWidth : sidebarOpen ? 1 : 0;
  const artifactsProgress =
    artifactsDragPx !== null ? artifactsDragPx / artifactsDrawerWidth : artifactsOpen ? 1 : 0;
  const backdropOpacity = Math.max(sidebarProgress, artifactsProgress);
  const anyDrawerDragging = sidebarDragPx !== null || artifactsDragPx !== null;
  const activeVcsStatus = activeWorkspace ? vcsStatusByWs[activeWorkspace.id] : undefined;
  const sidebarNode = (
    <Sidebar
      workspaces={workspaces}
      vcsStatusByWs={vcsStatusByWs}
      chatBindingsBySession={chatBindingsBySession}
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
      onToggleChatPause={handleToggleChatPause}
      onUnbindChat={handleUnbindChat}
      onOpenWorkspaceFolder={platform.openFolder ? handleOpenWorkspaceFolder : undefined}
      onDeleteWorkspace={handleDeleteWorkspace}
    />
  );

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
              <button
                type="button"
                aria-pressed={mainMode === "review"}
                className={`topbar-diff-toggle${mainMode === "review" ? " active" : ""}`}
                onClick={toggleReviewMode}
              >
                <span>Diff</span>
                <VcsIndicators status={activeVcsStatus} />
              </button>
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

      <div
        className="workspace-body"
        onTouchStart={handleWorkspaceTouchStart}
        onTouchMove={handleWorkspaceTouchMove}
        onTouchEnd={handleWorkspaceTouchEnd}
        onTouchCancel={handleWorkspaceTouchEnd}
      >
        {isCompact && (sidebarOpen || artifactsOpen || anyDrawerDragging) && (
          <div
            className={`sidebar-backdrop${anyDrawerDragging ? " dragging" : ""}`}
            style={{ opacity: backdropOpacity }}
            onClick={() => {
              setSidebarOpen(false);
              setArtifactsOpen(false);
            }}
            aria-hidden="true"
          />
        )}
        {isCompact ? (
          <div
            className={`sidebar-drawer${sidebarOpen ? " open" : ""}${sidebarDragPx !== null ? " dragging" : ""}`}
            style={
              sidebarDragPx !== null
                ? { transform: `translateX(${sidebarDragPx - drawerWidth}px)` }
                : undefined
            }
          >
            {sidebarNode}
          </div>
        ) : (
          sidebarOpen && sidebarNode
        )}

        <main className="main-pane">
          {reviewMounted && client && activeWorkspace && (
            <ReviewView
              client={client}
              workspace={activeWorkspace}
              activeSessionId={activeSessionId}
              compact={isCompact}
              hidden={mainMode !== "review"}
              comments={reviewCommentsByWs[activeWorkspace.id] ?? []}
              onCommentsChange={(updater) =>
                setReviewCommentsByWs((prev) => ({
                  ...prev,
                  [activeWorkspace.id]: updater(prev[activeWorkspace.id] ?? []),
                }))
              }
            />
          )}
          {activeSession && client ? (
            <ChatView
              hidden={mainMode === "review" && Boolean(activeWorkspace)}
              session={activeSession}
              events={eventsBySession[activeSession.id] ?? []}
              hasMore={Boolean(hasMoreBySession[activeSession.id])}
              loadingOlder={Boolean(loadingOlderBySession[activeSession.id])}
              composerRef={composerRef}
              scrollKeysEnabled={!modalMode && shouldAutoFocusComposer}
              reviewComments={
                activeWorkspace ? (reviewCommentsByWs[activeWorkspace.id] ?? []) : []
              }
              onRemoveReviewComment={(id) => removeReviewComment(activeWorkspace?.id ?? null, id)}
              onClearReviewComments={() => clearReviewComments(activeWorkspace?.id ?? null)}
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
                setArtifactsOpen(true);
                if (isCompact) {
                  setSidebarOpen(false);
                }
              }}
              resolveImageSrc={(src) =>
                resolveSessionAssetSrc(
                  (sid, name) => client.getArtifactFileUrl(sid, name),
                  activeSession.id,
                  src,
                )
              }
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
              onRemoveReviewComment={(id) => removeReviewComment(draftWorkspaceId, id)}
              onClearReviewComments={() => clearReviewComments(draftWorkspaceId)}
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

        {client && activeSession && isCompact ? (
          <div
            className={`artifacts-drawer${artifactsOpen ? " open" : ""}${artifactsDragPx !== null ? " dragging" : ""}`}
            style={
              artifactsDragPx !== null
                ? { transform: `translateX(${artifactsDrawerWidth - artifactsDragPx}px)` }
                : undefined
            }
          >
            <ArtifactsView
              client={client}
              sessionId={activeSession.id}
              initialArtifactName={selectedArtifactName}
              open={artifactsOpen}
              onClose={() => setArtifactsOpen(false)}
            />
          </div>
        ) : (
          client &&
          activeSession &&
          artifactsOpen && (
            <aside
              className="artifacts-panel"
              style={{ width: clampArtifactsWidth(artifactsPanelWidth) }}
            >
              <div
                className={`artifacts-resize-handle${resizingArtifacts ? " active" : ""}`}
                onMouseDown={handleArtifactsResizeStart}
                onDoubleClick={() => {
                  const half = Math.round(window.innerWidth * 0.5);
                  setArtifactsPanelWidth(half);
                  writeStorage(localStorage, ARTIFACTS_WIDTH_KEY, String(half));
                }}
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize artifacts panel"
                title="Drag to resize (double-click to reset)"
              />
              <ArtifactsView
                client={client}
                sessionId={activeSession.id}
                initialArtifactName={selectedArtifactName}
                open={artifactsOpen}
                onClose={closeArtifacts}
              />
            </aside>
          )
        )}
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
