import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildUntrackedSideBySide,
  parseUnifiedDiffToSideBySide,
  type GitFileDiff,
  type GitFileEntry,
  type GitFileSection,
  type GitRepoSummary,
} from "@lagrange/shared";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "target",
  "dist",
  "build",
  "out",
  ".next",
  ".turbo",
  "Binaries",
  "Intermediate",
  "DerivedDataCache",
  "Saved",
  "__pycache__",
]);

const MAX_UNTRACKED_BYTES = 1024 * 1024; // 1 MiB cap for untracked file preview

function normKey(p: string): string {
  return path.resolve(p).toLowerCase();
}

const GIT_TIMEOUT_MS = 12_000;

function runGit(repoPath: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn("git", ["--no-optional-locks", "-C", repoPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
      },
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const finish = (code: number, stderrExtra = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8") + stderrExtra,
      });
    };
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // Ignore kill error
      }
      finish(124, "git command timed out");
    }, GIT_TIMEOUT_MS);

    proc.stdout.on("data", (d: Buffer) => outChunks.push(d));
    proc.stderr.on("data", (d: Buffer) => errChunks.push(d));
    proc.on("error", (err) => finish(1, err.message));
    proc.on("close", (code) => finish(code ?? 1));
  });
}

export interface DiscoveredRepo {
  absPath: string;
  relPath: string;
  isSubmodule: boolean;
}

export async function discoverGitRepos(workspacePath: string, maxDepth = 3): Promise<DiscoveredRepo[]> {
  const root = path.resolve(workspacePath);
  if (!existsSync(root)) return [];
  // Never recursively walk the entire user home directory ("General" pseudo-workspace)
  if (normKey(root) === normKey(os.homedir())) return [];

  const found = new Map<string, DiscoveredRepo>();

  const register = (absPath: string, isSubmodule: boolean) => {
    const resolved = path.resolve(absPath);
    const key = normKey(resolved);
    const existing = found.get(key);
    if (existing) {
      if (isSubmodule) existing.isSubmodule = true;
      return;
    }
    const rel = path.relative(root, resolved).replace(/\\/g, "/") || ".";
    found.set(key, { absPath: resolved, relPath: rel, isSubmodule });
  };

  const walk = (dir: string, depth: number) => {
    const gitMarker = path.join(dir, ".git");
    if (existsSync(gitMarker)) {
      let isSub = false;
      try {
        isSub = statSync(gitMarker).isFile();
      } catch {
        isSub = false;
      }
      register(dir, isSub);
    }
    if (depth >= maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };

  walk(root, 0);

  // Also expand all nested submodules recursively for every discovered repo,
  // regardless of depth (e.g. submodules nested >3 layers deep).
  const initialRepos = [...found.values()];
  await Promise.all(
    initialRepos.map(async (repo) => {
      const res = await runGit(repo.absPath, ["submodule", "status", "--recursive"]);
      if (res.code !== 0 || !res.stdout.trim()) return;
      for (const rawLine of res.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        // Format: [+-U ]<sha> <path> (<describe>)
        const match = /^[+\-U ]?[0-9a-f]{40}\s+(.+?)(?:\s+\(.+\))?$/.exec(line);
        if (!match?.[1]) continue;
        const subAbs = path.resolve(repo.absPath, match[1]);
        if (existsSync(subAbs)) {
          register(subAbs, true);
        }
      }
    }),
  );

  return [...found.values()];
}

function parsePorcelainZ(
  raw: string,
  repoPath: string,
  touchedSet: Set<string>,
): GitFileEntry[] {
  const entries: GitFileEntry[] = [];
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0]!;
    const y = token[1]!;
    const filePath = token.slice(3);
    let oldPath: string | undefined;

    if (x === "R" || x === "C" || y === "R" || y === "C") {
      oldPath = tokens[++i];
    }

    const absPath = path.resolve(repoPath, filePath);
    const touchedBySession = touchedSet.has(normKey(absPath));

    if (x === "?" && y === "?") {
      entries.push({
        path: filePath,
        absPath,
        status: "??",
        section: "untracked",
        touchedBySession,
      });
      continue;
    }

    if (x !== " " && x !== "?") {
      entries.push({
        path: filePath,
        absPath,
        status: x,
        section: "staged",
        oldPath,
        touchedBySession,
      });
    }

    if (y !== " " && y !== "?") {
      entries.push({
        path: filePath,
        absPath,
        status: y,
        section: "unstaged",
        oldPath,
        touchedBySession,
      });
    }
  }
  return entries;
}

export async function getWorkspaceGitRepos(
  workspacePath: string,
  touchedFiles: string[] = [],
  maxDepth = 3,
): Promise<GitRepoSummary[]> {
  const discovered = await discoverGitRepos(workspacePath, maxDepth);
  const touchedSet = new Set(touchedFiles.map((p) => normKey(p)));

  const summaries = await Promise.all(
    discovered.map(async (repo): Promise<GitRepoSummary> => {
      const [branchRes, statusRes] = await Promise.all([
        runGit(repo.absPath, ["rev-parse", "--abbrev-ref", "HEAD"]),
        runGit(repo.absPath, ["status", "--porcelain=v1", "-z", "-uall"]),
      ]);
      const branch = branchRes.code === 0 ? branchRes.stdout.trim() : "HEAD";
      const files =
        statusRes.code === 0 ? parsePorcelainZ(statusRes.stdout, repo.absPath, touchedSet) : [];

      const uniqueFiles = new Set(files.map((f) => f.path)).size;
      return {
        id: normKey(repo.absPath),
        name: path.basename(repo.absPath),
        relPath: repo.relPath,
        absPath: repo.absPath,
        branch,
        isSubmodule: repo.isSubmodule,
        isDirty: files.length > 0,
        changedCount: uniqueFiles,
        files,
      };
    }),
  );

  // Pin dirty repos at top, then root repo, then alphabetical by relPath.
  summaries.sort((a, b) => {
    if (a.isDirty !== b.isDirty) return a.isDirty ? -1 : 1;
    if (a.relPath === "." && b.relPath !== ".") return -1;
    if (b.relPath === "." && a.relPath !== ".") return 1;
    return a.relPath.localeCompare(b.relPath);
  });

  return summaries;
}

export async function getGitFileDiff(
  repoPath: string,
  filePath: string,
  section: GitFileSection = "unstaged",
): Promise<GitFileDiff> {
  const absRepo = path.resolve(repoPath);
  const absFile = path.resolve(absRepo, filePath);
  const base: GitFileDiff = {
    repoPath: absRepo,
    filePath,
    absPath: absFile,
    isBinary: false,
    isUntracked: section === "untracked",
    additions: 0,
    deletions: 0,
    hunks: [],
  };

  if (section === "untracked") {
    try {
      if (statSync(absFile).isDirectory()) return base;
    } catch {
      return base;
    }
    const file = Bun.file(absFile);
    if (file.size > MAX_UNTRACKED_BYTES) {
      return { ...base, isBinary: true };
    }
    const parsed = buildUntrackedSideBySide(await file.text());
    return { ...base, ...parsed };
  }

  const args =
    section === "staged"
      ? ["diff", "--cached", "--no-color", "-U3", "--", filePath]
      : ["diff", "--no-color", "-U3", "--", filePath];
  const res = await runGit(absRepo, args);
  const parsed = parseUnifiedDiffToSideBySide(res.stdout);
  return { ...base, ...parsed };
}
