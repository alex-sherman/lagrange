import { useMemo, useState } from "react";
import type { SessionSummary, Workspace } from "@lagrange/shared";

interface SidebarProps {
  workspaces: Workspace[];
  sessions: SessionSummary[];
  activeSessionId: string | null;
  activeWorkspaceId: string | null;
  onSelectSession: (session: SessionSummary) => void;
  onNewSession: (workspaceId: string) => void;
  onReorderWorkspaces: (orderedIds: string[]) => void;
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
}: SidebarProps) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [dropAfter, setDropAfter] = useState(false);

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

  return (
    <aside className="sidebar">
      <div className="sidebar-list">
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
                  return (
                    <button
                      key={s.id}
                      type="button"
                      className={`session-item${s.id === activeSessionId ? " active" : ""}`}
                      onClick={() => onSelectSession(s)}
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
    </aside>
  );
}
