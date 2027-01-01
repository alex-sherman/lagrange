import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { GitRepoSummary } from "@lagrange/shared";
import { useClickOutside } from "../utils";
import {
  statusClass,
  statusLetter,
  type CommitGraphRow,
  type DiffTreeNode,
  type ReviewComment,
} from "./review-utils";

const LANE_WIDTH = 14;
const ROW_HEIGHT = 28;
const MID_Y = ROW_HEIGHT / 2;

function laneX(lane: number): number {
  return 8 + lane * LANE_WIDTH;
}

function CommitGraphSvg({ row, laneCount }: { row: CommitGraphRow; laneCount: number }) {
  const width = Math.max(18, laneCount * LANE_WIDTH + 6);
  const { commit, lane, edges } = row;
  const cx = laneX(lane);
  const lineColor = "var(--border-strong)";
  const nodeColor = commit.isWorkingCopy
    ? "var(--green-neon)"
    : commit.isMutable
      ? "var(--text-primary)"
      : "var(--text-muted)";

  return (
    <svg
      className="rev-graph-svg"
      width={width}
      height={ROW_HEIGHT}
      viewBox={`0 0 ${width} ${ROW_HEIGHT}`}
      aria-hidden="true"
    >
      {edges.map((e, idx) => {
        const x1 = laneX(e.fromLane);
        const x2 = laneX(e.toLane);
        if (e.kind === "through") {
          return <line key={idx} x1={x1} y1={0} x2={x2} y2={ROW_HEIGHT} stroke={lineColor} strokeWidth={1.3} />;
        }
        if (e.kind === "top-in") {
          if (x1 === x2) {
            return <line key={idx} x1={x1} y1={0} x2={x2} y2={MID_Y} stroke={lineColor} strokeWidth={1.3} />;
          }
          return (
            <path
              key={idx}
              d={`M ${x1} 0 C ${x1} ${MID_Y * 0.6}, ${x2} ${MID_Y * 0.4}, ${x2} ${MID_Y}`}
              fill="none"
              stroke={lineColor}
              strokeWidth={1.3}
            />
          );
        }
        if (x1 === x2) {
          return <line key={idx} x1={x1} y1={MID_Y} x2={x2} y2={ROW_HEIGHT} stroke={lineColor} strokeWidth={1.3} />;
        }
        return (
          <path
            key={idx}
            d={`M ${x1} ${MID_Y} C ${x1} ${MID_Y + (ROW_HEIGHT - MID_Y) * 0.45}, ${x2} ${MID_Y + (ROW_HEIGHT - MID_Y) * 0.55}, ${x2} ${ROW_HEIGHT}`}
            fill="none"
            stroke={lineColor}
            strokeWidth={1.3}
          />
        );
      })}
      {commit.isWorkingCopy && (
        <circle cx={cx} cy={MID_Y} r={5.5} fill="none" stroke={nodeColor} strokeWidth={1.3} />
      )}
      <circle
        cx={cx}
        cy={MID_Y}
        r={commit.isEmpty ? 3 : 3.3}
        fill={commit.isEmpty ? "var(--bg-elevated)" : nodeColor}
        stroke={nodeColor}
        strokeWidth={1.4}
      />
    </svg>
  );
}

interface ReviewFileTreeProps {
  className?: string;
  style?: React.CSSProperties;
  ariaHidden?: boolean;
  repoTrees: Array<{ repo: GitRepoSummary; nodes: DiffTreeNode[] }>;
  focusedIdx: number;
  collapsedDirs: Record<string, boolean>;
  commentsByFile: Map<string, ReviewComment[]>;
  onToggleDir: (dirId: string) => void;
  onSelectFile: (key: string, fileIdx: number) => void;
  commitLog?: {
    rows: CommitGraphRow[];
    laneCount: number;
    activeSessionId?: string | null;
    selectedRev: string | null;
    uncommittedOnly: boolean;
    scope: "stack" | "history";
    hasMore: boolean;
    loading: boolean;
    onSelectVsMain: () => void;
    onSelectWorkingCopy: () => void;
    onSelectCommit: (commitId: string) => void;
    onCheckoutCommit?: (commitId: string) => void;
    onRebaseCommit?: (sourceCommitId: string, destCommitId: string) => void;
    onAbandonCommit?: (commitId: string) => void;
    onForgetWorkspace?: (workspaceName: string) => void;
    onSelectSession?: (sessionId: string) => void;
    onSetScope: (scope: "stack" | "history") => void;
    onLoadMore: () => void;
  };
}

export function ReviewFileTree({
  className,
  style,
  ariaHidden,
  repoTrees,
  focusedIdx,
  collapsedDirs,
  commentsByFile,
  onToggleDir,
  onSelectFile,
  commitLog,
}: ReviewFileTreeProps) {
  const [dragSourceId, setDragSourceId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [commitMenu, setCommitMenu] = useState<{
    x: number;
    y: number;
    commit: CommitGraphRow["commit"];
    confirmAbandon?: boolean;
    confirmForgetWs?: string;
  } | null>(null);
  const commitMenuRef = useRef<HTMLDivElement | null>(null);
  const closeCommitMenu = useCallback(() => setCommitMenu(null), []);
  useClickOutside(commitMenuRef, Boolean(commitMenu), closeCommitMenu);

  useEffect(() => {
    if (!commitMenu) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setCommitMenu(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", closeCommitMenu);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", closeCommitMenu);
    };
  }, [commitMenu, closeCommitMenu]);

  const renderNodes = (list: DiffTreeNode[], depth: number): React.ReactNode =>
    list.map((node) => {
      if (node.kind === "dir") {
        const collapsed = Boolean(collapsedDirs[node.id]);
        return (
          <div key={node.id} className="review-tree-group">
            <button
              type="button"
              className="review-tree-dir"
              style={{ paddingLeft: 10 + depth * 12 }}
              onClick={() => onToggleDir(node.id)}
              title={node.name}
            >
              <span className="review-tree-name">{node.name}</span>
            </button>
            {!collapsed && renderNodes(node.children, depth + 1)}
          </div>
        );
      }
      const { item, fileIdx } = node;
      const isActive = fileIdx === focusedIdx;
      const commentCount = commentsByFile.get(item.key)?.length ?? 0;
      const displayPath =
        item.repo.relPath === "." ? item.file.path : `${item.repo.relPath}/${item.file.path}`;
      return (
        <button
          key={item.key}
          type="button"
          className={`review-tree-file${isActive ? " active" : ""}`}
          style={{ paddingLeft: 10 + depth * 12 }}
          onClick={() => onSelectFile(item.key, fileIdx)}
          title={displayPath}
        >
          <span className={statusClass(item.file.status)}>{statusLetter(item.file.status)}</span>
          <span className="review-tree-name">{node.name}</span>
          {commentCount > 0 && <span className="review-tree-badge">{commentCount}</span>}
        </button>
      );
    });

  return (
    <aside
      className={`review-tree${commitLog ? " has-commits" : ""}${className ? ` ${className}` : ""}`}
      style={style}
      aria-label="Changed files"
      aria-hidden={ariaHidden || undefined}
    >
      <div className="review-tree-files">
        {repoTrees.length === 0 ? (
          <div className="review-tree-empty">No changed files</div>
        ) : (
          repoTrees.map(({ repo, nodes }) => (
            <div key={repo.id} className="review-tree-repo">
              {repoTrees.length > 1 && (
                <div className="review-tree-repo-head" title={repo.absPath}>
                  <span className="review-tree-name">
                    {repo.relPath === "." ? repo.name : repo.relPath}
                  </span>
                  <span className="review-tree-count">{repo.changedCount}</span>
                </div>
              )}
              {renderNodes(nodes, 0)}
            </div>
          ))
        )}
      </div>

      {commitLog && (
        <section className="review-commit-panel" aria-label="Commit log">
          <div className="review-commit-head">
            <span className="review-commit-title">Commits</span>
            <div className="review-commit-modes">
              <button
                type="button"
                className={`review-commit-mode${!commitLog.selectedRev && !commitLog.uncommittedOnly ? " active" : ""}`}
                onClick={commitLog.onSelectVsMain}
                title="Diff working copy against main"
              >
                vs Main
              </button>
              <button
                type="button"
                className={`review-commit-mode${!commitLog.selectedRev && commitLog.uncommittedOnly ? " active" : ""}`}
                onClick={commitLog.onSelectWorkingCopy}
                title="Working copy (@)"
              >
                @
              </button>
            </div>
          </div>

          <div className="review-commit-list">
            {commitLog.rows.map((row) => {
              const c = row.commit;
              const isActive = commitLog.selectedRev === c.commitId;
              const isDragging = dragSourceId === c.commitId;
              const isDropTarget = dropTargetId === c.commitId && dragSourceId !== c.commitId;
              const canDrag = Boolean(commitLog.onRebaseCommit && c.isMutable);
              const canCheckout = Boolean(commitLog.onCheckoutCommit && c.isMutable && !c.isWorkingCopy);
              const canAbandon = Boolean(commitLog.onAbandonCommit && c.isMutable);
              const workingCopies = c.workingCopies ?? [];
              const sessions = c.sessions ?? [];
              const matchedWsNames = new Set(sessions.map((s) => s.workspaceName));
              const unmatchedWorkspaces = workingCopies.filter((w) => !matchedWsNames.has(w));
              const canForget = Boolean(commitLog.onForgetWorkspace && workingCopies.length > 0);
              return (
                <div
                  key={c.commitId}
                  role="button"
                  tabIndex={0}
                  draggable={canDrag}
                  className={`review-commit-row${isActive ? " active" : ""}${isDragging ? " dragging" : ""}${isDropTarget ? " drop-target" : ""}`}
                  title={`${c.changeId} (${c.commitId.slice(0, 8)}): ${c.description || "(no description)"}${c.hasConflict ? " (conflict)" : ""}${canCheckout ? " — double-click to checkout" : ""}`}
                  onClick={() => commitLog.onSelectCommit(c.commitId)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      commitLog.onSelectCommit(c.commitId);
                    }
                  }}
                  onContextMenu={(e) => {
                    if (!canAbandon && !canCheckout && !canForget && sessions.length === 0) {
                      return;
                    }
                    e.preventDefault();
                    setCommitMenu({
                      x: Math.min(e.clientX, window.innerWidth - 200),
                      y: Math.min(e.clientY, window.innerHeight - 140),
                      commit: c,
                    });
                  }}
                  onDoubleClick={() => {
                    if (canCheckout) {
                      commitLog.onCheckoutCommit?.(c.commitId);
                    }
                  }}
                  onDragStart={(e) => {
                    if (!canDrag) {
                      return;
                    }
                    setDragSourceId(c.commitId);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", c.commitId);
                  }}
                  onDragOver={(e) => {
                    if (!dragSourceId || dragSourceId === c.commitId) {
                      return;
                    }
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (dropTargetId !== c.commitId) {
                      setDropTargetId(c.commitId);
                    }
                  }}
                  onDragLeave={() => {
                    if (dropTargetId === c.commitId) {
                      setDropTargetId(null);
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const sourceId = dragSourceId || e.dataTransfer.getData("text/plain");
                    setDragSourceId(null);
                    setDropTargetId(null);
                    if (sourceId && sourceId !== c.commitId) {
                      commitLog.onRebaseCommit?.(sourceId, c.commitId);
                    }
                  }}
                  onDragEnd={() => {
                    setDragSourceId(null);
                    setDropTargetId(null);
                  }}
                >
                  <CommitGraphSvg row={row} laneCount={commitLog.laneCount} />
                  <span className="rev-graph-change">{c.changeId}</span>
                  <span className={`rev-graph-desc${c.description ? "" : " empty"}`}>
                    {c.description || (c.isEmpty ? "(empty)" : "(no description)")}
                  </span>
                  {c.hasConflict && (
                    <span className="rev-graph-conflict">conflict</span>
                  )}
                  {sessions.map((s) => (
                    <button
                      key={`${s.workspaceName}:${s.sessionId}`}
                      type="button"
                      className={`rev-graph-session${s.archived ? " archived" : ""}${commitLog.activeSessionId === s.sessionId ? " current" : ""}`}
                      title={`Jump to conversation: ${s.title}${s.archived ? " (archived)" : ""}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        commitLog.onSelectSession?.(s.sessionId);
                      }}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      {s.title}
                    </button>
                  ))}
                  {unmatchedWorkspaces.map((wsName) => (
                    <span
                      key={wsName}
                      className="rev-graph-ws"
                      title={`jj workspace: ${wsName}@ (no active conversation — right-click to forget)`}
                    >
                      {wsName}@
                    </span>
                  ))}
                  {c.bookmarks.map((bm) => (
                    <span key={bm} className="rev-graph-bookmark">
                      {bm}
                    </span>
                  ))}
                </div>
              );
            })}
            {commitLog.scope === "stack" ? (
              <button
                type="button"
                className="review-commit-footer"
                disabled={commitLog.loading}
                onClick={() => commitLog.onSetScope("history")}
              >
                {commitLog.loading ? "Loading..." : "Show history..."}
              </button>
            ) : commitLog.hasMore ? (
              <button
                type="button"
                className="review-commit-footer"
                disabled={commitLog.loading}
                onClick={commitLog.onLoadMore}
              >
                {commitLog.loading ? "Loading..." : "Load more commits"}
              </button>
            ) : (
              <button
                type="button"
                className="review-commit-footer"
                onClick={() => commitLog.onSetScope("stack")}
              >
                Back to current stack
              </button>
            )}
          </div>
        </section>
      )}

      {commitMenu && commitLog && (
        <div
          ref={commitMenuRef}
          className="context-menu"
          style={{ left: commitMenu.x, top: commitMenu.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {commitLog.onSelectSession &&
            (commitMenu.commit.sessions ?? []).map((s) => (
              <button
                key={`open:${s.workspaceName}:${s.sessionId}`}
                type="button"
                className="context-menu-item"
                onClick={() => {
                  setCommitMenu(null);
                  commitLog.onSelectSession?.(s.sessionId);
                }}
              >
                Open {s.title}
              </button>
            ))}
          {commitLog.onCheckoutCommit &&
            commitMenu.commit.isMutable &&
            !commitMenu.commit.isWorkingCopy && (
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const targetId = commitMenu.commit.commitId;
                  setCommitMenu(null);
                  commitLog.onCheckoutCommit?.(targetId);
                }}
              >
                Checkout
              </button>
            )}
          {((commitLog.onSelectSession && (commitMenu.commit.sessions?.length ?? 0) > 0) ||
            (commitLog.onCheckoutCommit &&
              commitMenu.commit.isMutable &&
              !commitMenu.commit.isWorkingCopy)) &&
            ((commitLog.onAbandonCommit && commitMenu.commit.isMutable) ||
              (commitLog.onForgetWorkspace &&
                (commitMenu.commit.workingCopies?.length ?? 0) > 0)) && (
              <div className="context-menu-sep" />
            )}
          {commitLog.onForgetWorkspace &&
            (commitMenu.commit.workingCopies ?? []).map((wsName) => {
              const confirming = commitMenu.confirmForgetWs === wsName;
              return (
                <button
                  key={`forget:${wsName}`}
                  type="button"
                  className={`context-menu-item danger${confirming ? " confirm" : ""}`}
                  onClick={() => {
                    if (!confirming) {
                      setCommitMenu((prev) =>
                        prev ? { ...prev, confirmForgetWs: wsName, confirmAbandon: false } : null,
                      );
                      return;
                    }
                    setCommitMenu(null);
                    commitLog.onForgetWorkspace?.(wsName);
                  }}
                >
                  {confirming ? `Confirm Forget ${wsName}` : `Forget ${wsName}`}
                </button>
              );
            })}
          {commitLog.onAbandonCommit && commitMenu.commit.isMutable && (
            <button
              type="button"
              className={`context-menu-item danger${commitMenu.confirmAbandon ? " confirm" : ""}`}
              onClick={() => {
                if (!commitMenu.confirmAbandon) {
                  setCommitMenu((prev) =>
                    prev ? { ...prev, confirmAbandon: true, confirmForgetWs: undefined } : null,
                  );
                  return;
                }
                const targetId = commitMenu.commit.commitId;
                setCommitMenu(null);
                commitLog.onAbandonCommit?.(targetId);
              }}
            >
              {commitMenu.confirmAbandon ? "Confirm Abandon" : "Abandon"}
            </button>
          )}
        </div>
      )}
    </aside>
  );
}
