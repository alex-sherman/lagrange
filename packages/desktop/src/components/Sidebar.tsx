import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionSummary, Workspace } from "@lagrange/shared";

interface SidebarProps {
  workspaces: Workspace[];
  sessions: SessionSummary[];
  activeSessionId: string | null;
  activeWorkspaceId: string | null;
  onSelectSession: (session: SessionSummary) => void;
  onNewSession: (workspaceId: string) => void;
  onReorderWorkspaces: (orderedIds: string[]) => void;
  onRenameSession: (session: SessionSummary, title: string) => Promise<void>;
  onArchiveSession: (session: SessionSummary) => Promise<void>;
  onOpenSessionFolder: (session: SessionSummary, workspace: Workspace) => void;
  onDeleteSession: (session: SessionSummary) => Promise<void>;
}

interface ContextMenuState {
  session: SessionSummary;
  workspace: Workspace;
  x: number;
  y: number;
  confirmDelete: boolean;
}

function dotClass(s: SessionSummary): string | null {
  if (s.status === "needs_approval") return "status-dot needs_approval";
  if (s.status === "running") return "status-dot running";
  if (s.status === "error") return "status-dot error";
  if (s.unread) return "status-dot unread";
  return null;
}

export function Sidebar({
  workspaces,
  sessions,
  activeSessionId,
  activeWorkspaceId,
  onSelectSession,
  onNewSession,
  onReorderWorkspaces,
  onRenameSession,
  onArchiveSession,
  onOpenSessionFolder,
  onDeleteSession,
}: SidebarProps) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [dropAfter, setDropAfter] = useState(false);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const menuRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!menu) {
      return;
    }
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenu(null);
      }
    };
    const onClose = () => setMenu(null);
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onClose);
    };
  }, [menu]);

  useEffect(() => {
    if (renamingId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingId]);

  const commitRename = async (session: SessionSummary) => {
    const next = renameText.trim();
    setRenamingId(null);
    if (next && next !== session.title) {
      await onRenameSession(session, next);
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
    (ws) => sessionsByWs.has(ws.id) || ws.id === activeWorkspaceId,
  );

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

  const openContextMenu = (e: React.MouseEvent, session: SessionSummary, workspace: Workspace) => {
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 196;
    const menuHeight = 168;
    const x = Math.min(e.clientX, Math.max(8, window.innerWidth - menuWidth - 8));
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - menuHeight - 8));
    setMenu({ session, workspace, x, y, confirmDelete: false });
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
              <div className="workspace-card-head">
                <div style={{ minWidth: 0 }}>
                  <div className="workspace-name" title={ws.path}>
                    {ws.name}
                  </div>
                  <div className="workspace-path" title={ws.path}>
                    {ws.path}
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  title="New session (Ctrl+N)"
                  onClick={() => onNewSession(ws.id)}
                >
                  +
                </button>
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
                  const dot = dotClass(s);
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
                    <button
                      key={s.id}
                      type="button"
                      className={`session-item${s.id === activeSessionId ? " active" : ""}`}
                      onClick={() => onSelectSession(s)}
                      onContextMenu={(e) => openContextMenu(e, s, ws)}
                    >
                      <div className="session-item-main">
                        {dot && <span className={dot} />}
                        <span className="session-item-title" title={s.title}>
                          {s.title}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {menu && (
        <div
          ref={menuRef}
          className="context-menu"
          style={{ left: menu.x, top: menu.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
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
            Rename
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
            {menu.session.archived ? "Unarchive" : "Archive"}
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
            Open Project Folder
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
              const target = menu.session;
              setMenu(null);
              void onDeleteSession(target);
            }}
          >
            {menu.confirmDelete ? "Confirm Delete" : "Delete"}
          </button>
        </div>
      )}
    </aside>
  );
}
