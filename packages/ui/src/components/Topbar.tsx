import { memo } from "react";
import type { VcsStatusFlags } from "@lagrange/shared";
import type { WindowControls } from "../platform";
import { VcsIndicators } from "./VcsIndicators";

interface TopbarProps {
  isCompact: boolean;
  isMobile: boolean;
  hasClient: boolean;
  isReviewMode: boolean;
  activeProject?: string;
  activeTitle?: string;
  activeVcsStatus: VcsStatusFlags | undefined;
  windowControls?: WindowControls;
  onToggleSidebar: () => void;
  onToggleReview: () => void;
  onNewSession: () => void;
  onOpenMobilePair: () => void;
  onOpenSchedules: () => void;
  onOpenSettings: () => void;
}

function SettingsIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="2.5" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M8 1.5v1.8M8 12.7v1.8M1.5 8h1.8M12.7 8h1.8M3.4 3.4l1.3 1.3M11.3 11.3l1.3 1.3M12.6 3.4l-1.3 1.3M4.7 11.3l-1.3 1.3"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

export const Topbar = memo(function Topbar({
  isCompact,
  isMobile,
  hasClient,
  isReviewMode,
  activeProject,
  activeTitle,
  activeVcsStatus,
  windowControls,
  onToggleSidebar,
  onToggleReview,
  onNewSession,
  onOpenMobilePair,
  onOpenSchedules,
  onOpenSettings,
}: TopbarProps) {
  const displayTitle = activeTitle || "Lagrange";
  return (
    <header
      className="topbar"
      onDoubleClick={() => void windowControls?.toggleMaximize()}
    >
      <div className="topbar-left">
        {isCompact && (
          <button
            type="button"
            className="topbar-nav-btn"
            aria-label="Toggle sessions sidebar"
            onClick={onToggleSidebar}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <line x1="2" y1="4" x2="14" y2="4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              <line x1="2" y1="8" x2="14" y2="8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              <line x1="2" y1="12" x2="14" y2="12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        )}
        {hasClient && (
          <button
            type="button"
            className={isCompact ? "topbar-nav-btn" : "icon-btn topbar-new-btn"}
            aria-label="New conversation"
            title="New conversation (Ctrl+N)"
            onClick={onNewSession}
          >
            <svg width={isCompact ? "15" : "14"} height={isCompact ? "15" : "14"} viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <line x1="8" y1="3" x2="8" y2="13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              <line x1="3" y1="8" x2="13" y2="8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        )}
        <div className="topbar-title">
          {activeProject && (
            <>
              <span className="topbar-project" title={activeProject}>
                {activeProject}
              </span>
              <span className="topbar-sep" aria-hidden="true">/</span>
            </>
          )}
          <span className="brand-badge" title={displayTitle}>{displayTitle}</span>
        </div>
      </div>

      <div className="topbar-right">
        {isCompact && (
          <div className="topbar-mobile-actions">
            <button
              type="button"
              aria-pressed={isReviewMode}
              className={`topbar-diff-toggle${isReviewMode ? " active" : ""}`}
              onClick={onToggleReview}
            >
              <span>Diff</span>
              <VcsIndicators status={activeVcsStatus} />
            </button>
            {isMobile && hasClient && (
              <>
                <button
                  type="button"
                  className="topbar-nav-btn"
                  aria-label="Schedules"
                  title="Schedules"
                  onClick={onOpenSchedules}
                >
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
                    <path d="M8 4.8V8l2.2 1.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="topbar-nav-btn"
                  aria-label="Settings"
                  title="Settings"
                  onClick={onOpenSettings}
                >
                  <SettingsIcon size={15} />
                </button>
              </>
            )}
          </div>
        )}

        {!isMobile && hasClient && (
          <>
            <button
              type="button"
              className="win-btn topbar-pair-btn"
              aria-label="Pair Mobile App (QR)"
              title="Pair Mobile App (QR)"
              onClick={onOpenMobilePair}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="2" y="2" width="4.5" height="4.5" rx="0.6" stroke="currentColor" strokeWidth="1.3" />
                <rect x="9.5" y="2" width="4.5" height="4.5" rx="0.6" stroke="currentColor" strokeWidth="1.3" />
                <rect x="2" y="9.5" width="4.5" height="4.5" rx="0.6" stroke="currentColor" strokeWidth="1.3" />
                <rect x="9.5" y="9.5" width="2" height="2" fill="currentColor" />
                <rect x="12" y="12" width="2" height="2" fill="currentColor" />
              </svg>
            </button>
            <button
              type="button"
              className="win-btn topbar-pair-btn"
              aria-label="Schedules"
              title="Schedules"
              onClick={onOpenSchedules}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
                <path d="M8 4.8V8l2.2 1.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button
              type="button"
              className="win-btn topbar-pair-btn"
              aria-label="Settings (Ctrl+,)"
              title="Settings (Ctrl+,)"
              onClick={onOpenSettings}
            >
              <SettingsIcon size={13} />
            </button>
          </>
        )}

        {windowControls && (
          <div className="window-controls">
            <button
              type="button"
              className="win-btn"
              aria-label="Minimize"
              title="Minimize"
              onClick={() => void windowControls.minimize()}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <line x1="0" y1="5" x2="10" y2="5" stroke="currentColor" strokeWidth="1.2" />
              </svg>
            </button>
            <button
              type="button"
              className="win-btn"
              aria-label="Maximize"
              title="Maximize / Restore"
              onClick={() => void windowControls.toggleMaximize()}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <rect
                  x="0.75"
                  y="0.75"
                  width="8.5"
                  height="8.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.2"
                />
              </svg>
            </button>
            <button
              type="button"
              className="win-btn win-btn-close"
              aria-label="Close"
              title="Close"
              onClick={() => void windowControls.close()}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <line x1="1" y1="1" x2="9" y2="9" stroke="currentColor" strokeWidth="1.2" />
                <line x1="9" y1="1" x2="1" y2="9" stroke="currentColor" strokeWidth="1.2" />
              </svg>
            </button>
          </div>
        )}
      </div>
    </header>
  );
});
