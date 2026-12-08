import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AcpListedSession,
  PromptPayload,
  SessionEvent,
  SessionSummary,
  Workspace,
} from "@lagrange/shared";
import { LagrangeClient } from "./api";
import { ChatView } from "./components/ChatView";
import { QuickSwitcher, type PaletteCommand } from "./components/QuickSwitcher";
import { ReviewView } from "./components/ReviewView";
import { Sidebar } from "./components/Sidebar";

type MainMode = "chat" | "review";
type ModalMode = null | "sessions" | "commands" | "import";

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

export function App() {
  const [client, setClient] = useState<LagrangeClient | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [eventsBySession, setEventsBySession] = useState<Record<string, SessionEvent[]>>({});
  const [hasMoreBySession, setHasMoreBySession] = useState<Record<string, boolean>>({});
  const [loadingOlderBySession, setLoadingOlderBySession] = useState<Record<string, boolean>>({});

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mainMode, setMainMode] = useState<MainMode>("chat");
  const [modalMode, setModalMode] = useState<ModalMode>(null);
  const [externalSessions, setExternalSessions] = useState<AcpListedSession[]>([]);
  const [loadingExternal, setLoadingExternal] = useState(false);
  const [gitRefreshTick, setGitRefreshTick] = useState(0);
  const [draftWorkspaceId, setDraftWorkspaceId] = useState<string | null>(null);
  const [draftConfig, setDraftConfig] = useState<Record<string, string>>({});

  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingEventsRef = useRef<SessionEvent[]>([]);
  const rafRef = useRef<number | null>(null);
  const eventsRef = useRef<Record<string, SessionEvent[]>>({});
  eventsRef.current = eventsBySession;
  const loadingOlderRef = useRef<Set<string>>(new Set());

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );
  const activeWorkspace = useMemo(
    () =>
      workspaces.find((w) => w.id === activeSession?.workspaceId) ??
      (draftWorkspaceId ? workspaces.find((w) => w.id === draftWorkspaceId) : null) ??
      workspaces[0] ??
      null,
    [workspaces, activeSession, draftWorkspaceId],
  );
  const draftConfigOptions = useMemo(() => {
    const source = sessions.find((s) => s.configOptions.length > 0)?.configOptions ?? [];
    return source
      .filter((opt) => opt.id !== "mode")
      .map((opt) => ({
        ...opt,
        currentValue: draftConfig[opt.id] ?? opt.currentValue,
      }));
  }, [sessions, draftConfig]);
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
      createdAt: 0,
      updatedAt: 0,
    }),
    [draftWorkspaceId, draftConfigOptions],
  );

  // Boot: connect to background daemon
  useEffect(() => {
    let instance: LagrangeClient | null = null;
    let unsub: (() => void) | null = null;

    void (async () => {
      try {
        const info = await window.lagrange.getDaemonInfo();
        instance = new LagrangeClient(info);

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
            setSessions((prev) => {
              const exists = prev.some((s) => s.id === msg.session.id);
              const next = exists
                ? prev.map((s) => (s.id === msg.session.id ? msg.session : s))
                : [msg.session, ...prev];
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
          } else if (msg.type === "git_dirty") {
            setGitRefreshTick((t) => t + 1);
          }
        });

        instance.connect();
        setClient(instance);

        const [wsList, sessList] = await Promise.all([
          instance.listWorkspaces(),
          instance.listSessions(),
        ]);
        setWorkspaces(wsList);
        setSessions(sessList);
        const firstActive = sessList.find((s) => !s.archived) ?? sessList[0];
        if (firstActive) {
          setActiveSessionId(firstActive.id);
        }
        void instance.syncAcpSessions(wsList[0]?.id);
      } catch (err) {
        setBootError(err instanceof Error ? err.message : String(err));
      }
    })();

    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      unsub?.();
      instance?.disconnect();
    };
  }, []);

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

  // Subscribe to active session's event stream & mark read (unsubscribe on switch)
  useEffect(() => {
    if (!client || !activeSessionId) return;
    subscribeWithLastSeq(client, activeSessionId);
    void client.markRead(activeSessionId);
    return () => {
      client.unsubscribeSession(activeSessionId);
    };
  }, [client, activeSessionId, subscribeWithLastSeq]);

  // Focus the chat composer whenever returning to chat mode (e.g. leaving Review via Ctrl+G)
  useEffect(() => {
    if (mainMode === "chat" && !modalMode) {
      composerRef.current?.focus();
    }
  }, [mainMode, activeSessionId]);

  // Refresh git review & check for external Antigravity conversation updates on window focus
  useEffect(() => {
    let lastFocusRefresh = 0;
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusRefresh < 2500) return;
      lastFocusRefresh = now;
      setGitRefreshTick((t) => t + 1);
      if (client && activeSessionId) {
        subscribeWithLastSeq(client, activeSessionId);
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [client, activeSessionId, subscribeWithLastSeq]);

  const handleAddWorkspace = useCallback(async () => {
    if (!client) return;
    const folder = await window.lagrange.pickWorkspaceFolder();
    if (!folder) return;
    const ws = await client.addWorkspace(folder);
    setDraftWorkspaceId(ws.id);
    setActiveSessionId(null);
    setMainMode("chat");
    setTimeout(() => composerRef.current?.focus(), 30);
  }, [client]);

  const handleNewSession = useCallback(
    async (workspaceId?: string) => {
      if (!client) return;
      const targetWs = workspaceId
        ? workspaces.find((w) => w.id === workspaceId) ?? null
        : activeWorkspace;
      const nextDraftWsId = targetWs && targetWs.name !== "General" ? targetWs.id : null;
      setDraftWorkspaceId(nextDraftWsId);
      setActiveSessionId(null);
      setMainMode("chat");
      setTimeout(() => composerRef.current?.focus(), 30);
    },
    [client, workspaces, activeWorkspace],
  );

  const handlePickNewDraftProject = useCallback(async () => {
    if (!client) return;
    const folder = await window.lagrange.pickWorkspaceFolder();
    if (!folder) return;
    const ws = await client.addWorkspace(folder);
    setDraftWorkspaceId(ws.id);
    setTimeout(() => composerRef.current?.focus(), 30);
  }, [client]);

  const handleSendDraftPrompt = useCallback(
    async (payload: PromptPayload) => {
      if (!client) {
        throw new Error("Not connected to Lagrange daemon.");
      }
      const initialConfig: Record<string, string> = {};
      for (const opt of draftConfigOptions) {
        initialConfig[opt.id] = opt.currentValue;
      }
      const created = await client.createSession(draftWorkspaceId, undefined, initialConfig);
      setSessions((prev) => {
        const exists = prev.some((s) => s.id === created.id);
        const next = exists ? prev.map((s) => (s.id === created.id ? created : s)) : [created, ...prev];
        return next.sort((a, b) => b.updatedAt - a.updatedAt);
      });
      client.subscribeSession(created.id, 0, INITIAL_MESSAGE_LIMIT);
      setActiveSessionId(created.id);
      await client.sendPrompt(created.id, payload);
    },
    [client, draftWorkspaceId, draftConfigOptions],
  );

  const handleSelectSession = useCallback((session: SessionSummary) => {
    setActiveSessionId(session.id);
  }, []);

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

  const handleOpenSessionFolder = useCallback((session: SessionSummary, workspace: Workspace) => {
    void window.lagrange?.openFolder(session.cwd || workspace.path);
  }, []);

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
      if (!targetWsId) {
        const folder = await window.lagrange.pickWorkspaceFolder();
        if (!folder) return;
        const ws = await client.addWorkspace(folder);
        targetWsId = ws.id;
      }
      const imported = await client.importAcpSession(
        targetWsId,
        ext.sessionId,
        ext.title,
        ext.updatedAt,
      );
      setActiveSessionId(imported.id);
      setMainMode("chat");
    },
    [client, activeWorkspace],
  );

  const commands = useMemo<AppCommand[]>(
    () => [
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
        run: () => setMainMode((m) => (m === "chat" ? "review" : "chat")),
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
      {
        id: "add-workspace",
        label: "Add Workspace Folder",
        shortcut: "Ctrl+Shift+N",
        hotkey: { key: "n", shift: true },
        run: () => void handleAddWorkspace(),
      },
      {
        id: "focus-composer",
        label: "Focus Prompt Composer",
        shortcut: "Ctrl+L",
        hotkey: { key: "l" },
        run: () => {
          setMainMode("chat");
          setTimeout(() => composerRef.current?.focus(), 20);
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
    ],
    [handleNewSession, handleAddWorkspace, handleOpenImport, handleToggleArchiveActive, client, activeSessionId, activeSession?.archived],
  );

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

  if (bootError) {
    return (
      <div className="empty-state">
        <div style={{ color: "var(--danger)", fontWeight: 600 }}>Failed to connect to Lagrange daemon</div>
        <div style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}>{bootError}</div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header
        className="topbar"
        onDoubleClick={() => void window.lagrange?.windowToggleMaximize()}
      >
        <div className="topbar-left">
          <span className="brand-badge">Lagrange</span>
        </div>

        <div className="window-controls">
          <button
            type="button"
            className="win-btn"
            aria-label="Minimize"
            title="Minimize"
            onClick={() => void window.lagrange?.windowMinimize()}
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
            onClick={() => void window.lagrange?.windowToggleMaximize()}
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
            onClick={() => void window.lagrange?.windowClose()}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <line x1="1" y1="1" x2="9" y2="9" stroke="currentColor" strokeWidth="1.2" />
              <line x1="9" y1="1" x2="1" y2="9" stroke="currentColor" strokeWidth="1.2" />
            </svg>
          </button>
        </div>
      </header>

      <div className="workspace-body">
        {sidebarOpen && (
          <Sidebar
            workspaces={workspaces}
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
              refreshTick={gitRefreshTick}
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
              scrollKeysEnabled={!modalMode}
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
            />
          ) : client ? (
            <ChatView
              hidden={mainMode === "review" && Boolean(activeWorkspace)}
              session={draftSession}
              events={[]}
              composerRef={composerRef}
              scrollKeysEnabled={!modalMode}
              projectPicker={{
                workspaces,
                selectedWorkspaceId: draftWorkspaceId,
                onSelectWorkspace: setDraftWorkspaceId,
                onPickNewProject: handlePickNewDraftProject,
              }}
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

      {modalMode && (
        <QuickSwitcher
          mode={modalMode}
          workspaces={workspaces}
          sessions={sessions}
          externalSessions={externalSessions}
          loadingExternal={loadingExternal}
          commands={commands}
          onSelectSession={handleSelectSession}
          onImportSession={(ext) => void handleImportSession(ext)}
          onClose={() => setModalMode(null)}
        />
      )}
    </div>
  );
}
