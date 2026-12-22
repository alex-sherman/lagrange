import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ChatPlatform,
  SessionSummary,
  Workspace,
  WorkspaceVcsStatus,
} from "@lagrange/shared";
import { useClickOutside } from "../utils";
import { isSessionInWorktree, SessionRow, type SessionRowMeta } from "./SessionRow";
import { VcsIndicators } from "./VcsIndicators";

interface SidebarProps {
  workspaces: Workspace[];
  vcsStatusByWs?: Record<string, WorkspaceVcsStatus>;
  sessionMeta?: SessionRowMeta;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  activeWorkspaceId: string | null;
  onSelectSession: (session: SessionSummary) => void;
  onNewSession: (workspaceId: string) => void;
  onReorderWorkspaces: (orderedIds: string[]) => void;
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
  workspaces,
  vcsStatusByWs = {},
  sessionMeta,
  sessions,
  activeSessionId,
  activeWorkspaceId,
  onSelectSession,
  onNewSession,
  onReorderWorkspaces,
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
  const [showArchivedProjects, setShowArchivedProjects] = useState(false);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [renamingWorkspaceId, setRenamingWorkspaceId] = useState<string | null>(null);
  const [renameWorkspaceText, setRenameWorkspaceText] = useState("");
  const menuRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameWorkspaceInputRef = useRef<HTMLInputElement | null>(null);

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

  const openSessionMenu = (e: React.MouseEvent, session: SessionSummary, workspace: Workspace) => {
    e.preventDefault();
    e.stopPropagation();
    const sessionBindings = sessionMeta?.chatBindingsBySession?.[session.id] ?? [];
    const platformCount = new Set(sessionBindings.map((b) => b.platform)).size;
    const menuWidth = 212;
    const menuHeight = 168 + platformCount * 72;
    const x = Math.min(e.clientX, Math.max(8, window.innerWidth - menuWidth - 8));
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - menuHeight - 8));
    setMenu({ kind: "session", session, workspace, x, y, confirmDelete: false });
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

  return (
    <aside className="sidebar">
      <div className="sidebar-list" onScroll={() => setMenu(null)}>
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
                  openWorkspaceMenu(ws, e.clientX, e.clientY);
                }}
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
                      onClick={() => onSelectSession(s)}
                      onContextMenu={(e) => openSessionMenu(e, s, ws)}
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
                      openWorkspaceMenu(ws, e.clientX, e.clientY);
                    }}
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
