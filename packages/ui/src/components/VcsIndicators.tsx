import type { WorkspaceVcsStatus } from "@lagrange/shared";

export function VcsIndicators({ status }: { status?: WorkspaceVcsStatus }) {
  if (!status) {
    return null;
  }
  return (
    <>
      {status.hasUncommitted && (
        <span className="vcs-dot uncommitted" title="Uncommitted changes" />
      )}
      {status.hasUnpushed && (
        <span className="vcs-arrow unpushed" title="Unpushed commits">
          ↑
        </span>
      )}
    </>
  );
}
