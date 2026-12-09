import { forwardRef } from "react";
import type { SessionSummary } from "@lagrange/shared";

export function sessionDotClass(s: SessionSummary): string | null {
  if (s.archived) {
    return null;
  }
  if (s.status === "needs_approval") {
    return "status-dot needs_approval";
  }
  if (s.status === "running") {
    return "status-dot running";
  }
  if (s.status === "error") {
    return "status-dot error";
  }
  if (s.unread) {
    return "status-dot unread";
  }
  return null;
}

export interface SessionRowProps {
  session: SessionSummary;
  active?: boolean;
  subtitle?: string;
  badge?: string;
  onClick: () => void;
  onContextMenu?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  onMouseMove?: (e: React.MouseEvent<HTMLButtonElement>) => void;
}

export const SessionRow = forwardRef<HTMLButtonElement, SessionRowProps>(function SessionRow(
  { session, active = false, subtitle, badge, onClick, onContextMenu, onMouseMove },
  ref,
) {
  const dot = sessionDotClass(session);
  return (
    <button
      ref={ref}
      type="button"
      className={`session-item${session.archived ? " archived" : ""}${active ? " active" : ""}`}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onMouseMove={onMouseMove}
    >
      <div className="session-item-main">
        <span className="session-item-title" title={session.title}>
          {session.title}
        </span>
        {subtitle && <span className="modal-row-sub">· {subtitle}</span>}
      </div>
      {(badge || dot) && (
        <div className="session-item-meta">
          {badge && <span className="kbd">{badge}</span>}
          {dot && <span className={dot} />}
        </div>
      )}
    </button>
  );
});
