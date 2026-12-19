import { useEffect, useMemo, useRef, useState } from "react";
import type { AcpListedSession, SessionSummary, Workspace } from "@lagrange/shared";
import { SessionRow, type SessionRowMeta } from "./SessionRow";

export interface PaletteCommand {
  id: string;
  label: string;
  shortcut?: string;
  run: () => void;
}

interface QuickSwitcherProps {
  mode: "sessions" | "commands" | "import";
  workspaces: Workspace[];
  sessions: SessionSummary[];
  activeSessionId?: string | null;
  sessionMeta?: SessionRowMeta;
  externalSessions?: AcpListedSession[];
  loadingExternal?: boolean;
  commands: PaletteCommand[];
  onSelectSession: (session: SessionSummary) => void;
  onImportSession?: (session: AcpListedSession) => void;
  onClose: () => void;
}

interface RowItem {
  id: string;
  title: string;
  subtitle?: string;
  badge?: string;
  session?: SessionSummary;
  run: () => void;
}

function scoreMatch(query: string, text: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (t.includes(q)) return true;
  // Simple subsequence fuzzy match
  let qi = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) qi++;
  }
  return qi === q.length;
}

export function QuickSwitcher({
  mode,
  workspaces,
  sessions,
  activeSessionId = null,
  sessionMeta,
  externalSessions = [],
  loadingExternal = false,
  commands,
  onSelectSession,
  onImportSession,
  onClose,
}: QuickSwitcherProps) {
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const navSourceRef = useRef<"keyboard" | "mouse">("keyboard");
  const lastMouseRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const wsMap = useMemo(() => new Map(workspaces.map((w) => [w.id, w])), [workspaces]);

  const rows = useMemo<RowItem[]>(() => {
    if (mode === "import") {
      return externalSessions
        .filter((s) => scoreMatch(query, `${s.title} ${s.sessionId}`))
        .map((s) => ({
          id: s.sessionId,
          title: s.title || "Untitled",
          subtitle: s.updatedAt ? new Date(s.updatedAt).toLocaleDateString() : "",
          badge: "import",
          run: () => {
            onImportSession?.(s);
            onClose();
          },
        }));
    }

    if (mode === "commands") {
      return commands
        .filter((c) => scoreMatch(query, `${c.label} ${c.shortcut ?? ""}`))
        .map((c) => ({
          id: c.id,
          title: c.label,
          badge: c.shortcut,
          run: () => {
            c.run();
            onClose();
          },
        }));
    }

    // Float unread sessions to the top, followed by needs_approval and running, with archived at the bottom
    const priority = (s: SessionSummary) => {
      if (s.archived) {
        return 4;
      }
      if (s.unread) {
        return 0;
      }
      if (s.status === "needs_approval") {
        return 1;
      }
      if (s.status === "running") {
        return 2;
      }
      return 3;
    };

    const sorted = sessions
      .filter((s) => s.id !== activeSessionId)
      .sort((a, b) => {
        const p = priority(a) - priority(b);
        return p !== 0 ? p : b.updatedAt - a.updatedAt;
      });

    return sorted
      .filter((s) => {
        const ws = wsMap.get(s.workspaceId);
        return scoreMatch(
          query,
          `${s.title} ${ws?.name ?? ""} ${ws?.path ?? ""} ${s.archived ? "archived" : ""}`,
        );
      })
      .map((s) => {
        const ws = wsMap.get(s.workspaceId);
        return {
          id: s.id,
          title: s.title,
          subtitle: ws?.name ?? "",
          badge: s.archived ? "archived" : undefined,
          session: s,
          run: () => {
            onSelectSession(s);
            onClose();
          },
        };
      });
  }, [
    mode,
    commands,
    sessions,
    activeSessionId,
    externalSessions,
    wsMap,
    query,
    onSelectSession,
    onImportSession,
    onClose,
  ]);

  useEffect(() => {
    navSourceRef.current = "keyboard";
    setSelectedIdx(0);
    if (listRef.current) {
      listRef.current.scrollTop = 0;
    }
  }, [query, mode]);

  useEffect(() => {
    if (rows.length > 0 && selectedIdx >= rows.length) {
      setSelectedIdx(rows.length - 1);
      return;
    }
    if (navSourceRef.current === "keyboard") {
      rowRefs.current[selectedIdx]?.scrollIntoView({ block: "nearest" });
    }
  }, [selectedIdx, rows.length]);

  const moveSelection = (nextIndex: number) => {
    navSourceRef.current = "keyboard";
    setSelectedIdx(rows.length === 0 ? 0 : nextIndex);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown" || (e.ctrlKey && e.key.toLowerCase() === "j")) {
      e.preventDefault();
      e.stopPropagation();
      moveSelection(rows.length === 0 ? 0 : (selectedIdx + 1) % rows.length);
    } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key.toLowerCase() === "k")) {
      e.preventDefault();
      e.stopPropagation();
      moveSelection(rows.length === 0 ? 0 : (selectedIdx - 1 + rows.length) % rows.length);
    } else if (e.key === "PageDown") {
      e.preventDefault();
      moveSelection(Math.min(rows.length - 1, selectedIdx + 8));
    } else if (e.key === "PageUp") {
      e.preventDefault();
      moveSelection(Math.max(0, selectedIdx - 8));
    } else if (e.key === "Home") {
      e.preventDefault();
      moveSelection(0);
    } else if (e.key === "End") {
      e.preventDefault();
      moveSelection(Math.max(0, rows.length - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      rows[selectedIdx]?.run();
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="modal-input"
          placeholder={
            mode === "commands"
              ? "Run a Lagrange command..."
              : mode === "import"
                ? "Import an Antigravity conversation..."
                : "Switch session (type to fuzzy filter)..."
          }
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="modal-list" ref={listRef}>
          {mode === "import" && loadingExternal && (
            <div style={{ padding: 14, color: "var(--text-muted)", fontSize: 12.5 }}>
              Loading Antigravity sessions...
            </div>
          )}
          {!(mode === "import" && loadingExternal) && rows.length === 0 && (
            <div style={{ padding: 14, color: "var(--text-muted)", fontSize: 12.5 }}>
              No matching {mode === "commands" ? "commands" : "sessions"}.
            </div>
          )}
          {rows.map((row, idx) => {
            const onRowMouseMove = (e: React.MouseEvent<HTMLButtonElement>) => {
              const prev = lastMouseRef.current;
              if (prev && prev.x === e.clientX && prev.y === e.clientY) {
                return;
              }
              lastMouseRef.current = { x: e.clientX, y: e.clientY };
              navSourceRef.current = "mouse";
              setSelectedIdx(idx);
            };

            if (row.session) {
              const sess = row.session;
              return (
                <SessionRow
                  key={row.id}
                  ref={(el) => {
                    rowRefs.current[idx] = el;
                  }}
                  session={sess}
                  workspace={wsMap.get(sess.workspaceId)}
                  active={idx === selectedIdx}
                  meta={sessionMeta}
                  subtitle={row.subtitle}
                  badge={row.badge}
                  onMouseMove={onRowMouseMove}
                  onClick={row.run}
                />
              );
            }

            return (
              <button
                key={row.id}
                ref={(el) => {
                  rowRefs.current[idx] = el;
                }}
                type="button"
                className={`modal-row${idx === selectedIdx ? " selected" : ""}`}
                onMouseMove={onRowMouseMove}
                onClick={row.run}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {row.title}
                  </span>
                  {row.subtitle && <span className="modal-row-sub">· {row.subtitle}</span>}
                </div>
                {row.badge && <span className="kbd">{row.badge}</span>}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
