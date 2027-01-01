import { forwardRef } from "react";
import type {
  ChatBinding,
  ChatPlatform,
  SessionSummary,
  SessionVcsStatus,
  VcsStatusFlags,
  Workspace,
} from "@lagrange/shared";
import { OrbitIndicator } from "./OrbitIndicator";
import { VcsIndicators } from "./VcsIndicators";

function normalizeFsPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function isSessionInWorktree(session: SessionSummary, workspace?: Workspace): boolean {
  return Boolean(
    session.cwd && workspace && normalizeFsPath(session.cwd) !== normalizeFsPath(workspace.path),
  );
}

export interface WorkspaceIconInfo {
  url: string;
  mask: boolean;
}

export interface SessionRowMeta {
  chatBindingsBySession?: Record<string, ChatBinding[]>;
  vcsStatusBySession?: Record<string, SessionVcsStatus>;
  workspaceIcons?: Record<string, WorkspaceIconInfo>;
}

export function ProjectIcon({
  icon,
  className = "session-project-icon",
  alt = "",
}: {
  icon: WorkspaceIconInfo;
  className?: string;
  alt?: string;
}) {
  if (icon.mask) {
    const maskValue = `url("${icon.url}")`;
    return (
      <span
        className={`${className} mask`}
        style={{ WebkitMaskImage: maskValue, maskImage: maskValue }}
        aria-hidden="true"
      />
    );
  }
  return <img className={className} src={icon.url} alt={alt} aria-hidden={alt === "" ? true : undefined} />;
}

type SessionStatusKind = "needs_approval" | "running" | "error" | "unread";

function sessionStatusKind(s: SessionSummary): SessionStatusKind | null {
  if (s.archived) {
    return null;
  }
  if (s.status === "needs_approval") {
    return "needs_approval";
  }
  if (s.status === "running") {
    return "running";
  }
  if (s.status === "error") {
    return "error";
  }
  if (s.unread) {
    return "unread";
  }
  return null;
}

const PLATFORM_LABELS: Record<ChatPlatform, string> = {
  discord: "Discord",
  slack: "Slack",
};

function formatChatTooltip(platform: ChatPlatform, bindings: ChatBinding[]): string {
  const labels = bindings.map((b) =>
    b.guildName ? `${b.channelName} (${b.guildName})` : b.channelName,
  );
  const allPaused = bindings.every((b) => b.paused);
  return `${PLATFORM_LABELS[platform]}: ${labels.join(", ")}${allPaused ? " (Paused)" : ""}`;
}

function ChatPlatformIcon({ platform }: { platform: ChatPlatform }) {
  if (platform === "discord") {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028ZM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418Zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418Z" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zm1.271 0a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zm0 1.271a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zm10.122 2.521a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zm-1.268 0a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zm-2.523 10.122a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zm0-1.268a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z" />
    </svg>
  );
}

export interface SessionRowProps {
  session: SessionSummary;
  workspace?: Workspace;
  active?: boolean;
  subtitle?: string;
  badge?: string;
  meta?: SessionRowMeta;
  vcsStatus?: VcsStatusFlags;
  onClick: () => void;
  onContextMenu?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  onTouchStart?: (e: React.TouchEvent<HTMLButtonElement>) => void;
  onTouchMove?: (e: React.TouchEvent<HTMLButtonElement>) => void;
  onTouchEnd?: (e: React.TouchEvent<HTMLButtonElement>) => void;
  onTouchCancel?: (e: React.TouchEvent<HTMLButtonElement>) => void;
  onMouseMove?: (e: React.MouseEvent<HTMLButtonElement>) => void;
}

export const SessionRow = forwardRef<HTMLButtonElement, SessionRowProps>(function SessionRow(
  {
    session,
    workspace,
    active = false,
    subtitle,
    badge,
    meta,
    vcsStatus: vcsOverride,
    onClick,
    onContextMenu,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel,
    onMouseMove,
  },
  ref,
) {
  const isWorktree = isSessionInWorktree(session, workspace);
  const icon = meta?.workspaceIcons?.[session.workspaceId];
  const chatBindings = meta?.chatBindingsBySession?.[session.id];
  const vcsStatus = vcsOverride ?? meta?.vcsStatusBySession?.[session.id];
  const statusKind = sessionStatusKind(session);
  const platformGroups: Array<{ platform: ChatPlatform; items: ChatBinding[] }> = [];
  if (chatBindings && chatBindings.length > 0) {
    for (const platform of ["discord", "slack"] as const) {
      const items = chatBindings.filter((b) => b.platform === platform);
      if (items.length > 0) {
        platformGroups.push({ platform, items });
      }
    }
  }
  const hasChat = platformGroups.length > 0;
  const hasVcs = Boolean(vcsStatus && (vcsStatus.hasUncommitted || vcsStatus.hasUnpushed));
  return (
    <button
      ref={ref}
      type="button"
      className={`session-item${session.archived ? " archived" : ""}${active ? " active" : ""}`}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
      onMouseMove={onMouseMove}
    >
      <div className="session-item-main">
        {icon && <ProjectIcon icon={icon} />}
        {isWorktree && (
          <span
            className="worktree-indicator"
            title={session.cwd ? `Worktree: ${session.cwd}` : "Worktree"}
            aria-label="Worktree"
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="5" cy="3.5" r="1.75" />
              <circle cx="5" cy="12.5" r="1.75" />
              <circle cx="11.5" cy="6.5" r="1.75" />
              <path d="M5 5.25v5.5" />
              <path d="M11.5 8.25c0 2-1.5 2.75-4.5 2.75H6.75" />
            </svg>
          </span>
        )}
        <span className="session-item-title" title={session.title}>
          {session.title}
        </span>
        {subtitle && <span className="modal-row-sub">· {subtitle}</span>}
      </div>
      {(hasVcs || hasChat || badge || statusKind) && (
        <div className="session-item-meta">
          {hasVcs && <VcsIndicators status={vcsStatus} />}
          {platformGroups.map(({ platform, items }) => {
            const paused = items.every((b) => b.paused);
            const tooltip = formatChatTooltip(platform, items);
            return (
              <span
                key={platform}
                className={`chat-indicator ${platform}${paused ? " paused" : ""}`}
                title={tooltip}
                aria-label={tooltip}
              >
                <ChatPlatformIcon platform={platform} />
              </span>
            );
          })}
          {badge && <span className="kbd">{badge}</span>}
          {statusKind === "running" || statusKind === "unread" ? (
            <OrbitIndicator working={statusKind === "running"} />
          ) : statusKind ? (
            <span className={`status-dot ${statusKind}`} />
          ) : null}
        </div>
      )}
    </button>
  );
});
