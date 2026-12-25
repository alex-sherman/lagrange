import type { SessionVcsStatus, VcsStatusFlags, WorkspaceVcsStatus } from "@lagrange/shared";

export function resolveSessionVcsStatus(
  sessionId: string | null | undefined,
  workspaceId: string | null | undefined,
  vcsStatusBySession?: Record<string, SessionVcsStatus>,
  vcsStatusByWs?: Record<string, WorkspaceVcsStatus>,
): VcsStatusFlags | undefined {
  if (sessionId && vcsStatusBySession?.[sessionId]) {
    return vcsStatusBySession[sessionId];
  }
  const wsStatus = workspaceId ? vcsStatusByWs?.[workspaceId] : undefined;
  return wsStatus?.vcs === "jj" ? undefined : wsStatus;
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
