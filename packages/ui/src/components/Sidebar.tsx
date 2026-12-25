import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ChatPlatform,
  SessionSummary,
  Workspace,
  WorkspaceVcsStatus,
} from "@lagrange/shared";
import { useClickOutside } from "../utils";
import { isSessionInWorktree, SessionRow, type SessionRowMeta } from "./SessionRow";
import { resolveSessionVcsStatus, VcsIndicators } from "./VcsIndicators";

export type SidebarMode = "projects" | "inbox";

interface SidebarProps {
  sidebarMode: SidebarMode;
  workspaces: Workspace[];
  vcsStatusByWs?: Record<string, WorkspaceVcsStatus>;
  sessionMeta?: SessionRowMeta;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  activeWorkspaceId: string | null;
  onSelectSession: (session: SessionSummary) => void;
  onNewSession: (workspaceId: string) => void;
  onReorderWorkspaces: (orderedIds: string[]) => void;
  onTogglePinSession: (session: SessionSummary) => Promise<void>;
  onReorderPinnedSessions: (orderedIds: string[]) => void;
  onToggleResolveSession: (session: SessionSummary) => Promise<void>;
  onRenameSession: (session: SessionSummary, title: string) => Promise<void>;
  renameRequest?: { sessionId: string; seq: number } | null;
  onConsumeRenameRequest?: () => void;
  onArchiveSession: (session: SessionSummary) => Promise<void>;
  onOpenSessionFolder: (session: SessionSummary, workspace: Workspace) => void;
  onDeleteSession: (session: SessionSummary) => Promise<void>;
  onToggleChatPause?: (session: SessionSummary, platform: ChatPlatform, paused: boolean) => Promise<void>;
  onUnbindChat?: (session: SessionSummary, platform: ChatPlatform) => Promise<void>;
  onOpenWorkspaceFolder?: (workspace: Workspace) => void;
  onRenameWorkspace: (workspace: Workspace, name: string) => Promise<void>;
  onArchiveWorkspace: (workspace: Workspace, archived?: boolean) => Promise<void>;
  onDeleteWorkspace: (workspace: Workspace) => Promise<void>;
}

type ContextMenuState =
  | {
      kind: "session";
      session: SessionSummary;
      workspace: Workspace;
      x: number;
      y: number;
      confirmDelete: boolean;
    }
  | {
      kind: "workspace";
      workspace: Workspace;
      x: number;
      y: number;
      confirmDelete: boolean;
    };

export const Sidebar = memo(function Sidebar({
  sidebarMode,
  workspaces,
  vcsStatusByWs = {},
  sessionMeta,
  sessions,
  activeSessionId,
  activeWorkspaceId,
  onSelectSession,
  onNewSession,
  onReorderWorkspaces,
  onTogglePinSession,
  onReorderPinnedSessions,
  onToggleResolveSession,
  onRenameSession,
  renameRequest,
  onConsumeRenameRequest,
  onArchiveSession,
  onOpenSessionFolder,
  onDeleteSession,
  onToggleChatPause,
  onUnbindChat,
  onOpenWorkspaceFolder,
  onRenameWorkspace,
  onArchiveWorkspace,
  onDeleteWorkspace,
}: SidebarProps) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [dropAfter, setDropAfter] = useState(false);
  const [draggingPinnedId, setDraggingPinnedId] = useState<string | null>(null);
  const [dragOverPinnedId, setDragOverPinnedId] = useState<string | null>(null);
  const [pinnedDropAfter, setPinnedDropAfter] = useState(false);
  const [showArchivedProjects, setShowArchivedProjects] = useState(false);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [renamingWorkspaceId, setRenamingWorkspaceId] = useState<string | null>(null);
  const [renameWorkspaceText, setRenameWorkspaceText] = useState("");
  const menuRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameWorkspaceInputRef = useRef<HTMLInputElement | null>(null);
  const longPressRef = useRef<{ timer: number | null; x: number; y: number; firedAt: number }>({
    timer: null,
    x: 0,
    y: 0,
    firedAt: 0,
  });

  const cancelLongPress = useCallback(() => {
    if (longPressRef.current.timer !== null) {
      window.clearTimeout(longPressRef.current.timer);
      longPressRef.current.timer = null;
    }
  }, []);

  useEffect(() => cancelLongPress, [cancelLongPress]);

  const makeLongPressHandlers = (onTrigger: (x: number, y: number) => void) => ({
    onTouchStart: (e: React.TouchEvent) => {
      if (e.touches.length !== 1) {
        cancelLongPress();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, button.icon-btn")) {
        return;
      }
      const touch = e.touches[0]!;
      cancelLongPress();
      longPressRef.current.x = touch.clientX;
      longPressRef.current.y = touch.clientY;
      longPressRef.current.timer = window.setTimeout(() => {
        longPressRef.current.timer = null;
        longPressRef.current.firedAt = Date.now();
        onTrigger(longPressRef.current.x, longPressRef.current.y);
      }, 480);
    },
    onTouchMove: (e: React.TouchEvent) => {
      if (longPressRef.current.timer === null) {
        return;
      }
      const touch = e.touches[0];
      if (
        !touch ||
        Math.hypot(touch.clientX - longPressRef.current.x, touch.clientY - longPressRef.current.y) >
          10
      ) {
        cancelLongPress();
      }
    },
    onTouchEnd: cancelLongPress,
    onTouchCancel: cancelLongPress,
  });

  const wasRecentLongPress = () => Date.now() - longPressRef.current.firedAt < 800;

  const closeMenu = useCallback(() => setMenu(null), []);
  useClickOutside(menuRef, Boolean(menu), closeMenu);

  useEffect(() => {
    if (!menu) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenu(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", closeMenu);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", closeMenu);
    };
  }, [menu, closeMenu]);

  useEffect(() => {
    if (!renameRequest) {
      return;
    }
    const target = sessions.find((s) => s.id === renameRequest.sessionId && !s.archived);
    onConsumeRenameRequest?.();
    if (!target) {
      return;
    }
    setMenu(null);
    setRenameText(target.title);
    setRenamingId(target.id);
  }, [renameRequest, sessions, onConsumeRenameRequest]);

  useEffect(() => {
    if (renamingId) {
      renameInputRef.current?.scrollIntoView({ block: "nearest" });
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingId]);

  useEffect(() => {
    if (renamingWorkspaceId) {
      renameWorkspaceInputRef.current?.focus();
      renameWorkspaceInputRef.current?.select();
    }
  }, [renamingWorkspaceId]);

  const commitRename = async (session: SessionSummary) => {
    const next = renameText.trim();
    setRenamingId(null);
    if (next && next !== session.title) {
      await onRenameSession(session, next);
    }
  };

  const commitWorkspaceRename = async (workspace: Workspace) => {
    const next = renameWorkspaceText.trim();
    setRenamingWorkspaceId(null);
    if (next && next !== workspace.name) {
      await onRenameWorkspace(workspace, next);
    }
  };

  const workspaceById = useMemo(
    () => new Map(workspaces.map((ws) => [ws.id, ws])),
    [workspaces],
  );

  const sessionsByWs = useMemo(() => {
    const map = new Map<string, SessionSummary[]>();
    for (const s of sessions) {
      if (s.archived) continue;
      const list = map.get(s.workspaceId);
      if (list) {
        list.push(s);
      } else {
        map.set(s.workspaceId, [s]);
      }
    }
    return map;
  }, [sessions]);

  const inboxGroups = useMemo(() => {
    const pinned: SessionSummary[] = [];
    const unread: SessionSummary[] = [];
    const active: SessionSummary[] = [];
    const resolved: SessionSummary[] = [];

    for (const s of sessions) {
      if (s.archived) {
        continue;
      }
      const ws = workspaceById.get(s.workspaceId);
      if (ws?.archived) {
        continue;
      }
      if (s.pinned) {
        pinned.push(s);
      } else if (s.unread || s.status === "needs_approval") {
        unread.push(s);
      } else if (s.resolved) {
        resolved.push(s);
      } else {
        active.push(s);
      }
    }

    pinned.sort(
      (a, b) =>
        (a.pinnedOrder ?? Number.MAX_SAFE_INTEGER) - (b.pinnedOrder ?? Number.MAX_SAFE_INTEGER) ||
        a.createdAt - b.createdAt,
    );
    unread.sort((a, b) => a.updatedAt - b.updatedAt);
    active.sort((a, b) => b.updatedAt - a.updatedAt);
    resolved.sort((a, b) => b.updatedAt - a.updatedAt);

    return { pinned, unread, active, resolved };
  }, [sessions, workspaceById]);

  const visibleWorkspaces = workspaces.filter(
    (ws) => !ws.archived && (sessionsByWs.has(ws.id) || ws.id === activeWorkspaceId),
  );
  const archivedWorkspaces = workspaces.filter((ws) => ws.archived);

  const commitDrop = (targetId: string, after: boolean) => {
    if (!draggingId || draggingId === targetId) return;
    const ids = workspaces.map((w) => w.id);
    const fromIdx = ids.indexOf(draggingId);
    if (fromIdx === -1) return;
    ids.splice(fromIdx, 1);
    let toIdx = ids.indexOf(targetId);
    if (toIdx === -1) return;
    if (after) toIdx += 1;
    ids.splice(toIdx, 0, draggingId);
    onReorderWorkspaces(ids);
  };

  const commitPinnedDrop = (targetId: string, after: boolean) => {
    if (!draggingPinnedId || draggingPinnedId === targetId) {
      return;
    }
    const ids = inboxGroups.pinned.map((s) => s.id);
    const fromIdx = ids.indexOf(draggingPinnedId);
    if (fromIdx === -1) {
      return;
    }
    ids.splice(fromIdx, 1);
    let toIdx = ids.indexOf(targetId);
    if (toIdx === -1) {
      return;
    }
    if (after) {
      toIdx += 1;
    }
    ids.splice(toIdx, 0, draggingPinnedId);
    onReorderPinnedSessions(ids);
  };

  const openSessionMenuAt = (session: SessionSummary, workspace: Workspace, anchorX: number, anchorY: number) => {
    const sessionBindings = sessionMeta?.chatBindingsBySession?.[session.id] ?? [];
    const platformCount = new Set(sessionBindings.map((b) => b.platform)).size;
    const menuWidth = 212;
    const menuHeight = 224 + platformCount * 72;
    const x = Math.min(anchorX, Math.max(8, window.innerWidth - menuWidth - 8));
    const y = Math.min(anchorY, Math.max(8, window.innerHeight - menuHeight - 8));
    setMenu({ kind: "session", session, workspace, x, y, confirmDelete: false });
  };

  const openSessionMenu = (e: React.MouseEvent, session: SessionSummary, workspace: Workspace) => {
    e.preventDefault();
    e.stopPropagation();
    cancelLongPress();
    if (wasRecentLongPress()) {
      return;
    }
    openSessionMenuAt(session, workspace, e.clientX, e.clientY);
  };

  const openWorkspaceMenu = (workspace: Workspace, anchorX: number, anchorY: number) => {
    const menuWidth = 196;
    const menuHeight = 176;
    const x = Math.max(8, Math.min(anchorX, window.innerWidth - menuWidth - 8));
    const y = Math.max(8, Math.min(anchorY, window.innerHeight - menuHeight - 8));
    setMenu((prev) =>
      prev?.kind === "workspace" && prev.workspace.id === workspace.id
        ? null
        : { kind: "workspace", workspace, x, y, confirmDelete: false },
    );
  };

  const renderInboxSession = (s: SessionSummary, draggablePinned = false) => {
    const ws = workspaceById.get(s.workspaceId);
    if (renamingId === s.id) {
      return (
        <div key={s.id} className="session-rename-wrap">
          <input
            ref={renameInputRef}
            className="session-rename-input"
            value={renameText}
            onChange={(e) => setRenameText(e.target.value)}
            onBlur={() => void commitRename(s)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void commitRename(s);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setRenamingId(null);
              }
            }}
          />
        </div>
      );
    }

    const row = (
      <SessionRow
        key={draggablePinned ? undefined : s.id}
        session={s}
        workspace={ws}
        active={s.id === activeSessionId}
        meta={sessionMeta}
        vcsStatus={resolveSessionVcsStatus(
          s.id,
          s.workspaceId,
          sessionMeta?.vcsStatusBySession,
          vcsStatusByWs,
        )}
        onClick={() => {
          if (wasRecentLongPress()) {
            return;
          }
          onSelectSession(s);
        }}
        onContextMenu={(e) => {
          if (ws) {
            openSessionMenu(e, s, ws);
          }
        }}
        {...(ws ? makeLongPressHandlers((x, y) => openSessionMenuAt(s, ws, x, y)) : {})}
      />
    );

    if (!draggablePinned) {
      return row;
    }

    const isDragging = draggingPinnedId === s.id;
    const isDropTarget = dragOverPinnedId === s.id && draggingPinnedId !== s.id;
    const dropClass = isDropTarget ? (pinnedDropAfter ? " drop-after" : " drop-before") : "";

    return (
      <div
        key={s.id}
        className={`pinned-row-wrap${isDragging ? " dragging" : ""}${dropClass}`}
        draggable
        onDragStart={(e) => {
          setDraggingPinnedId(s.id);
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", s.id);
        }}
        onDragOver={(e) => {
          if (!draggingPinnedId || draggingPinnedId === s.id) {
            return;
          }
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          const rect = e.currentTarget.getBoundingClientRect();
          const after = e.clientY > rect.top + rect.height / 2;
          setDragOverPinnedId(s.id);
          setPinnedDropAfter(after);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            if (dragOverPinnedId === s.id) {
              setDragOverPinnedId(null);
            }
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          commitPinnedDrop(s.id, pinnedDropAfter);
          setDraggingPinnedId(null);
          setDragOverPinnedId(null);
        }}
        onDragEnd={() => {
          setDraggingPinnedId(null);
          setDragOverPinnedId(null);
        }}
      >
        {row}
      </div>
    );
  };

  const inboxSections: Array<{
    key: "pinned" | "unread" | "active" | "resolved";
    label: string;
    items: SessionSummary[];
  }> = [
    { key: "pinned", label: "Pinned", items: inboxGroups.pinned },
    { key: "unread", label: "Unread", items: inboxGroups.unread },
    { key: "active", label: "Active", items: inboxGroups.active },
    { key: "resolved", label: "Resolved", items: inboxGroups.resolved },
  ];
  const hasInboxSessions = inboxSections.some((sec) => sec.items.length > 0);

  return (
    <aside className="sidebar">
      <div className="sidebar-list" onScroll={() => setMenu(null)}>
        {sidebarMode === "inbox" ? (
          <>
            {!hasInboxSessions && (
              <div style={{ padding: "14px 8px", color: "var(--text-muted)", fontSize: 12 }}>
                No active sessions yet. Press <span className="kbd">Ctrl+N</span> to start one.
              </div>
            )}
            {inboxSections.map((section) => {
              if (section.items.length === 0) {
                return null;
              }
              return (
                <div key={section.key} className={`workspace-card inbox-group ${section.key}`}>
                  <div className="inbox-group-head">
                    <span className="inbox-group-title">{section.label}</span>
                  </div>
                  <div className="session-list">
                    {section.items.map((s) => renderInboxSession(s, section.key === "pinned"))}
                  </div>
                </div>
              );
            })}
          </>
        ) : (
          <>
            {visibleWorkspaces.length === 0 && (
              <div style={{ padding: "14px 8px", color: "var(--text-muted)", fontSize: 12 }}>
                Press <span className="kbd">Ctrl+Shift+N</span> to add a workspace folder.
              </div>
            )}
            {visibleWorkspaces.map((ws) => {
          const wsSessions = sessionsByWs.get(ws.id) ?? [];
          const isDragging = draggingId === ws.id;
          const isDropTarget = dragOverId === ws.id && draggingId !== ws.id;
          const dropClass = isDropTarget ? (dropAfter ? " drop-after" : " drop-before") : "";

          return (
            <div
              key={ws.id}
              className={`workspace-card${isDragging ? " dragging" : ""}${dropClass}`}
              draggable
              onDragStart={(e) => {
                setDraggingId(ws.id);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", ws.id);
              }}
              onDragOver={(e) => {
                if (!draggingId || draggingId === ws.id) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                const rect = e.currentTarget.getBoundingClientRect();
                const after = e.clientY > rect.top + rect.height / 2;
                setDragOverId(ws.id);
                setDropAfter(after);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  if (dragOverId === ws.id) setDragOverId(null);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                commitDrop(ws.id, dropAfter);
                setDraggingId(null);
                setDragOverId(null);
              }}
              onDragEnd={() => {
                setDraggingId(null);
                setDragOverId(null);
              }}
            >
              <div
                className="workspace-card-head"
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelLongPress();
                  if (wasRecentLongPress()) {
                    return;
                  }
                  openWorkspaceMenu(ws, e.clientX, e.clientY);
                }}
                {...makeLongPressHandlers((x, y) => openWorkspaceMenu(ws, x, y))}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  {renamingWorkspaceId === ws.id ? (
                    <input
                      ref={renameWorkspaceInputRef}
                      className="session-rename-input"
                      value={renameWorkspaceText}
                      onChange={(e) => setRenameWorkspaceText(e.target.value)}
                      onBlur={() => void commitWorkspaceRename(ws)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void commitWorkspaceRename(ws);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setRenamingWorkspaceId(null);
                        }
                      }}
                    />
                  ) : (
                    <div className="workspace-name" title={ws.path}>
                      {ws.name}
                    </div>
                  )}
                  <div className="workspace-path" title={ws.path}>
                    {ws.path}
                  </div>
                </div>
                <div className="workspace-head-actions">
                  <VcsIndicators status={vcsStatusByWs[ws.id]} />
                  <button
                    type="button"
                    className="icon-btn"
                    title="New session (Ctrl+N)"
                    onClick={() => onNewSession(ws.id)}
                  >
                    +
                  </button>
                </div>
              </div>
              <div className="session-list">
                {wsSessions.length === 0 && (
                  <button
                    type="button"
                    className="session-item"
                    onClick={() => onNewSession(ws.id)}
                    style={{ color: "var(--text-muted)", fontSize: 12 }}
                  >
                    + Start first session
                  </button>
                )}
                {wsSessions.map((s) => {
                  if (renamingId === s.id) {
                    return (
                      <div key={s.id} className="session-rename-wrap">
                        <input
                          ref={renameInputRef}
                          className="session-rename-input"
                          value={renameText}
                          onChange={(e) => setRenameText(e.target.value)}
                          onBlur={() => void commitRename(s)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void commitRename(s);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setRenamingId(null);
                            }
                          }}
                        />
                      </div>
                    );
                  }
                  return (
                    <SessionRow
                      key={s.id}
                      session={s}
                      workspace={ws}
                      active={s.id === activeSessionId}
                      meta={sessionMeta}
                      onClick={() => {
                        if (wasRecentLongPress()) {
                          return;
                        }
                        onSelectSession(s);
                      }}
                      onContextMenu={(e) => openSessionMenu(e, s, ws)}
                      {...makeLongPressHandlers((x, y) => openSessionMenuAt(s, ws, x, y))}
                    />
                  );
                })}
              </div>
            </div>
          );
        })}

        {archivedWorkspaces.length > 0 && (
          <div className="archived-projects-section">
            <button
              type="button"
              className="archived-projects-toggle"
              aria-expanded={showArchivedProjects}
              onClick={() => setShowArchivedProjects((v) => !v)}
            >
              <span>Archived Projects ({archivedWorkspaces.length})</span>
            </button>
            {showArchivedProjects && (
              <div className="archived-projects-list">
                {archivedWorkspaces.map((ws) => (
                  <div
                    key={ws.id}
                    className="archived-project-row"
                    title={ws.path}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      cancelLongPress();
                      if (wasRecentLongPress()) {
                        return;
                      }
                      openWorkspaceMenu(ws, e.clientX, e.clientY);
                    }}
                    {...makeLongPressHandlers((x, y) => openWorkspaceMenu(ws, x, y))}
                  >
                    <span className="archived-project-name">{ws.name}</span>
                    <button
                      type="button"
                      className="icon-btn"
                      title="Unarchive project"
                      onClick={() => void onArchiveWorkspace(ws, false)}
                    >
                      Restore
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
          </>
        )}
      </div>

      {menu && (
        <div
          ref={menuRef}
          className="context-menu"
          style={{ left: menu.x, top: menu.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {menu.kind === "session" ? (
            <>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = menu.session;
                  setMenu(null);
                  void onTogglePinSession(target);
                }}
              >
                <span>{menu.session.pinned ? "Unpin" : "Pin"}</span>
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = menu.session;
                  setMenu(null);
                  void onToggleResolveSession(target);
                }}
              >
                <span>{menu.session.resolved ? "Unresolve" : "Resolve"}</span>
                {menu.session.id === activeSessionId && <span className="kbd">Ctrl+Alt+R</span>}
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = menu.session;
                  setMenu(null);
                  setRenameText(target.title);
                  setRenamingId(target.id);
                }}
              >
                <span>Rename</span>
                {menu.session.id === activeSessionId && <span className="kbd">Ctrl+R</span>}
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = menu.session;
                  setMenu(null);
                  void onArchiveSession(target);
                }}
              >
                <span>{menu.session.archived ? "Unarchive" : "Archive"}</span>
                {menu.session.id === activeSessionId && <span className="kbd">Ctrl+Alt+A</span>}
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const { session: target, workspace: ws } = menu;
                  setMenu(null);
                  onOpenSessionFolder(target, ws);
                }}
              >
                {isSessionInWorktree(menu.session, menu.workspace)
                  ? "Open Worktree in File Explorer"
                  : "Open Project Folder"}
              </button>
              {(() => {
                const sessionBindings = sessionMeta?.chatBindingsBySession?.[menu.session.id];
                if (!sessionBindings || sessionBindings.length === 0) {
                  return null;
                }
                const platforms: ChatPlatform[] = [];
                for (const p of ["discord", "slack"] as const) {
                  if (sessionBindings.some((b) => b.platform === p)) {
                    platforms.push(p);
                  }
                }
                return platforms.map((platform) => {
                  const items = sessionBindings.filter((b) => b.platform === platform);
                  const allPaused = items.every((b) => b.paused);
                  const label = platform === "discord" ? "Discord" : "Slack";
                  return (
                    <div key={platform}>
                      <div className="context-menu-sep" />
                      {onToggleChatPause && (
                        <button
                          type="button"
                          className="context-menu-item"
                          onClick={() => {
                            const target = menu.session;
                            setMenu(null);
                            void onToggleChatPause(target, platform, !allPaused);
                          }}
                        >
                          {allPaused ? `Resume ${label} Sync` : `Pause ${label} Sync`}
                        </button>
                      )}
                      {onUnbindChat && (
                        <button
                          type="button"
                          className="context-menu-item"
                          onClick={() => {
                            const target = menu.session;
                            setMenu(null);
                            void onUnbindChat(target, platform);
                          }}
                        >
                          Unbind {label}
                        </button>
                      )}
                    </div>
                  );
                });
              })()}
              <div className="context-menu-sep" />
              <button
                type="button"
                className={`context-menu-item danger${menu.confirmDelete ? " confirm" : ""}`}
                onClick={() => {
                  if (!menu.confirmDelete) {
                    setMenu((prev) => (prev ? { ...prev, confirmDelete: true } : null));
                    return;
                  }
                  const target = menu.session;
                  setMenu(null);
                  void onDeleteSession(target);
                }}
              >
                {menu.confirmDelete ? "Confirm Delete" : "Delete"}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const ws = menu.workspace;
                  setMenu(null);
                  setRenameWorkspaceText(ws.name);
                  setRenamingWorkspaceId(ws.id);
                }}
              >
                Rename Project
              </button>
              {onOpenWorkspaceFolder && (
                <button
                  type="button"
                  className="context-menu-item"
                  onClick={() => {
                    const ws = menu.workspace;
                    setMenu(null);
                    onOpenWorkspaceFolder(ws);
                  }}
                >
                  Open in File Explorer
                </button>
              )}
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const ws = menu.workspace;
                  setMenu(null);
                  void onArchiveWorkspace(ws, !ws.archived);
                }}
              >
                {menu.workspace.archived ? "Unarchive Project" : "Archive Project"}
              </button>
              <div className="context-menu-sep" />
              <button
                type="button"
                className={`context-menu-item danger${menu.confirmDelete ? " confirm" : ""}`}
                onClick={() => {
                  if (!menu.confirmDelete) {
                    setMenu((prev) => (prev ? { ...prev, confirmDelete: true } : null));
                    return;
                  }
                  const ws = menu.workspace;
                  setMenu(null);
                  void onDeleteWorkspace(ws);
                }}
              >
                {menu.confirmDelete ? "Confirm Delete" : "Delete Project"}
              </button>
            </>
          )}
        </div>
      )}
    </aside>
  );
});
