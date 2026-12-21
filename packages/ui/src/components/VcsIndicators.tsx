import type { VcsStatusFlags } from "@lagrange/shared";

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
