import type {
  DiffLineKind,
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
