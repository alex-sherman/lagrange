import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectAction, ProjectActionRun, SessionEvent } from "@lagrange/shared";
import { ChatView } from "./components/ChatView";
import { ConnectionScreen } from "./components/ConnectionScreen";
import { MobileConnectModal } from "./components/MobileConnectModal";
import { QuickSwitcher } from "./components/QuickSwitcher";
import { SettingsModal, type SettingsTab } from "./components/SettingsModal";
import { resolveSidePanelTab, SidePanel } from "./components/SidePanel";
import { Sidebar, type SidebarMode } from "./components/Sidebar";
import { Topbar } from "./components/Topbar";
import { resolveSessionVcsStatus } from "./components/VcsIndicators";
import { useAppShortcuts, type ModalMode } from "./hooks/useAppShortcuts";
import { useArtifactsPanel } from "./hooks/useArtifactsPanel";
import { useDaemonConnection } from "./hooks/useDaemonConnection";
import { useIsCompactViewport, useMediaQuery } from "./hooks/useMediaQuery";
import { useMobileDrawers } from "./hooks/useMobileDrawers";
import { useReviewComments } from "./hooks/useReviewComments";
import { useSessionEvents } from "./hooks/useSessionEvents";
import { useWorkspaceSessions } from "./hooks/useWorkspaceSessions";
import { parseLagrangeConvUrl, PlatformProvider, type PlatformAdapter } from "./platform";
import { useTheme } from "./theme";
import { readStorage, resolveSessionAssetSrc, writeStorage } from "./utils";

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
    backdropOpacity,
    setBackdropOpacity,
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
  const [reviewTreeOpen, setReviewTreeOpen] = useState(false);
  const [modalMode, setModalMode] = useState<ModalMode>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [renameRequest, setRenameRequest] = useState<{ sessionId: string; seq: number } | null>(
    null,
  );
  const renameRequestRef = useRef(renameRequest);
  renameRequestRef.current = renameRequest;

  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  const focusComposer = useCallback((stateUpdate?: () => void) => {
    stateUpdate?.();
    const el = composerRef.current;
    if (!el) {
      return;
    }
    const mainPane = el.closest<HTMLElement>(".main-pane");
    if (mainPane && mainPane.style.display === "none") {
      mainPane.style.display = "";
    }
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
      artifacts.setArtifactsOpen(false);
      if (closeSidebarIfCompact && isCompact) {
        setSidebarOpen(false);
      }
    },
    [artifacts.setArtifactsOpen, isCompact],
  );

  const openImportModal = useCallback(() => setModalMode("import"), []);
  const openMobilePairModal = useCallback(() => setModalMode("mobile-info"), []);
  const openSettingsModal = useCallback(() => {
    setSettingsTab("general");
    setModalMode("settings");
  }, []);
  const openSchedulesModal = useCallback(() => {
    setSettingsTab("schedules");
    setModalMode("settings");
  }, []);
  const openConnectionEditor = useCallback(
    () => daemon.setEditingConnection(true),
    [daemon.setEditingConnection],
  );

  const ws = useWorkspaceSessions({
    client: daemon.client,
    platform,
    isCompact,
    isMobile,
    onResetToChat: resetToChat,
    runWithComposerFocus,
    focusComposerDelayed,
    onOpenImportModal: openImportModal,
    onBootError: daemon.setBootError,
  });

  const stream = useSessionEvents({
    client: daemon.client,
    activeSessionId: ws.activeSessionId,
    onRefresh: ws.hydrateSnapshot,
  });

  const activeWorkspaceId = ws.activeWorkspace?.id ?? null;
  const activeSessionId = ws.activeSessionId;
  const reviewComments = useReviewComments(activeWorkspaceId, ws.draftWorkspaceId);

  const pendingDeepLinkRef = useRef<string | null>(null);
  const tryOpenDeepLink = useCallback(
    (targetId: string) => {
      const matched = ws.sessions.find((s) => s.id === targetId || s.acpSessionId === targetId);
      if (matched) {
        pendingDeepLinkRef.current = null;
        ws.handleSelectSession(matched);
        return true;
      }
      pendingDeepLinkRef.current = targetId;
      return false;
    },
    [ws.sessions, ws.handleSelectSession],
  );

  useEffect(() => {
    const pending = pendingDeepLinkRef.current;
    if (pending) {
      tryOpenDeepLink(pending);
    }
  }, [ws.sessions, tryOpenDeepLink]);

  useEffect(() => {
    const handleUrl = (url: string) => {
      const targetId = parseLagrangeConvUrl(url);
      if (targetId) {
        tryOpenDeepLink(targetId);
      }
    };
    const unsub = platform.onOpenUrl?.(handleUrl);
    if (platform.consumePendingOpenUrl) {
      void platform.consumePendingOpenUrl().then((url) => {
        if (url) {
          handleUrl(url);
        }
      });
    }
    return () => {
      unsub?.();
    };
  }, [platform, tryOpenDeepLink]);

  const [projectActions, setProjectActions] = useState<ProjectAction[]>([]);
  const [projectActionRuns, setProjectActionRuns] = useState<Record<string, ProjectActionRun>>({});

  useEffect(() => {
    const client = daemon.client;
    if (!client || !activeWorkspaceId) {
      setProjectActions([]);
      setProjectActionRuns({});
      return;
    }
    let cancelled = false;
    void client
      .listProjectActions(activeWorkspaceId, activeSessionId)
      .then((res) => {
        if (cancelled) {
          return;
        }
        setProjectActions(res.actions);
        setProjectActionRuns(Object.fromEntries(res.runs.map((r) => [r.actionId, r])));
      })
      .catch(() => {
        if (!cancelled) {
          setProjectActions([]);
          setProjectActionRuns({});
        }
      });
    const unsub = client.onMessage((msg) => {
      if (msg.type === "project_action_updated" && msg.run.workspaceId === activeWorkspaceId) {
        setProjectActionRuns((prev) => ({ ...prev, [msg.run.actionId]: msg.run }));
      }
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [daemon.client, activeWorkspaceId, activeSessionId]);

  const handleRunProjectAction = useCallback(
    (action: ProjectAction) => {
      if (!daemon.client || !activeWorkspaceId) {
        return;
      }
      void daemon.client
        .runProjectAction(activeWorkspaceId, action.id, activeSessionId)
        .then((run) => {
          setProjectActionRuns((prev) => ({ ...prev, [run.actionId]: run }));
        })
        .catch(() => {
          // Daemon returns 409 if already running or 404 if removed from .lagrange.json
        });
    },
    [daemon.client, activeWorkspaceId, activeSessionId],
  );

  const visibleProjectActions = useMemo(
    () => (isMobile ? projectActions.filter((a) => !a.desktopOnly) : projectActions),
    [isMobile, projectActions],
  );

  const effectivePanelTab = resolveSidePanelTab(
    artifacts.activeTab,
    Boolean(ws.activeSession),
    Boolean(ws.activeWorkspace),
    visibleProjectActions.length > 0,
  );
  const panelOpen = artifacts.artifactsOpen && Boolean(effectivePanelTab);
  const reviewVisible = panelOpen && effectivePanelTab === "diff";
  const diffExpanded = !isCompact && reviewVisible;

  const drawers = useMobileDrawers({
    isCompact,
    disabled: Boolean(modalMode) || (reviewVisible && reviewTreeOpen),
    sidebarOpen,
    artifactsOpen: panelOpen,
    hasActiveSession: Boolean(effectivePanelTab),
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

  // Focus the chat composer whenever returning to chat mode on desktop or tablet
  useEffect(() => {
    if (
      shouldAutoFocusComposer &&
      !diffExpanded &&
      !modalMode &&
      !renameRequestRef.current
    ) {
      composerRef.current?.focus();
    }
  }, [shouldAutoFocusComposer, diffExpanded, ws.activeSessionId, modalMode]);

  // Dismiss the mobile soft keyboard when opening the projects drawer or side panel drawer
  useEffect(() => {
    if (isCompact && (sidebarOpen || panelOpen)) {
      composerRef.current?.blur();
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    }
  }, [isCompact, sidebarOpen, panelOpen]);

  const toggleReviewMode = useCallback(() => {
    if (panelOpen && effectivePanelTab === "diff") {
      artifacts.closeArtifacts();
    } else if (ws.activeWorkspace) {
      artifacts.openTab("diff");
    }
  }, [panelOpen, effectivePanelTab, artifacts, ws.activeWorkspace]);

  const handleStartRenameActive = useCallback(() => {
    if (!ws.activeSession || ws.activeSession.archived) {
      return;
    }
    setSidebarOpen(true);
    const sessionId = ws.activeSession.id;
    setRenameRequest((prev) => ({ sessionId, seq: (prev?.seq ?? 0) + 1 }));
  }, [ws.activeSession]);

  const clearRenameRequest = useCallback(() => {
    setRenameRequest(null);
  }, []);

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
      focusComposer(diffExpanded ? () => artifacts.setArtifactsOpen(false) : undefined);
    } else if (panelOpen) {
      document
        .querySelector<HTMLElement>(
          ".artifacts-view .artifacts-body, .review-view .review-feed, .project-actions-view",
        )
        ?.focus({ preventScroll: true });
    }
  }, [focusComposer, diffExpanded, artifacts.setArtifactsOpen, panelOpen]);

  const handleOpenModelPicker = useCallback(() => {
    document
      .querySelector<HTMLButtonElement>('.main-pane .chat-view .config-trigger[data-dropdown="model"]')
      ?.click();
  }, []);

  const handleNewSession = useCallback(() => void ws.handleNewSession(), [ws.handleNewSession]);

  const commands = useAppShortcuts({
    modalMode,
    setModalMode,
    activeSessionId: ws.activeSessionId,
    activeSessionArchived: Boolean(ws.activeSession?.archived),
    activeSessionResolved: Boolean(ws.activeSession?.resolved),
    sidebarMode,
    artifactsOpen: panelOpen,
    activePanelTab: effectivePanelTab,
    hasProjectActions: visibleProjectActions.length > 0,
    isMobile,
    canPickWorkspaceFolder: Boolean(platform.pickWorkspaceFolder),
    onNewSession: handleNewSession,
    onNewGeneralSession: ws.handleNewGeneralSession,
    onAddWorkspace: ws.handleAddWorkspace,
    onOpenImport: ws.handleOpenImport,
    onOpenSchedules: openSchedulesModal,
    onToggleReview: toggleReviewMode,
    onOpenArtifacts: useCallback(() => artifacts.openTab("artifacts"), [artifacts.openTab]),
    onOpenActions: useCallback(() => artifacts.openTab("actions"), [artifacts.openTab]),
    onCloseArtifacts: artifacts.closeArtifacts,
    onSwapPanelFocus: handleSwapPanelFocus,
    onOpenPanelDropdown: handleOpenPanelDropdown,
    onOpenModelPicker: handleOpenModelPicker,
    onToggleSidebar: toggleSidebar,
    onToggleSidebarMode: toggleSidebarMode,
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
      () => focusComposer(diffExpanded ? () => artifacts.setArtifactsOpen(false) : undefined),
      [focusComposer, diffExpanded, artifacts.setArtifactsOpen],
    ),
    onRenameActive: handleStartRenameActive,
    onToggleArchiveActive: ws.handleToggleArchiveActive,
    onToggleResolveActive: ws.handleToggleResolveActive,
    onCancelActiveSession: ws.handleCancelActive,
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
  const handleLoadOlderActive = useCallback(
    () => (ws.activeSessionId ? stream.handleLoadOlder(ws.activeSessionId) : Promise.resolve()),
    [stream.handleLoadOlder, ws.activeSessionId],
  );
  const closeArtifactsCompact = useCallback(
    () => artifacts.setArtifactsOpen(false),
    [artifacts.setArtifactsOpen],
  );
  const handleOpenScheduledSession = useCallback(
    (sessionId: string) => {
      const target = ws.sessions.find((s) => s.id === sessionId);
      if (target) {
        ws.handleSelectSession(target);
      }
    },
    [ws.sessions, ws.handleSelectSession],
  );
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
  const draftForkPicker = useMemo(
    () =>
      ws.draftForkSessions.length > 0
        ? {
            sessions: ws.draftForkSessions,
            selectedSessionId: ws.draftForkSessionId,
            onSelectSession: ws.setDraftForkSessionId,
            copyArtifacts: ws.draftForkCopyArtifacts,
            onToggleCopyArtifacts: ws.setDraftForkCopyArtifacts,
          }
        : undefined,
    [
      ws.draftForkSessions,
      ws.draftForkSessionId,
      ws.setDraftForkSessionId,
      ws.draftForkCopyArtifacts,
      ws.setDraftForkCopyArtifacts,
    ],
  );

  const workspaceIcons = useMemo(() => {
    const client = daemon.client;
    if (!client) {
      return {};
    }
    const icons: Record<string, { url: string; mask: boolean }> = {};
    for (const w of ws.workspaces) {
      if (w.iconUpdatedAt) {
        icons[w.id] = {
          url: client.getWorkspaceIconUrl(w.id, w.iconUpdatedAt),
          mask: Boolean(w.iconMask),
        };
      }
    }
    return icons;
  }, [daemon.client, ws.workspaces]);

  const sessionMeta = useMemo(
    () => ({
      chatBindingsBySession: ws.chatBindingsBySession,
      vcsStatusBySession: ws.vcsStatusBySession,
      workspaceIcons,
    }),
    [ws.chatBindingsBySession, ws.vcsStatusBySession, workspaceIcons],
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

  const activeVcsStatus = resolveSessionVcsStatus({
    session: ws.activeSession,
    workspace: ws.activeWorkspace,
    vcsStatusBySession: ws.vcsStatusBySession,
    vcsStatusByWs: ws.vcsStatusByWs,
  });
  const sidebarNode = (
    <Sidebar
      sidebarMode={sidebarMode}
      workspaces={ws.workspaces}
      vcsStatusByWs={ws.vcsStatusByWs}
      sessionMeta={sessionMeta}
      sessions={ws.sessions}
      activeSessionId={ws.activeSessionId}
      activeWorkspaceId={activeWorkspaceId}
      onSelectSession={ws.handleSelectSession}
      onNewSession={ws.handleNewSession}
      onReorderWorkspaces={ws.handleReorderWorkspaces}
      onTogglePinSession={ws.handleTogglePinSession}
      onReorderPinnedSessions={ws.handleReorderPinnedSessions}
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

  const scrollKeysEnabled = !modalMode && shouldAutoFocusComposer && !reviewVisible;

  const activeBackdropUrl =
    daemon.client && ws.activeWorkspace?.backdropUpdatedAt && backdropOpacity > 0
      ? daemon.client.getWorkspaceBackdropUrl(
          ws.activeWorkspace.id,
          ws.activeWorkspace.backdropUpdatedAt,
        )
      : null;

  return (
    <div
      className={`app-shell${isMobile ? " platform-mobile" : ""}${isCompact ? " layout-compact" : ""}`}
    >
      <Topbar
        isCompact={isCompact}
        isMobile={isMobile}
        hasClient={Boolean(daemon.client)}
        activeProject={
          daemon.client && (ws.activeSession || ws.draftWorkspaceId)
            ? ws.activeWorkspace?.name
            : undefined
        }
        activeTitle={daemon.client ? (ws.activeSession?.title ?? ws.draftSession.title) : undefined}
        windowControls={platform.windowControls}
        onNewSession={handleNewSession}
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
        {isCompact && (sidebarOpen || panelOpen || drawers.anyDrawerDragging) && (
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

        <main className="main-pane" style={diffExpanded ? { display: "none" } : undefined}>
          {activeBackdropUrl && (
            <div className="workspace-backdrop" aria-hidden="true">
              <div className="workspace-backdrop-halves">
                <div
                  className="workspace-backdrop-half left"
                  style={{ backgroundImage: `url("${activeBackdropUrl}")` }}
                />
                <div
                  className="workspace-backdrop-half right"
                  style={{ backgroundImage: `url("${activeBackdropUrl}")` }}
                />
              </div>
              <div className="workspace-backdrop-scrim" />
            </div>
          )}
          {ws.activeSession && daemon.client ? (
            <ChatView
              hidden={diffExpanded}
              session={ws.activeSession}
              events={stream.eventsBySession[ws.activeSession.id] ?? EMPTY_EVENTS}
              hasMore={Boolean(stream.hasMoreBySession[ws.activeSession.id])}
              loadingOlder={Boolean(stream.loadingOlderBySession[ws.activeSession.id])}
              composerRef={composerRef}
              scrollKeysEnabled={scrollKeysEnabled}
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
              hidden={diffExpanded}
              session={ws.draftSession}
              events={EMPTY_EVENTS}
              composerRef={composerRef}
              scrollKeysEnabled={scrollKeysEnabled}
              reviewComments={reviewComments.draftComments}
              onRemoveReviewComment={reviewComments.removeDraftComment}
              onClearReviewComments={reviewComments.clearDraftComments}
              projectPicker={draftProjectPicker}
              worktreePicker={draftWorktreePicker}
              forkPicker={draftForkPicker}
              onSendPrompt={ws.handleSendDraftPrompt}
              onCancel={NOOP_ASYNC}
              onSetConfig={ws.setDraftConfigValue}
              onResolvePermission={NOOP_ASYNC}
              onToggleArchive={NOOP_ASYNC}
              onFetchQuota={handleFetchQuota}
              contextSoftLimit={contextSoftLimit}
            />
          ) : null}
        </main>

        {daemon.client && effectivePanelTab && isCompact ? (
          <div
            className={`artifacts-drawer${panelOpen ? " open" : ""}${drawers.artifactsDragPx !== null ? " dragging" : ""}`}
            style={
              drawers.artifactsDragPx !== null
                ? {
                    transform: `translateX(${drawers.artifactsDrawerWidth - drawers.artifactsDragPx}px)`,
                  }
                : undefined
            }
          >
            <SidePanel
              client={daemon.client}
              activeTab={effectivePanelTab}
              onSelectTab={artifacts.setActiveTab}
              open={panelOpen}
              compact
              sessionId={ws.activeSession?.id ?? null}
              selectedArtifactName={artifacts.selectedArtifactName}
              workspace={ws.activeWorkspace ?? null}
              activeVcsStatus={activeVcsStatus}
              reviewComments={reviewComments.activeComments}
              onReviewCommentsChange={reviewComments.handleActiveCommentsChange}
              projectActions={visibleProjectActions}
              projectActionRuns={projectActionRuns}
              onRunProjectAction={handleRunProjectAction}
              onSelectSessionId={handleOpenScheduledSession}
              onReviewTreeOpenChange={setReviewTreeOpen}
              onClose={closeArtifactsCompact}
            />
          </div>
        ) : (
          daemon.client &&
          effectivePanelTab &&
          panelOpen && (
            <aside
              className={`artifacts-panel${diffExpanded ? " expanded" : ""}`}
              style={diffExpanded ? undefined : { width: artifacts.clampedWidth }}
            >
              {!diffExpanded && (
                <div
                  className={`artifacts-resize-handle${artifacts.resizingArtifacts ? " active" : ""}`}
                  onMouseDown={artifacts.handleResizeStart}
                  onDoubleClick={artifacts.resetWidth}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="Resize side panel"
                  title="Drag to resize (double-click to reset)"
                />
              )}
              <SidePanel
                client={daemon.client}
                activeTab={effectivePanelTab}
                onSelectTab={artifacts.setActiveTab}
                open={panelOpen}
                compact={false}
                sessionId={ws.activeSession?.id ?? null}
                selectedArtifactName={artifacts.selectedArtifactName}
                workspace={ws.activeWorkspace ?? null}
                activeVcsStatus={activeVcsStatus}
                reviewComments={reviewComments.activeComments}
                onReviewCommentsChange={reviewComments.handleActiveCommentsChange}
                projectActions={projectActions}
                projectActionRuns={projectActionRuns}
                onRunProjectAction={handleRunProjectAction}
                onSelectSessionId={handleOpenScheduledSession}
                onClose={artifacts.closeArtifacts}
              />
            </aside>
          )
        )}
      </div>

      {modalMode &&
        modalMode !== "mobile-info" &&
        modalMode !== "settings" && (
        <QuickSwitcher
          mode={modalMode}
          workspaces={ws.workspaces}
          vcsStatusByWs={ws.vcsStatusByWs}
          sessions={ws.sessions}
          activeSessionId={ws.activeSessionId}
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
          workspaces={ws.workspaces}
          sessions={ws.sessions}
          activeWorkspaceId={ws.activeWorkspace?.id ?? null}
          initialTab={settingsTab}
          theme={theme}
          onChangeTheme={setTheme}
          accent={accent}
          onChangeAccent={setAccent}
          minimalFont={minimalFont}
          onChangeMinimalFont={setMinimalFont}
          backdropOpacity={backdropOpacity}
          onChangeBackdropOpacity={setBackdropOpacity}
          inboxMode={sidebarMode === "inbox"}
          onChangeInboxMode={handleChangeInboxMode}
          onOpenSession={handleOpenScheduledSession}
          onEditConnection={canEditConnection ? openConnectionEditor : undefined}
          onConfigSaved={applyDaemonConfig}
          onClose={() => {
            setSettingsTab("general");
            setModalMode(null);
          }}
        />
      )}
    </div>
  );
}
