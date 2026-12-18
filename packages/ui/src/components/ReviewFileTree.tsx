import type React from "react";
import type { GitRepoSummary } from "@lagrange/shared";
import {
  statusClass,
  statusLetter,
  type DiffTreeNode,
  type ReviewComment,
} from "./review-utils";

interface ReviewFileTreeProps {
  repoTrees: Array<{ repo: GitRepoSummary; nodes: DiffTreeNode[] }>;
  focusedIdx: number;
  collapsedDirs: Record<string, boolean>;
  commentsByFile: Map<string, ReviewComment[]>;
  onToggleDir: (dirId: string) => void;
  onSelectFile: (key: string, fileIdx: number) => void;
}

export function ReviewFileTree({
  repoTrees,
  focusedIdx,
  collapsedDirs,
  commentsByFile,
  onToggleDir,
  onSelectFile,
}: ReviewFileTreeProps) {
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
    <aside className="review-tree" aria-label="Changed files">
      {repoTrees.map(({ repo, nodes }) => (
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
      ))}
    </aside>
  );
}
