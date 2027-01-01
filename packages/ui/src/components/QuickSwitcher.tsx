import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AcpListedSession,
  SessionSearchMatch,
  SessionSummary,
  Workspace,
  WorkspaceVcsStatus,
} from "@lagrange/shared";
import { ProjectIcon, SessionRow, type SessionRowMeta } from "./SessionRow";
import { resolveSessionVcsStatus } from "./VcsIndicators";

export interface PaletteCommand {
  id: string;
  label: string;
  shortcut?: string;
  run: () => void;
}

interface QuickSwitcherProps {
  mode: "sessions" | "commands" | "import";
  workspaces: Workspace[];
  vcsStatusByWs?: Record<string, WorkspaceVcsStatus>;
  sessions: SessionSummary[];
  activeSessionId?: string | null;
  sessionMeta?: SessionRowMeta;
  externalSessions?: AcpListedSession[];
  loadingExternal?: boolean;
  commands: PaletteCommand[];
  onSelectSession: (session: SessionSummary) => void;
  onSearchSessions?: (query: string) => Promise<SessionSearchMatch[]>;
  onImportSession?: (session: AcpListedSession) => void;
  onClose: () => void;
}

interface RowItem {
  id: string;
  title: string;
  subtitle?: string;
  snippet?: string;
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
  vcsStatusByWs,
  sessions,
  activeSessionId = null,
  sessionMeta,
  externalSessions = [],
  loadingExternal = false,
  commands,
  onSelectSession,
  onSearchSessions,
  onImportSession,
  onClose,
}: QuickSwitcherProps) {
  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [messageMatches, setMessageMatches] = useState<SessionSearchMatch[]>([]);
  const [searchingMessages, setSearchingMessages] = useState(false);
  const searchReqIdRef = useRef(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const navSourceRef = useRef<"keyboard" | "mouse">("keyboard");
  const lastMouseRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (mode !== "sessions" || !onSearchSessions || trimmed.length < 2) {
      searchReqIdRef.current += 1;
      setMessageMatches([]);
      setSearchingMessages(false);
      return;
    }
    const reqId = ++searchReqIdRef.current;
    setSearchingMessages(true);
    const timer = setTimeout(() => {
      void onSearchSessions(trimmed)
        .then((matches) => {
          if (reqId === searchReqIdRef.current) {
            setMessageMatches(matches);
          }
        })
        .catch(() => {
          if (reqId === searchReqIdRef.current) {
            setMessageMatches([]);
          }
        })
        .finally(() => {
          if (reqId === searchReqIdRef.current) {
            setSearchingMessages(false);
          }
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [mode, query, onSearchSessions]);

  const wsMap = useMemo(() => new Map(workspaces.map((w) => [w.id, w])), [workspaces]);
  const sessionMap = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);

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
            onClose();
            c.run();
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

    const titleRows: RowItem[] = sorted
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

    if (query.trim().length < 2 || messageMatches.length === 0) {
      return titleRows;
    }

    const existingIds = new Set(titleRows.map((r) => r.id));
    const snippetRows: RowItem[] = [];
    for (const match of messageMatches) {
      if (existingIds.has(match.sessionId) || match.sessionId === activeSessionId) {
        continue;
      }
      const sess = sessionMap.get(match.sessionId);
      if (!sess) {
        continue;
      }
      const ws = wsMap.get(sess.workspaceId);
      snippetRows.push({
        id: `msg:${match.sessionId}`,
        title: sess.title,
        subtitle: ws?.name ?? "",
        snippet: match.snippet,
        badge: sess.archived ? "archived" : undefined,
        session: sess,
        run: () => {
          onSelectSession(sess);
          onClose();
        },
      });
    }
    return [...titleRows, ...snippetRows];
  }, [
    mode,
    commands,
    sessions,
    activeSessionId,
    externalSessions,
    wsMap,
    sessionMap,
    messageMatches,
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
                : "Switch session or search messages..."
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
              {mode === "sessions" && searchingMessages
                ? "Searching messages..."
                : `No matching ${mode === "commands" ? "commands" : "sessions"}.`}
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
              if (row.snippet) {
                const icon = sessionMeta?.workspaceIcons?.[sess.workspaceId];
                return (
                  <button
                    key={row.id}
                    ref={(el) => {
                      rowRefs.current[idx] = el;
                    }}
                    type="button"
                    className={`modal-row modal-search-row${idx === selectedIdx ? " selected" : ""}`}
                    onMouseMove={onRowMouseMove}
                    onClick={row.run}
                  >
                    <div className="modal-search-row-head">
                      {icon && <ProjectIcon icon={icon} />}
                      <span className="modal-search-row-title">{row.title}</span>
                      {row.subtitle && <span className="modal-row-sub">· {row.subtitle}</span>}
                      {row.badge && <span className="kbd">{row.badge}</span>}
                    </div>
                    <div className="modal-search-row-snippet">{row.snippet}</div>
                  </button>
                );
              }
              const sessWs = wsMap.get(sess.workspaceId);
              return (
                <SessionRow
                  key={row.id}
                  ref={(el) => {
                    rowRefs.current[idx] = el;
                  }}
                  session={sess}
                  workspace={sessWs}
                  active={idx === selectedIdx}
                  meta={sessionMeta}
                  vcsStatus={resolveSessionVcsStatus({
                    session: sess,
                    workspace: sessWs,
                    vcsStatusBySession: sessionMeta?.vcsStatusBySession,
                    vcsStatusByWs,
                  })}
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
