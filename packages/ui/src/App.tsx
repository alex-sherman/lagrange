import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionEvent } from "@lagrange/shared";
import { ArtifactsView } from "./components/ArtifactsView";
import { ChatView } from "./components/ChatView";
import { ConnectionScreen } from "./components/ConnectionScreen";
import { Dropdown } from "./components/Dropdown";
import { MobileConnectModal } from "./components/MobileConnectModal";
import { QuickSwitcher } from "./components/QuickSwitcher";
import { ReviewView } from "./components/ReviewView";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar, type SidebarMode } from "./components/Sidebar";
import { Topbar } from "./components/Topbar";
import { useAppShortcuts, type ModalMode } from "./hooks/useAppShortcuts";
import { useArtifactsPanel } from "./hooks/useArtifactsPanel";
import { useDaemonConnection } from "./hooks/useDaemonConnection";
import { useIsCompactViewport, useMediaQuery } from "./hooks/useMediaQuery";
import { useMobileDrawers } from "./hooks/useMobileDrawers";
import { useReviewComments } from "./hooks/useReviewComments";
import { useSessionEvents } from "./hooks/useSessionEvents";
import { useWorkspaceSessions } from "./hooks/useWorkspaceSessions";
import { PlatformProvider, type PlatformAdapter } from "./platform";
import { useTheme } from "./theme";
import { readStorage, resolveSessionAssetSrc, writeStorage } from "./utils";

type MainMode = "chat" | "review";

const EMPTY_EVENTS: SessionEvent[] = [];
const NOOP_ASYNC = async () => {};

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
  const {
    theme,
    setTheme,
    cycleTheme,
    accent,
    setAccent,
    minimalFont,
    setMinimalFont,
    cycleMinimalFont,
    setFontSizeDelta,
    stepFontSizeDelta,
    setSidebarFontSizeDelta,
    stepSidebarFontSizeDelta,
  } = useTheme();
  const isMobile = platform.kind === "mobile";
  const canEditConnection = isMobile || Boolean(platform.saveConnection);
  const isCompact = useIsCompactViewport(isMobile);
  const isTabletOrWider = useMediaQuery("(min-width: 700px)");
  const shouldAutoFocusComposer = !isMobile || isTabletOrWider;

  const [sidebarOpen, setSidebarOpen] = useState(!isCompact);
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(() =>
    readStorage(localStorage, "lagrange.sidebarMode.v1") === "inbox" ? "inbox" : "projects",
  );
  const [mainMode, setMainMode] = useState<MainMode>(() =>
    readStorage(sessionStorage, "lagrange:mainMode") === "review" ? "review" : "chat",
  );
  const [reviewMounted, setReviewMounted] = useState(mainMode === "review");
  const [modalMode, setModalMode] = useState<ModalMode>(null);
  const [renameRequest, setRenameRequest] = useState<{ sessionId: string; seq: number } | null>(
    null,
  );
  const renameRequestRef = useRef(renameRequest);
  renameRequestRef.current = renameRequest;

  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const sideComposerRef = useRef<HTMLTextAreaElement | null>(null);
  const [sideFocused, setSideFocused] = useState(false);
  const sideFocusedRef = useRef(false);
  sideFocusedRef.current = sideFocused;

  const focusComposer = useCallback((stateUpdate?: () => void) => {
    sideFocusedRef.current = false;
    setSideFocused(false);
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

  const focusComposerDelayed = useCallback(() => {
    setTimeout(() => composerRef.current?.focus(), 30);
  }, []);

  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const toggleSidebar = useCallback(() => setSidebarOpen((o) => !o), []);
  const handleChangeInboxMode = useCallback((enabled: boolean) => {
    const next: SidebarMode = enabled ? "inbox" : "projects";
    setSidebarMode(next);
    writeStorage(localStorage, "lagrange.sidebarMode.v1", next);
  }, []);
  const toggleSidebarMode = useCallback(() => {
    setSidebarMode((prev) => {
      const next: SidebarMode = prev === "inbox" ? "projects" : "inbox";
      writeStorage(localStorage, "lagrange.sidebarMode.v1", next);
      return next;
    });
  }, []);

  const daemon = useDaemonConnection(platform);
  const artifacts = useArtifactsPanel({
    isCompact,
    onCloseSidebar: closeSidebar,
    runWithComposerFocus,
  });

  const resetToChat = useCallback(
    (closeSidebarIfCompact = false) => {
      setMainMode("chat");
      artifacts.setArtifactsOpen(false);
      if (closeSidebarIfCompact && isCompact) {
        setSidebarOpen(false);
      }
    },
    [artifacts.setArtifactsOpen, isCompact],
  );

  const openImportModal = useCallback(() => setModalMode("import"), []);
  const openMobilePairModal = useCallback(() => setModalMode("mobile-info"), []);
  const openConnectionEditor = useCallback(
    () => daemon.setEditingConnection(true),
    [daemon.setEditingConnection],
  );

  const focusSideComposer = useCallback(() => {
    sideFocusedRef.current = true;
    setSideFocused(true);
    setTimeout(() => sideComposerRef.current?.focus(), 30);
  }, []);

  const handleOpenSideSession = useCallback(() => {
    sideFocusedRef.current = true;
    setSideFocused(true);
    setMainMode("chat");
    artifacts.openFork();
    if (isCompact) {
      setSidebarOpen(false);
    }
    focusSideComposer();
  }, [artifacts.openFork, isCompact, focusSideComposer]);

  const ws = useWorkspaceSessions({
    client: daemon.client,
    platform,
    isCompact,
    isMobile,
    sidePanelOpen: artifacts.forkOpen,
    onResetToChat: resetToChat,
    onOpenSideSession: handleOpenSideSession,
    runWithComposerFocus,
    focusComposerDelayed,
    onOpenImportModal: openImportModal,
    onBootError: daemon.setBootError,
  });

  const stream = useSessionEvents({
    client: daemon.client,
    activeSessionId: ws.activeSessionId,
    secondarySessionId:
      artifacts.forkOpen && !ws.sideDraft ? (ws.activeSideSession?.id ?? null) : null,
    onRefresh: ws.hydrateSnapshot,
  });

  const reviewVisible = mainMode === "review" && Boolean(ws.activeWorkspace);

  const drawers = useMobileDrawers({
    isCompact,
    disabled: Boolean(modalMode),
    sidebarOpen,
    artifactsOpen: artifacts.panelOpen && !reviewVisible,
    hasActiveSession: Boolean(ws.activeSessionId),
    onSetSidebarOpen: setSidebarOpen,
    onSetArtifactsOpen: artifacts.setArtifactsOpen,
  });

  const [contextSoftLimit, setContextSoftLimit] = useState<number | null>(null);

  const applyDaemonConfig = useCallback((cfg: { autoCompact?: { enabled: boolean; tokenThreshold: number } }) => {
    setContextSoftLimit(
      cfg.autoCompact?.enabled && cfg.autoCompact.tokenThreshold > 0
        ? cfg.autoCompact.tokenThreshold
        : null,
    );
  }, []);

  useEffect(() => {
    const client = daemon.client;
    if (!client) {
      return;
    }
    let cancelled = false;
    void client
      .getConfig()
      .then((cfg) => {
        if (!cancelled) {
          applyDaemonConfig(cfg);
        }
      })
      .catch(() => {
        // Non-critical: fall back to model context size
      });
    return () => {
      cancelled = true;
    };
  }, [daemon.client, applyDaemonConfig]);

  const activeWorkspaceId = ws.activeWorkspace?.id ?? null;
  const reviewComments = useReviewComments(activeWorkspaceId, ws.draftWorkspaceId);

  useEffect(() => {
    writeStorage(sessionStorage, "lagrange:mainMode", mainMode);
  }, [mainMode]);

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

  // Focus the chat composer whenever returning to chat mode on desktop or tablet
  useEffect(() => {
    if (
      shouldAutoFocusComposer &&
      mainMode === "chat" &&
      !modalMode &&
      !renameRequestRef.current &&
      !sideFocusedRef.current
    ) {
      composerRef.current?.focus();
    }
  }, [shouldAutoFocusComposer, mainMode, ws.activeSessionId, modalMode]);

  // Dismiss the mobile soft keyboard when opening the projects drawer, artifacts drawer, or review view
  useEffect(() => {
    if (isCompact && (sidebarOpen || artifacts.artifactsOpen || mainMode === "review")) {
      composerRef.current?.blur();
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    }
  }, [isCompact, sidebarOpen, artifacts.artifactsOpen, mainMode]);

  const toggleReviewMode = useCallback(() => {
    if (mainMode === "review") {
      runWithComposerFocus(() => setMainMode("chat"));
    } else {
      setMainMode("review");
    }
  }, [mainMode, runWithComposerFocus]);

  const isSideTarget = Boolean(
    artifacts.forkOpen && !ws.sideDraft && sideFocused && ws.activeSideSession,
  );
  const focusedSession = isSideTarget ? ws.activeSideSession : ws.activeSession;

  const handleStartRenameActive = useCallback(() => {
    if (!focusedSession || focusedSession.archived) {
      return;
    }
    setSidebarOpen(true);
    const sessionId = focusedSession.id;
    setRenameRequest((prev) => ({ sessionId, seq: (prev?.seq ?? 0) + 1 }));
  }, [focusedSession]);

  const clearRenameRequest = useCallback(() => {
    setRenameRequest(null);
  }, []);

  const handleOpenFork = useCallback(() => {
    if (!ws.activeSessionId) {
      return;
    }
    ws.setSideDraft(!ws.activeSideSession);
    artifacts.openFork();
    focusSideComposer();
  }, [ws.activeSessionId, ws.activeSideSession, ws.setSideDraft, artifacts.openFork, focusSideComposer]);

  const handleRefork = useCallback(() => {
    if (!ws.activeSessionId) {
      return;
    }
    ws.setSideDraft(true);
    artifacts.openFork();
    focusSideComposer();
  }, [ws.activeSessionId, ws.setSideDraft, artifacts.openFork, focusSideComposer]);

  const handleArchiveSideChat = useCallback(() => {
    if (ws.sideDraft) {
      if (ws.activeSideSessions.length > 0) {
        ws.setSideDraft(false);
        focusSideComposer();
      } else {
        artifacts.closeArtifacts();
      }
      return;
    }
    const side = ws.activeSideSession;
    if (!side) {
      return;
    }
    const hasRemaining = ws.activeSideSessions.some((s) => s.id !== side.id);
    ws.setSelectedSideSessionId(null);
    void ws.handleArchiveSession(side);
    if (hasRemaining) {
      focusSideComposer();
    } else {
      artifacts.closeArtifacts();
    }
  }, [
    ws.sideDraft,
    ws.setSideDraft,
    ws.activeSideSession,
    ws.activeSideSessions,
    ws.setSelectedSideSessionId,
    ws.handleArchiveSession,
    focusSideComposer,
    artifacts.closeArtifacts,
  ]);

  const handleOpenPanelDropdown = useCallback(() => {
    document
      .querySelector<HTMLButtonElement>(
        '.artifacts-panel .config-trigger[data-dropdown="panel-top"], .artifacts-drawer .config-trigger[data-dropdown="panel-top"]',
      )
      ?.click();
  }, []);

  const handleSwapPanelFocus = useCallback(() => {
    const rightEl = document.querySelector<HTMLElement>(".artifacts-panel, .artifacts-drawer");
    const inRightPanel = Boolean(
      rightEl && document.activeElement && rightEl.contains(document.activeElement),
    );
    if (inRightPanel) {
      focusComposer(() => setMainMode("chat"));
    } else if (artifacts.forkOpen) {
      focusSideComposer();
    } else if (artifacts.artifactsOpen) {
      document
        .querySelector<HTMLElement>(".artifacts-view .artifacts-body")
        ?.focus({ preventScroll: true });
    }
  }, [focusComposer, artifacts.forkOpen, artifacts.artifactsOpen, focusSideComposer]);

  const handleOpenModelPicker = useCallback(() => {
    const sideEl = document.querySelector<HTMLElement>(".side-chat-view");
    const inSide = Boolean(
      sideEl && document.activeElement && sideEl.contains(document.activeElement),
    );
    const scope = inSide ? sideEl : document.querySelector<HTMLElement>(".main-pane .chat-view");
    scope?.querySelector<HTMLButtonElement>('.config-trigger[data-dropdown="model"]')?.click();
  }, []);

  const commands = useAppShortcuts({
    modalMode,
    setModalMode,
    activeSessionId: ws.activeSessionId,
    activeSessionArchived: Boolean(focusedSession?.archived),
    activeSessionResolved: Boolean(focusedSession?.resolved),
    sidebarMode,
    artifactsOpen: artifacts.artifactsOpen,
    forkOpen: artifacts.forkOpen,
    isMobile,
    isCompact,
    canPickWorkspaceFolder: Boolean(platform.pickWorkspaceFolder),
    onNewSession: useCallback(() => void ws.handleNewSession(), [ws.handleNewSession]),
    onAddWorkspace: useCallback(() => void ws.handleAddWorkspace(), [ws.handleAddWorkspace]),
    onOpenImport: useCallback(() => void ws.handleOpenImport(), [ws.handleOpenImport]),
    onToggleReview: toggleReviewMode,
    onOpenArtifacts: useCallback(
      () => artifacts.setArtifactsOpen(true),
      [artifacts.setArtifactsOpen],
    ),
    onCloseArtifacts: artifacts.closeArtifacts,
    onOpenFork: handleOpenFork,
    onRefork: handleRefork,
    onCloseFork: artifacts.closeArtifacts,
    onFocusForkComposer: focusSideComposer,
    onArchiveSideChat: handleArchiveSideChat,
    onSwapPanelFocus: handleSwapPanelFocus,
    onOpenPanelDropdown: handleOpenPanelDropdown,
    onOpenModelPicker: handleOpenModelPicker,
    onToggleSidebar: toggleSidebar,
    onToggleSidebarMode: toggleSidebarMode,
    onCloseSidebar: closeSidebar,
    onEditConnection: openConnectionEditor,
    onRestartDaemon: platform.restartDaemon
      ? () => {
          void platform.restartDaemon?.().then((restarted) => {
            if (restarted) {
              window.location.reload();
            }
          });
        }
      : undefined,
    onFocusComposer: useCallback(
      () => focusComposer(() => setMainMode("chat")),
      [focusComposer],
    ),
    onRenameActive: handleStartRenameActive,
    onToggleArchiveActive: useCallback(
      () => void ws.handleToggleArchiveActive(),
      [ws.handleToggleArchiveActive],
    ),
    onToggleResolveActive: useCallback(() => {
      if (isSideTarget && ws.activeSideSession) {
        if (!ws.activeSideSession.archived) {
          void ws.handleToggleResolveSession(ws.activeSideSession);
        }
      } else {
        void ws.handleToggleResolveActive();
      }
    }, [isSideTarget, ws.activeSideSession, ws.handleToggleResolveSession, ws.handleToggleResolveActive]),
    onCancelActiveSession: useCallback(() => {
      if (isSideTarget) {
        void ws.handleCancelSide();
      } else {
        void ws.handleCancelActive();
      }
    }, [isSideTarget, ws.handleCancelSide, ws.handleCancelActive]),
    onSetTheme: setTheme,
    onCycleTheme: cycleTheme,
    onSetMinimalFont: setMinimalFont,
    onCycleMinimalFont: cycleMinimalFont,
    onStepFontSize: stepFontSizeDelta,
    onResetFontSize: useCallback(() => setFontSizeDelta(0), [setFontSizeDelta]),
    onStepSidebarFontSize: stepSidebarFontSizeDelta,
    onResetSidebarFontSize: useCallback(
      () => setSidebarFontSizeDelta(0),
      [setSidebarFontSizeDelta],
    ),
  });

  const resolveChatImageSrc = useCallback(
    (src: string) =>
      daemon.client && ws.activeSessionId
        ? resolveSessionAssetSrc(
            (sid, name) => daemon.client!.getArtifactFileUrl(sid, name),
            ws.activeSessionId,
            src,
          )
        : src,
    [daemon.client, ws.activeSessionId],
  );

  const resolveSideChatImageSrc = useCallback(
    (src: string) =>
      daemon.client && ws.activeSideSession
        ? resolveSessionAssetSrc(
            (sid, name) => daemon.client!.getArtifactFileUrl(sid, name),
            ws.activeSideSession.id,
            src,
          )
        : src,
    [daemon.client, ws.activeSideSession],
  );

  const handleLoadOlderSide = useCallback(
    () =>
      ws.activeSideSession ? stream.handleLoadOlder(ws.activeSideSession.id) : Promise.resolve(),
    [stream.handleLoadOlder, ws.activeSideSession],
  );

  const handleSidebarNewSession = useCallback(
    (wsId: string) => {
      void ws.handleNewSession(wsId);
    },
    [ws.handleNewSession],
  );
  const handleSidebarReorderWorkspaces = useCallback(
    (ids: string[]) => {
      void ws.handleReorderWorkspaces(ids);
    },
    [ws.handleReorderWorkspaces],
  );
  const handleSidebarReorderPinned = useCallback(
    (ids: string[]) => {
      void ws.handleReorderPinnedSessions(ids);
    },
    [ws.handleReorderPinnedSessions],
  );
  const handleLoadOlderActive = useCallback(
    () => (ws.activeSessionId ? stream.handleLoadOlder(ws.activeSessionId) : Promise.resolve()),
    [stream.handleLoadOlder, ws.activeSessionId],
  );
  const closeArtifactsCompact = useCallback(
    () => artifacts.setArtifactsOpen(false),
    [artifacts.setArtifactsOpen],
  );
  const openSettingsModal = useCallback(() => {
    setModalMode("settings");
  }, []);
  const handleSearchSessions = useCallback(
    async (q: string) => {
      if (!daemon.client) {
        return [];
      }
      return daemon.client.searchSessions(q);
    },
    [daemon.client],
  );
  const handleFetchQuota = useCallback(async () => {
    if (!daemon.client) {
      return { groups: [], fetchedAt: Date.now() };
    }
    return daemon.client.getAccountQuota();
  }, [daemon.client]);

  const draftProjectPicker = useMemo(
    () => ({
      workspaces: ws.workspaces,
      selectedWorkspaceId: ws.draftWorkspaceId,
      onSelectWorkspace: ws.setDraftWorkspaceId,
      onPickNewProject: ws.handlePickNewDraftProject,
    }),
    [ws.workspaces, ws.draftWorkspaceId, ws.setDraftWorkspaceId, ws.handlePickNewDraftProject],
  );
  const draftWorktreePicker = useMemo(
    () =>
      ws.draftWorkspaceId && ws.draftWorktrees.length > 0
        ? {
            worktrees: ws.draftWorktrees,
            selection: ws.draftWorktree,
            onSelect: ws.setDraftWorktree,
          }
        : undefined,
    [ws.draftWorkspaceId, ws.draftWorktrees, ws.draftWorktree, ws.setDraftWorktree],
  );

  const sessionMeta = useMemo(
    () => ({
      chatBindingsBySession: ws.chatBindingsBySession,
      vcsStatusBySession: ws.vcsStatusBySession,
    }),
    [ws.chatBindingsBySession, ws.vcsStatusBySession],
  );

  if (!daemon.connectionLoaded) {
    return (
      <div className="empty-state">
        <div style={{ color: "var(--text-muted)" }}>Starting Lagrange...</div>
      </div>
    );
  }

  if (canEditConnection && (!daemon.connection || daemon.editingConnection || daemon.bootError)) {
    return (
      <ConnectionScreen
        initialConnection={daemon.connection}
        initialError={daemon.bootError}
        canCancel={Boolean(daemon.connection && !daemon.bootError)}
        onConnected={(conn) => void daemon.saveConnection(conn)}
        onCancel={() => daemon.setEditingConnection(false)}
      />
    );
  }

  if (daemon.bootError) {
    return (
      <div className="empty-state">
        <div style={{ color: "var(--danger)", fontWeight: 600 }}>
          Failed to connect to Lagrange daemon
        </div>
        <div style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}>{daemon.bootError}</div>
      </div>
    );
  }

  const activeVcsStatus =
    (ws.activeSession ? ws.vcsStatusBySession[ws.activeSession.id] : undefined) ??
    (ws.activeWorkspace ? ws.vcsStatusByWs[ws.activeWorkspace.id] : undefined);
  const sidebarNode = (
    <Sidebar
      sidebarMode={sidebarMode}
      workspaces={ws.workspaces}
      vcsStatusByWs={ws.vcsStatusByWs}
      sessionMeta={sessionMeta}
      sessions={ws.sessions}
      activeSessionId={focusedSession?.id ?? ws.activeSessionId}
      activeWorkspaceId={activeWorkspaceId}
      onSelectSession={ws.handleSelectSession}
      onNewSession={handleSidebarNewSession}
      onReorderWorkspaces={handleSidebarReorderWorkspaces}
      onTogglePinSession={ws.handleTogglePinSession}
      onReorderPinnedSessions={handleSidebarReorderPinned}
      onToggleResolveSession={ws.handleToggleResolveSession}
      onRenameSession={ws.handleRenameSession}
      renameRequest={renameRequest}
      onConsumeRenameRequest={clearRenameRequest}
      onArchiveSession={ws.handleArchiveSession}
      onOpenSessionFolder={ws.handleOpenSessionFolder}
      onDeleteSession={ws.handleDeleteSession}
      onToggleChatPause={ws.handleToggleChatPause}
      onUnbindChat={ws.handleUnbindChat}
      onOpenWorkspaceFolder={platform.openFolder ? ws.handleOpenWorkspaceFolder : undefined}
      onRenameWorkspace={ws.handleRenameWorkspace}
      onArchiveWorkspace={ws.handleArchiveWorkspace}
      onDeleteWorkspace={ws.handleDeleteWorkspace}
    />
  );

  const showingSideDraft = ws.sideDraft || !ws.activeSideSession;
  const sideChatFocused = artifacts.forkOpen && sideFocused && !reviewVisible;
  const scrollKeysBase = !modalMode && shouldAutoFocusComposer && !reviewVisible;
  const showSideDropdown =
    ws.activeSideSessions.length > 1 || (showingSideDraft && ws.activeSideSessions.length > 0);
  const sideChatTitle = showingSideDraft
    ? "New side chat"
    : (ws.activeSideSession?.title || "Side chat");

  const sideChatNode =
    daemon.client && ws.activeSession ? (
      <div
        className="artifacts-view side-chat-view"
        onFocusCapture={() => setSideFocused(true)}
        onMouseDownCapture={() => setSideFocused(true)}
      >
        <div className="review-toolbar">
          <div className="artifacts-selector">
            {showSideDropdown ? (
              <Dropdown
                label={<span className="artifact-dropdown-label">{sideChatTitle}</span>}
                title={sideChatTitle}
                triggerClassName="artifact-dropdown-trigger"
                dropdownId="panel-top"
                menuDown
                resetOn={artifacts.forkOpen}
              >
                {(close) =>
                  ws.activeSideSessions.map((side) => (
                    <button
                      key={side.id}
                      type="button"
                      className={`config-menu-item${!showingSideDraft && ws.activeSideSession?.id === side.id ? " active" : ""}`}
                      title={side.title}
                      onClick={() => {
                        ws.setSideDraft(false);
                        ws.setSelectedSideSessionId(side.id);
                        close();
                        focusSideComposer();
                      }}
                    >
                      <span>{side.title}</span>
                    </button>
                  ))
                }
              </Dropdown>
            ) : (
              <span className="review-toolbar-summary">{sideChatTitle}</span>
            )}
          </div>
          <div className="review-toolbar-actions">
            <button
              type="button"
              className="secondary-btn"
              disabled={showingSideDraft}
              onClick={handleRefork}
              title="Fork a fresh side chat from the parent conversation"
            >
              Re-fork
            </button>
            <button
              type="button"
              className="secondary-btn"
              onClick={isCompact ? closeArtifactsCompact : artifacts.closeArtifacts}
            >
              Close
            </button>
          </div>
        </div>
        {showingSideDraft && ws.draftSideSession ? (
          <ChatView
            session={ws.draftSideSession}
            events={EMPTY_EVENTS}
            composerRef={sideComposerRef}
            scrollKeysEnabled={scrollKeysBase && sideChatFocused}
            onSendPrompt={ws.handleSendSideDraftPrompt}
            onCancel={NOOP_ASYNC}
            onSetConfig={ws.setSideDraftConfigValue}
            onResolvePermission={NOOP_ASYNC}
            onToggleArchive={NOOP_ASYNC}
            onOpenArtifact={artifacts.openArtifact}
            onFetchQuota={handleFetchQuota}
            contextSoftLimit={contextSoftLimit}
          />
        ) : ws.activeSideSession ? (
          <ChatView
            session={ws.activeSideSession}
            events={stream.eventsBySession[ws.activeSideSession.id] ?? EMPTY_EVENTS}
            hasMore={Boolean(stream.hasMoreBySession[ws.activeSideSession.id])}
            loadingOlder={Boolean(stream.loadingOlderBySession[ws.activeSideSession.id])}
            composerRef={sideComposerRef}
            scrollKeysEnabled={scrollKeysBase && sideChatFocused}
            onLoadOlder={handleLoadOlderSide}
            onSendPrompt={ws.handleSendSidePrompt}
            onCancel={ws.handleCancelSide}
            onSetConfig={ws.handleSetSideConfig}
            onResolvePermission={ws.handleResolveSidePermission}
            onToggleArchive={async () => {
              if (ws.activeSideSession) {
                await ws.handleArchiveSession(ws.activeSideSession);
              }
            }}
            onOpenArtifact={artifacts.openArtifact}
            onFetchQuota={handleFetchQuota}
            contextSoftLimit={contextSoftLimit}
            resolveImageSrc={resolveSideChatImageSrc}
          />
        ) : null}
      </div>
    ) : null;

  return (
    <div
      className={`app-shell${isMobile ? " platform-mobile" : ""}${isCompact ? " layout-compact" : ""}`}
    >
      <Topbar
        isCompact={isCompact}
        isMobile={isMobile}
        hasClient={Boolean(daemon.client)}
        isReviewMode={mainMode === "review"}
        activeVcsStatus={activeVcsStatus}
        windowControls={platform.windowControls}
        onToggleSidebar={toggleSidebar}
        onToggleReview={toggleReviewMode}
        onOpenMobilePair={openMobilePairModal}
        onOpenSettings={openSettingsModal}
      />

      <div
        className="workspace-body"
        onTouchStart={drawers.handleTouchStart}
        onTouchMove={drawers.handleTouchMove}
        onTouchEnd={drawers.handleTouchEnd}
        onTouchCancel={drawers.handleTouchEnd}
      >
        {isCompact && (sidebarOpen || (artifacts.panelOpen && !reviewVisible) || drawers.anyDrawerDragging) && (
          <div
            className={`sidebar-backdrop${drawers.anyDrawerDragging ? " dragging" : ""}`}
            style={{ opacity: drawers.backdropOpacity }}
            onClick={() => {
              setSidebarOpen(false);
              artifacts.setArtifactsOpen(false);
            }}
            aria-hidden="true"
          />
        )}
        {isCompact ? (
          <div
            className={`sidebar-drawer${sidebarOpen ? " open" : ""}${drawers.sidebarDragPx !== null ? " dragging" : ""}`}
            style={
              drawers.sidebarDragPx !== null
                ? { transform: `translateX(${drawers.sidebarDragPx - drawers.drawerWidth}px)` }
                : undefined
            }
          >
            {sidebarNode}
          </div>
        ) : (
          sidebarOpen && sidebarNode
        )}

        <main
          className="main-pane"
          onFocusCapture={() => setSideFocused(false)}
          onMouseDownCapture={() => setSideFocused(false)}
        >
          {reviewMounted && daemon.client && ws.activeWorkspace && (
            <ReviewView
              client={daemon.client}
              workspace={ws.activeWorkspace}
              activeSessionId={ws.activeSessionId}
              compact={isCompact}
              hidden={mainMode !== "review"}
              comments={reviewComments.activeComments}
              onCommentsChange={reviewComments.handleActiveCommentsChange}
            />
          )}
          {ws.activeSession && daemon.client ? (
            <ChatView
              hidden={reviewVisible}
              session={ws.activeSession}
              events={stream.eventsBySession[ws.activeSession.id] ?? EMPTY_EVENTS}
              hasMore={Boolean(stream.hasMoreBySession[ws.activeSession.id])}
              loadingOlder={Boolean(stream.loadingOlderBySession[ws.activeSession.id])}
              composerRef={composerRef}
              scrollKeysEnabled={scrollKeysBase && !sideChatFocused}
              reviewComments={reviewComments.activeComments}
              onRemoveReviewComment={reviewComments.removeActiveComment}
              onClearReviewComments={reviewComments.clearActiveComments}
              onLoadOlder={handleLoadOlderActive}
              onSendPrompt={ws.handleSendActivePrompt}
              onCancel={ws.handleCancelActive}
              onSetConfig={ws.handleSetActiveConfig}
              onResolvePermission={ws.handleResolveActivePermission}
              onToggleArchive={ws.handleToggleArchiveActive}
              onOpenArtifact={artifacts.openArtifact}
              onFetchQuota={handleFetchQuota}
              contextSoftLimit={contextSoftLimit}
              resolveImageSrc={resolveChatImageSrc}
            />
          ) : daemon.client ? (
            <ChatView
              hidden={reviewVisible}
              session={ws.draftSession}
              events={EMPTY_EVENTS}
              composerRef={composerRef}
              scrollKeysEnabled={scrollKeysBase && !sideChatFocused}
              reviewComments={reviewComments.draftComments}
              onRemoveReviewComment={reviewComments.removeDraftComment}
              onClearReviewComments={reviewComments.clearDraftComments}
              projectPicker={draftProjectPicker}
              worktreePicker={draftWorktreePicker}
              onSendPrompt={ws.handleSendDraftPrompt}
              onCancel={NOOP_ASYNC}
              onSetConfig={ws.setDraftConfigValue}
              onResolvePermission={NOOP_ASYNC}
              onToggleArchive={NOOP_ASYNC}
              onFetchQuota={handleFetchQuota}
            />
          ) : null}
        </main>

        {daemon.client && ws.activeSession && isCompact ? (
          <div
            className={`artifacts-drawer${artifacts.panelOpen && !reviewVisible ? " open" : ""}${drawers.artifactsDragPx !== null ? " dragging" : ""}`}
            style={
              drawers.artifactsDragPx !== null
                ? {
                    transform: `translateX(${drawers.artifactsDrawerWidth - drawers.artifactsDragPx}px)`,
                  }
                : undefined
            }
          >
            {artifacts.forkOpen ? (
              sideChatNode
            ) : (
              <ArtifactsView
                client={daemon.client}
                sessionId={ws.activeSession.id}
                initialArtifactName={artifacts.selectedArtifactName}
                open={artifacts.artifactsOpen}
                onClose={closeArtifactsCompact}
              />
            )}
          </div>
        ) : (
          daemon.client &&
          ws.activeSession &&
          artifacts.panelOpen && (
            <aside
              className="artifacts-panel"
              style={{
                width: artifacts.clampedWidth,
                display: reviewVisible ? "none" : undefined,
              }}
            >
              <div
                className={`artifacts-resize-handle${artifacts.resizingArtifacts ? " active" : ""}`}
                onMouseDown={artifacts.handleResizeStart}
                onDoubleClick={artifacts.resetWidth}
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize side panel"
                title="Drag to resize (double-click to reset)"
              />
              {artifacts.forkOpen ? (
                sideChatNode
              ) : (
                <ArtifactsView
                  client={daemon.client}
                  sessionId={ws.activeSession.id}
                  initialArtifactName={artifacts.selectedArtifactName}
                  open={artifacts.artifactsOpen}
                  onClose={artifacts.closeArtifacts}
                />
              )}
            </aside>
          )
        )}
      </div>

      {modalMode && modalMode !== "mobile-info" && modalMode !== "settings" && (
        <QuickSwitcher
          mode={modalMode}
          workspaces={ws.workspaces}
          vcsStatusByWs={ws.vcsStatusByWs}
          sessions={ws.sessions}
          activeSessionId={focusedSession?.id ?? ws.activeSessionId}
          sessionMeta={sessionMeta}
          externalSessions={ws.externalSessions}
          loadingExternal={ws.loadingExternal}
          commands={commands}
          onSelectSession={ws.handleSelectSession}
          onSearchSessions={handleSearchSessions}
          onImportSession={(ext) => void ws.handleImportSession(ext)}
          onClose={() => setModalMode(null)}
        />
      )}

      {modalMode === "mobile-info" && daemon.client && (
        <MobileConnectModal client={daemon.client} onClose={() => setModalMode(null)} />
      )}

      {modalMode === "settings" && daemon.client && (
        <SettingsModal
          client={daemon.client}
          activeWorkspaceId={ws.activeWorkspace?.id ?? null}
          theme={theme}
          onChangeTheme={setTheme}
          accent={accent}
          onChangeAccent={setAccent}
          minimalFont={minimalFont}
          onChangeMinimalFont={setMinimalFont}
          inboxMode={sidebarMode === "inbox"}
          onChangeInboxMode={handleChangeInboxMode}
          onEditConnection={canEditConnection ? openConnectionEditor : undefined}
          onConfigSaved={applyDaemonConfig}
          onClose={() => setModalMode(null)}
        />
      )}
    </div>
  );
}
