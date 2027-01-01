import type {
  SessionSummary,
  SessionVcsStatus,
  VcsStatusFlags,
  Workspace,
  WorkspaceVcsStatus,
} from "@lagrange/shared";

function normalizeFsPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function isSessionInWorktree(
  session: Pick<SessionSummary, "cwd">,
  workspace?: Pick<Workspace, "path"> | null,
): boolean {
  return Boolean(
    session.cwd && workspace && normalizeFsPath(session.cwd) !== normalizeFsPath(workspace.path),
  );
}

export interface ResolveSessionVcsStatusOptions {
  session?: Pick<SessionSummary, "id" | "workspaceId" | "cwd"> | null;
  workspace?: Pick<Workspace, "id" | "path"> | null;
  vcsStatusBySession?: Record<string, SessionVcsStatus>;
  vcsStatusByWs?: Record<string, WorkspaceVcsStatus>;
}

export function resolveSessionVcsStatus({
  session,
  workspace,
  vcsStatusBySession,
  vcsStatusByWs,
}: ResolveSessionVcsStatusOptions): VcsStatusFlags | undefined {
  const sessionStatus = session ? vcsStatusBySession?.[session.id] : undefined;
  const workspaceId = session?.workspaceId ?? workspace?.id;
  const wsStatus = workspaceId ? vcsStatusByWs?.[workspaceId] : undefined;
  if (wsStatus?.vcs === "jj") {
    const hasUncommitted = Boolean(sessionStatus?.hasUncommitted);
    const hasUnpushed = Boolean(sessionStatus?.hasUnpushed || wsStatus.hasUnpushed);
    return hasUncommitted || hasUnpushed ? { hasUncommitted, hasUnpushed } : undefined;
  }
  const isWorktree = Boolean(session && isSessionInWorktree(session, workspace));
  return isWorktree ? sessionStatus : (sessionStatus ?? wsStatus);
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
