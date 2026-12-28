import type { SideBySideCell, SideBySideHunk, SideBySideRow } from "./protocol";

const EMPTY_CELL: SideBySideCell = { num: null, text: "", kind: "empty" };
const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

export const MAX_DIFF_LINES = 5000;

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tif", ".tiff", ".psd", ".tga", ".exr", ".hdr", ".dds",
  ".mp3", ".wav", ".ogg", ".flac", ".mp4", ".mov", ".avi", ".webm", ".mkv",
  ".uasset", ".umap", ".ubulk", ".uexp", ".upk", ".stl", ".fbx", ".glb", ".blend", ".step", ".stp", ".3mf",
  ".zip", ".tar", ".gz", ".7z", ".rar", ".pdf", ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".exe", ".dll", ".so", ".dylib", ".lib", ".a", ".pdb", ".bin", ".dat",
  ".sqlite", ".sqlite3", ".db", ".wasm", ".apk", ".aab", ".jar", ".class", ".pyc",
]);

export function isLikelyBinaryPath(filePath: string): boolean {
  const dot = filePath.lastIndexOf(".");
  if (dot === -1) {
    return false;
  }
  return BINARY_EXTENSIONS.has(filePath.slice(dot).toLowerCase());
}

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
};

export function getImageMimeType(filePath: string): string | null {
  const dot = filePath.lastIndexOf(".");
  if (dot === -1) {
    return null;
  }
  return IMAGE_MIME_TYPES[filePath.slice(dot).toLowerCase()] ?? null;
}

export function isImagePath(filePath: string): boolean {
  return getImageMimeType(filePath) !== null;
}

export interface ParsedDiff {
  hunks: SideBySideHunk[];
  additions: number;
  deletions: number;
  isBinary: boolean;
  isTooLarge?: boolean;
  totalLines?: number;
}

export function parseUnifiedDiffToSideBySide(
  raw: string,
  maxLines = MAX_DIFF_LINES,
): ParsedDiff {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (
    normalized.includes("\0") ||
    /^Binary files .+ differ$/m.test(normalized) ||
    /^GIT binary patch$/m.test(normalized)
  ) {
    return { hunks: [], additions: 0, deletions: 0, isBinary: true };
  }

  const lines = normalized.split("\n");
  const hunks: SideBySideHunk[] = [];
  let additions = 0;
  let deletions = 0;

  let current: SideBySideHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let pendingDels: SideBySideCell[] = [];
  let pendingAdds: SideBySideCell[] = [];

  const flushPending = () => {
    if (!current || (pendingDels.length === 0 && pendingAdds.length === 0)) return;
    const count = Math.max(pendingDels.length, pendingAdds.length);
    for (let i = 0; i < count; i++) {
      current.rows.push({
        left: pendingDels[i] ?? EMPTY_CELL,
        right: pendingAdds[i] ?? EMPTY_CELL,
      });
    }
    pendingDels = [];
    pendingAdds = [];
  };

  for (const line of lines) {
    const match = HUNK_RE.exec(line);
    if (match) {
      flushPending();
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      current = {
        header: line,
        oldStart: oldLine,
        newStart: newLine,
        rows: [],
      };
      hunks.push(current);
      continue;
    }

    if (!current) continue;
    if (line.startsWith("\\ No newline at end of file")) continue;
    if (line.startsWith("diff --git ")) {
      flushPending();
      current = null;
      continue;
    }

    const prefix = line[0];
    const text = line.slice(1);
    if (prefix === "-") {
      pendingDels.push({ num: oldLine++, text, kind: "del" });
      deletions++;
    } else if (prefix === "+") {
      pendingAdds.push({ num: newLine++, text, kind: "add" });
      additions++;
    } else if (prefix === " ") {
      flushPending();
      current.rows.push({
        left: { num: oldLine++, text, kind: "context" },
        right: { num: newLine++, text, kind: "context" },
      });
    }
  }

  flushPending();
  const totalLines = hunks.reduce((sum, h) => sum + h.rows.length, 0);
  if (totalLines > maxLines) {
    return {
      hunks: [],
      additions,
      deletions,
      isBinary: false,
      isTooLarge: true,
      totalLines,
    };
  }
  return { hunks, additions, deletions, isBinary: false, totalLines };
}

export function buildUntrackedSideBySide(
  content: string,
  maxLines = MAX_DIFF_LINES,
): ParsedDiff {
  if (content.includes("\0")) {
    return { hunks: [], additions: 0, deletions: 0, isBinary: true };
  }
  const normalized = content.replace(/\r\n/g, "\n");
  const rawLines = normalized.length === 0 ? [] : normalized.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  if (rawLines.length > maxLines) {
    return {
      hunks: [],
      additions: rawLines.length,
      deletions: 0,
      isBinary: false,
      isTooLarge: true,
      totalLines: rawLines.length,
    };
  }
  const rows: SideBySideRow[] = rawLines.map((text, idx) => ({
    left: EMPTY_CELL,
    right: { num: idx + 1, text, kind: "add" },
  }));
  const hunks: SideBySideHunk[] =
    rows.length === 0
      ? []
      : [
          {
            header: `@@ -0,0 +1,${rows.length} @@ (new file)`,
            oldStart: 0,
            newStart: 1,
            rows,
          },
        ];
  return { hunks, additions: rows.length, deletions: 0, isBinary: false, totalLines: rows.length };
}
