import type {
  DiffLineKind,
  GitCommitSummary,
  GitFileDiff,
  GitFileEntry,
  GitRepoSummary,
} from "@lagrange/shared";

export interface ReviewComment {
  id: string;
  fileKey: string;
  displayPath: string;
  side: "old" | "new";
  startLine: number;
  endLine: number;
  text: string;
}

export interface CommentDraftTarget {
  fileKey: string;
  displayPath: string;
  side: "old" | "new";
  startLine: number;
  endLine: number;
}

export interface FlatFileItem {
  repo: GitRepoSummary;
  file: GitFileEntry;
  key: string;
}

export interface DiffTreeDir {
  kind: "dir";
  id: string;
  name: string;
  children: DiffTreeNode[];
}

export interface DiffTreeFile {
  kind: "file";
  name: string;
  item: FlatFileItem;
  fileIdx: number;
}

export type DiffTreeNode = DiffTreeDir | DiffTreeFile;

export interface UnifiedDiffLine {
  kind: "context" | "add" | "del";
  oldNum?: number | null;
  newNum?: number | null;
  text: string;
}

export interface DiffEntryState {
  status: "loading" | "loaded" | "error";
  diff?: GitFileDiff;
  error?: string;
}

export function formatReviewLineTag(
  displayPath: string,
  side: "old" | "new",
  startLine: number,
  endLine: number,
): string {
  const range = startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`;
  return side === "old" ? `${displayPath}:${range} (old)` : `${displayPath}:${range}`;
}

export function formatReviewPrompt(comments: ReviewComment[]): string {
  const lines = comments.map((c) => {
    const tag = formatReviewLineTag(c.displayPath, c.side, c.startLine, c.endLine);
    const body = c.text.trim().replace(/\r?\n/g, "\n  ");
    return `- \`${tag}\`: ${body}`;
  });
  return `Review comments:\n\n${lines.join("\n")}`;
}

export function buildRepoFileTree(
  repo: GitRepoSummary,
  startIdx = 0,
): { nodes: DiffTreeNode[]; files: FlatFileItem[] } {
  interface MutableDir {
    id: string;
    name: string;
    dirs: Map<string, MutableDir>;
    files: Array<{ name: string; item: FlatFileItem }>;
  }

  const root: MutableDir = { id: repo.absPath, name: "", dirs: new Map(), files: [] };

  for (const file of repo.files) {
    const key = `${repo.absPath}::${file.section}::${file.path}`;
    const parts = file.path.split("/").filter(Boolean);
    const fileName = parts.pop() ?? file.path;
    let cursor = root;
    let dirPath = repo.absPath;
    for (const seg of parts) {
      dirPath = `${dirPath}/${seg}`;
      let next = cursor.dirs.get(seg);
      if (!next) {
        next = { id: dirPath, name: seg, dirs: new Map(), files: [] };
        cursor.dirs.set(seg, next);
      }
      cursor = next;
    }
    cursor.files.push({
      name: fileName,
      item: { repo, file, key },
    });
  }

  const orderedFiles: FlatFileItem[] = [];

  const finalize = (dir: MutableDir): DiffTreeNode[] => {
    const dirNodes: DiffTreeDir[] = [...dir.dirs.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((child) => {
        let merged = child;
        let label = child.name;
        while (merged.files.length === 0 && merged.dirs.size === 1) {
          const [only] = merged.dirs.values();
          if (!only) {
            break;
          }
          label = `${label}/${only.name}`;
          merged = only;
        }
        return {
          kind: "dir",
          id: merged.id,
          name: label,
          children: finalize(merged),
        };
      });

    const fileNodes: DiffTreeFile[] = [...dir.files]
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name) || a.item.file.section.localeCompare(b.item.file.section),
      )
      .map(({ name, item }) => {
        const fileIdx = startIdx + orderedFiles.length;
        orderedFiles.push(item);
        return { kind: "file", name, item, fileIdx };
      });

    return [...dirNodes, ...fileNodes];
  };

  return { nodes: finalize(root), files: orderedFiles };
}

export function toUnifiedLines(rows: GitFileDiff["hunks"][number]["rows"]): UnifiedDiffLine[] {
  const out: UnifiedDiffLine[] = [];
  for (const row of rows) {
    if (row.left.kind === "context" && row.right.kind === "context") {
      out.push({
        kind: "context",
        oldNum: row.left.num,
        newNum: row.right.num,
        text: row.right.text,
      });
    } else {
      if (row.left.kind === "del") {
        out.push({ kind: "del", oldNum: row.left.num, text: row.left.text });
      }
      if (row.right.kind === "add") {
        out.push({ kind: "add", newNum: row.right.num, text: row.right.text });
      }
    }
  }
  return out;
}

export function cellClass(kind: DiffLineKind, isNum: boolean, extra?: string): string {
  const base = isNum ? "diff-num" : extra ?? "";
  let tone = "";
  if (kind === "add") {
    tone = isNum ? "cell-add-num" : "cell-add";
  } else if (kind === "del") {
    tone = isNum ? "cell-del-num" : "cell-del";
  } else if (kind === "empty") {
    tone = "cell-empty";
  }
  return [base, tone].filter(Boolean).join(" ");
}

export function statusClass(status: string): string {
  if (status === "??" || status === "A") return "pill status-added";
  if (status === "D") return "pill status-deleted";
  if (status === "M" || status === "R" || status === "C") return "pill status-modified";
  return "pill";
}

export function statusLetter(status: string): string {
  if (status === "??") return "U";
  return status.slice(0, 1);
}

export interface CommitGraphEdge {
  fromLane: number;
  toLane: number;
  kind: "through" | "top-in" | "bottom-out";
  lane: number;
}

export interface CommitGraphRow {
  commit: GitCommitSummary;
  lane: number;
  edges: CommitGraphEdge[];
}

export interface CommitGraphLayout {
  laneCount: number;
  rows: CommitGraphRow[];
}

/**
 * Assigns vertical lane columns and edge segments for a topologically ordered
 * commit list (newest first) so multi-parent merges and sibling branches render
 * cleanly as an SVG DAG.
 */
export function computeCommitGraph(commits: GitCommitSummary[]): CommitGraphLayout {
  const lanes: Array<string | null> = [];
  const rows: CommitGraphRow[] = [];
  let maxLanes = 1;

  const findOrAllocLane = (commitId: string, startAfter = -1): number => {
    for (let i = startAfter + 1; i < lanes.length; i++) {
      if (lanes[i] === commitId) {
        return i;
      }
    }
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] === null) {
        lanes[i] = commitId;
        return i;
      }
    }
    lanes.push(commitId);
    return lanes.length - 1;
  };

  for (const commit of commits) {
    const edges: CommitGraphEdge[] = [];

    // Locate all lanes currently waiting on this commit
    const matching: number[] = [];
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] === commit.commitId) {
        matching.push(i);
      }
    }

    let lane: number;
    if (matching.length > 0) {
      lane = matching[0]!;
      // Any other lanes waiting on this commit merge into `lane` from above
      for (let i = 1; i < matching.length; i++) {
        const extra = matching[i]!;
        edges.push({ fromLane: extra, toLane: lane, kind: "top-in", lane: extra });
        lanes[extra] = null;
      }
      edges.push({ fromLane: lane, toLane: lane, kind: "top-in", lane });
    } else {
      lane = findOrAllocLane(commit.commitId);
    }

    // Draw pass-through edges for all other occupied lanes
    for (let i = 0; i < lanes.length; i++) {
      if (i !== lane && lanes[i] !== null) {
        edges.push({ fromLane: i, toLane: i, kind: "through", lane: i });
      }
    }

    // Reserve `lane` temporarily so secondary parents don't steal it before we finish
    lanes[lane] = null;

    if (commit.parentIds.length > 0) {
      const firstParent = commit.parentIds[0]!;
      const existingFirst = lanes.indexOf(firstParent);
      if (existingFirst !== -1) {
        edges.push({ fromLane: lane, toLane: existingFirst, kind: "bottom-out", lane: existingFirst });
      } else {
        lanes[lane] = firstParent;
        edges.push({ fromLane: lane, toLane: lane, kind: "bottom-out", lane });
      }

      for (let p = 1; p < commit.parentIds.length; p++) {
        const parentId = commit.parentIds[p]!;
        const pLane = findOrAllocLane(parentId);
        edges.push({ fromLane: lane, toLane: pLane, kind: "bottom-out", lane: pLane });
      }
    }

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
      lanes.pop();
    }
    maxLanes = Math.max(maxLanes, lane + 1, lanes.length);
    for (const e of edges) {
      maxLanes = Math.max(maxLanes, e.fromLane + 1, e.toLane + 1);
    }

    rows.push({ commit, lane, edges });
  }

  return { laneCount: maxLanes, rows };
}
