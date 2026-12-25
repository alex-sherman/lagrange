import type { SessionVcsStatus, VcsStatusFlags, WorkspaceVcsStatus } from "@lagrange/shared";

export function resolveSessionVcsStatus(
  sessionId: string | null | undefined,
  workspaceId: string | null | undefined,
  vcsStatusBySession?: Record<string, SessionVcsStatus>,
  vcsStatusByWs?: Record<string, WorkspaceVcsStatus>,
): VcsStatusFlags | undefined {
  const sessionStatus = sessionId ? vcsStatusBySession?.[sessionId] : undefined;
  const wsStatus = workspaceId ? vcsStatusByWs?.[workspaceId] : undefined;
  if (wsStatus?.vcs === "jj") {
    const hasUncommitted = Boolean(sessionStatus?.hasUncommitted);
    const hasUnpushed = Boolean(sessionStatus?.hasUnpushed || wsStatus.hasUnpushed);
    return hasUncommitted || hasUnpushed ? { hasUncommitted, hasUnpushed } : undefined;
  }
  return sessionStatus ?? wsStatus;
}

export function VcsIndicators({ status }: { status?: VcsStatusFlags }) {
  if (!status) {
    return null;
  }
  return (
    <>
      {status.hasUncommitted && (
        <span className="vcs-mark uncommitted" title="Uncommitted changes">
          *
        </span>
      )}
      {status.hasUnpushed && (
        <span className="vcs-arrow unpushed" title="Unpushed commits">
          ↑
        </span>
      )}
    </>
  );
}
