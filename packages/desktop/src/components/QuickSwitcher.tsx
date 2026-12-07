import { useEffect, useMemo, useRef, useState } from "react";
import type { AcpListedSession, SessionSummary, Workspace } from "@lagrange/shared";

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
  status?: SessionSummary["status"];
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

    // Float needs_approval and running sessions to the top
    const priority = (s: SessionSummary) =>
      s.status === "needs_approval" ? 0 : s.status === "running" ? 1 : s.unread ? 2 : 3;

    const sorted = [...sessions].sort((a, b) => {
      const p = priority(a) - priority(b);
      return p !== 0 ? p : b.updatedAt - a.updatedAt;
    });

    return sorted
      .filter((s) => {
        const ws = wsMap.get(s.workspaceId);
        return scoreMatch(query, `${s.title} ${ws?.name ?? ""} ${ws?.path ?? ""}`);
      })
      .map((s) => {
        const ws = wsMap.get(s.workspaceId);
        return {
          id: s.id,
          title: s.title,
          subtitle: ws?.name ?? "",
          status: s.status,
          badge: s.status === "running" ? "running" : s.status === "needs_approval" ? "approval" : undefined,
          run: () => {
            onSelectSession(s);
            onClose();
          },
        };
      });
  }, [mode, commands, sessions, externalSessions, wsMap, query, onSelectSession, onImportSession, onClose]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query, mode]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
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
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            } else if (e.key === "ArrowDown" || (e.ctrlKey && e.key.toLowerCase() === "j")) {
              e.preventDefault();
              setSelectedIdx((i) => (rows.length === 0 ? 0 : (i + 1) % rows.length));
            } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key.toLowerCase() === "k")) {
              e.preventDefault();
              setSelectedIdx((i) => (rows.length === 0 ? 0 : (i - 1 + rows.length) % rows.length));
            } else if (e.key === "Enter") {
              e.preventDefault();
              rows[selectedIdx]?.run();
            }
          }}
        />
        <div className="modal-list">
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
          {rows.map((row, idx) => (
            <button
              key={row.id}
              type="button"
              className={`modal-row${idx === selectedIdx ? " selected" : ""}`}
              onMouseEnter={() => setSelectedIdx(idx)}
              onClick={row.run}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                {row.status && <span className={`status-dot ${row.status}`} />}
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {row.title}
                </span>
                {row.subtitle && <span className="modal-row-sub">· {row.subtitle}</span>}
              </div>
              {row.badge && <span className="kbd">{row.badge}</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
