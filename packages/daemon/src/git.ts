import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import {
  buildUntrackedSideBySide,
  getImageMimeType,
  isLikelyBinaryPath,
  parseUnifiedDiffToSideBySide,
  type GitCommitSummary,
  type GitFileDiff,
  type GitFileEntry,
  type GitFileSection,
  type GitRepoSummary,
  type VcsKind,
  type WorkspaceVcsStatus,
  type WorkspaceWorktree,
} from "@lagrange/shared";
import { runProcess, runProcessBuffer, type ProcessResult } from "./proc";
import { geminiPath, isHomeDir, pathKey } from "./utils";

const SKIP_DIRS = new Set([
  ".git",
  ".jj",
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
const MAX_IMAGE_DIFF_BYTES = 15 * 1024 * 1024; // 15 MiB cap for image diff blobs
const VCS_TIMEOUT_MS = 12_000;

function hasMarker(dir: string, marker: ".git" | ".jj"): boolean {
  return existsSync(path.join(dir, marker));
}

function splitNonEmptyLines(raw: string): Set<string> {
  return new Set(
    raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function makeFileEntry(
  repoPath: string,
  filePath: string,
  status: string,
  section: GitFileSection,
  touchedSet: Set<string>,
  oldPath?: string,
): GitFileEntry {
  const absPath = path.resolve(repoPath, filePath);
  return {
    path: filePath,
    absPath,
    status,
    section,
    ...(oldPath !== undefined ? { oldPath } : {}),
    touchedBySession: touchedSet.has(pathKey(absPath)),
  };
}

function runGit(repoPath: string, args: string[]): Promise<ProcessResult> {
  return runProcess("git", ["--no-optional-locks", "-C", repoPath, ...args], {
    label: "git",
    timeoutMs: VCS_TIMEOUT_MS,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    },
  });
}

function runJj(repoPath: string, args: string[]): Promise<ProcessResult> {
  return runProcess("jj", ["--no-pager", "--color=never", "-R", repoPath, ...args], {
    cwd: repoPath,
    label: "jj",
    timeoutMs: VCS_TIMEOUT_MS,
    env: {
      ...process.env,
      PAGER: "cat",
    },
  });
}

export interface DiscoveredRepo {
  absPath: string;
  relPath: string;
  vcs: VcsKind;
  isSubmodule: boolean;
}

const discoveredReposCache = new Map<string, DiscoveredRepo[]>();

export function invalidateRepoDiscoveryCache(workspacePath?: string | string[]): void {
  if (!workspacePath) {
    discoveredReposCache.clear();
    return;
  }
  const paths = Array.isArray(workspacePath) ? workspacePath : [workspacePath];
  const prefixes = paths.map((p) => `${pathKey(p)}::`);
  for (const key of discoveredReposCache.keys()) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      discoveredReposCache.delete(key);
    }
  }
}

export async function discoverGitRepos(
  workspacePath: string,
  maxDepth = 3,
  forceRefresh = false,
): Promise<DiscoveredRepo[]> {
  const root = path.resolve(workspacePath);
  if (!existsSync(root)) {
    return [];
  }
  // Never recursively walk the entire user home directory ("General" pseudo-workspace)
  if (isHomeDir(root)) {
    return [];
  }

  const cacheKey = `${pathKey(root)}::${maxDepth}`;
  if (!forceRefresh) {
    const cached = discoveredReposCache.get(cacheKey);
    if (cached) {
      return cached;
    }
  }

  const found = new Map<string, DiscoveredRepo>();
  const gitSubmoduleRoots: string[] = [];

  const register = (absPath: string, vcs: VcsKind, isSubmodule: boolean) => {
    const resolved = path.resolve(absPath);
    const key = pathKey(resolved);
    const existing = found.get(key);
    if (existing) {
      if (isSubmodule) {
        existing.isSubmodule = true;
      }
      if (vcs === "jj") {
        existing.vcs = "jj";
      }
      return;
    }
    const rel = path.relative(root, resolved).replace(/\\/g, "/") || ".";
    found.set(key, { absPath: resolved, relPath: rel, vcs, isSubmodule });
  };

  const walk = (dir: string, depth: number) => {
    const jjMarker = path.join(dir, ".jj");
    const gitMarker = path.join(dir, ".git");
    const hasJj = existsSync(jjMarker);
    const hasGit = existsSync(gitMarker);

    if (hasJj) {
      register(dir, "jj", false);
      if (hasGit) {
        gitSubmoduleRoots.push(path.resolve(dir));
      }
      return;
    } else if (hasGit) {
      let isSub = false;
      if (depth > 0) {
        try {
          isSub = statSync(gitMarker).isFile();
        } catch {
          isSub = false;
        }
      }
      register(dir, "git", isSub);
      gitSubmoduleRoots.push(path.resolve(dir));
      return;
    }

    if (depth >= maxDepth) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) {
        continue;
      }
      walk(path.join(dir, entry.name), depth + 1);
    }
  };

  walk(root, 0);

  // Also expand all nested submodules recursively for every discovered git/colocated repo
  // that actually declares submodules (skip spawning git when .gitmodules is absent).
  await Promise.all(
    gitSubmoduleRoots
      .filter((repoAbsPath) => existsSync(path.join(repoAbsPath, ".gitmodules")))
      .map(async (repoAbsPath) => {
      const res = await runGit(repoAbsPath, ["submodule", "status", "--recursive"]);
      if (res.code !== 0 || !res.stdout.trim()) {
        return;
      }
      for (const rawLine of res.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) {
          continue;
        }
        // Format: [+-U ]<sha> <path> (<describe>)
        const match = /^[+\-U ]?[0-9a-f]{40}\s+(.+?)(?:\s+\(.+\))?$/.exec(line);
        if (!match?.[1]) {
          continue;
        }
        const subAbs = path.resolve(repoAbsPath, match[1]);
        const subHasJj = hasMarker(subAbs, ".jj");
        const subHasGit = hasMarker(subAbs, ".git");
        if (subHasJj || subHasGit) {
          register(subAbs, subHasJj ? "jj" : "git", true);
        }
      }
    }),
  );

  const result = [...found.values()];
  discoveredReposCache.set(cacheKey, result);
  return result;
}

function parsePorcelainBranch(header: string): string {
  const rest = header.slice(3).trim();
  if (!rest || rest.startsWith("HEAD (")) {
    return "HEAD";
  }
  const noCommits = /^No commits yet on (.+)$/.exec(rest);
  if (noCommits?.[1]) {
    return noCommits[1].trim();
  }
  const dotsIdx = rest.indexOf("...");
  return (dotsIdx !== -1 ? rest.slice(0, dotsIdx) : rest).trim() || "HEAD";
}

function parsePorcelainStatusZ(
  raw: string,
  repoPath: string,
  touchedSet: Set<string>,
): { branch: string; files: GitFileEntry[] } {
  const entries: GitFileEntry[] = [];
  let branch = "HEAD";
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) {
      continue;
    }
    if (token.startsWith("## ")) {
      branch = parsePorcelainBranch(token);
      continue;
    }
    if (token.length < 4) {
      continue;
    }
    const x = token[0]!;
    const y = token[1]!;
    const filePath = token.slice(3);
    let oldPath: string | undefined;

    if (x === "R" || x === "C" || y === "R" || y === "C") {
      oldPath = tokens[++i];
    }

    if (x === "?" && y === "?") {
      entries.push(makeFileEntry(repoPath, filePath, "??", "untracked", touchedSet));
      continue;
    }

    if (x !== " " && x !== "?") {
      entries.push(makeFileEntry(repoPath, filePath, x, "staged", touchedSet, oldPath));
    }

    if (y !== " " && y !== "?") {
      entries.push(makeFileEntry(repoPath, filePath, y, "unstaged", touchedSet, oldPath));
    }
  }
  return { branch, files: entries };
}

function parseJjRenamePath(rawPath: string): { path: string; oldPath?: string } {
  const normalized = rawPath.replace(/\\/g, "/").trim();
  const braceMatch = /^(.*)\{(.*?) => (.*?)\}(.*)$/.exec(normalized);
  if (braceMatch) {
    const prefix = braceMatch[1] ?? "";
    const oldPart = braceMatch[2] ?? "";
    const newPart = braceMatch[3] ?? "";
    const suffix = braceMatch[4] ?? "";
    return {
      oldPath: (prefix + oldPart + suffix).replace(/\/+/g, "/"),
      path: (prefix + newPart + suffix).replace(/\/+/g, "/"),
    };
  }
  const arrowIdx = normalized.indexOf(" => ");
  if (arrowIdx !== -1) {
    return {
      oldPath: normalized.slice(0, arrowIdx).trim(),
      path: normalized.slice(arrowIdx + 4).trim(),
    };
  }
  return { path: normalized };
}

export function parseJjSummary(
  raw: string,
  repoPath: string,
  touchedSet: Set<string>,
): GitFileEntry[] {
  const entries: GitFileEntry[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const match = /^([MADRC])\s+(.+)$/.exec(rawLine.trim());
    if (!match) {
      continue;
    }
    const status = match[1]!;
    const rest = match[2]!;
    const parsed =
      status === "R" || status === "C"
        ? parseJjRenamePath(rest)
        : { path: rest.replace(/\\/g, "/").trim() };
    entries.push(
      makeFileEntry(repoPath, parsed.path, status, "working", touchedSet, parsed.oldPath),
    );
  }
  return entries;
}

export function formatJjFileset(filePath: string): string {
  const escaped = filePath.replace(/\\/g, "/").replace(/"/g, '\\"');
  return `root-file:"${escaped}"`;
}

function parseNameStatusZ(
  raw: string,
  repoPath: string,
  touchedSet: Set<string>,
): GitFileEntry[] {
  const entries: GitFileEntry[] = [];
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i];
    if (!code) {
      continue;
    }
    const status = code[0]!;
    let filePath: string | undefined;
    let oldPath: string | undefined;
    if (status === "R" || status === "C") {
      oldPath = tokens[++i];
      filePath = tokens[++i];
    } else {
      filePath = tokens[++i];
    }
    if (!filePath) {
      continue;
    }
    entries.push(makeFileEntry(repoPath, filePath, status, "branch", touchedSet, oldPath));
  }
  return entries;
}

function parseUntrackedZ(
  raw: string,
  repoPath: string,
  touchedSet: Set<string>,
): GitFileEntry[] {
  const entries: GitFileEntry[] = [];
  for (const filePath of raw.split("\0")) {
    if (!filePath) {
      continue;
    }
    entries.push(makeFileEntry(repoPath, filePath, "??", "untracked", touchedSet));
  }
  return entries;
}

const DEFAULT_BASE_BRANCHES = ["main", "master"];

async function resolveGitBaseBranch(
  repoPath: string,
  currentBranch: string,
): Promise<{ baseBranch: string; baseRev: string } | null> {
  if (!currentBranch || currentBranch === "HEAD" || currentBranch === "main" || currentBranch === "master") {
    return null;
  }
  const refsRes = await runGit(repoPath, [
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads/main",
    "refs/heads/master",
  ]);
  if (refsRes.code !== 0) {
    return null;
  }
  const available = splitNonEmptyLines(refsRes.stdout);
  const baseBranch = DEFAULT_BASE_BRANCHES.find((b) => available.has(b));
  if (!baseBranch) {
    return null;
  }
  const mbRes = await runGit(repoPath, ["merge-base", baseBranch, "HEAD"]);
  const baseRev = mbRes.code === 0 ? mbRes.stdout.trim() : "";
  if (!baseRev) {
    return null;
  }
  return { baseBranch, baseRev };
}

async function findJjBaseBranch(
  repoPath: string,
): Promise<{ baseBranch: string | null; error?: string }> {
  const bmRes = await runJj(repoPath, [
    "bookmark",
    "list",
    "--ignore-working-copy",
    "-T",
    'if(!remote, name ++ "\\n")',
  ]);
  if (bmRes.code !== 0) {
    return { baseBranch: null, error: bmRes.stderr.trim() || "Failed to list jj bookmarks" };
  }
  const bookmarks = splitNonEmptyLines(bmRes.stdout);
  return { baseBranch: DEFAULT_BASE_BRANCHES.find((b) => bookmarks.has(b)) ?? null };
}

async function resolveJjBaseBranch(
  repoPath: string,
  parentRev: string,
): Promise<{ baseBranch: string; baseRev: string } | null> {
  const { baseBranch } = await findJjBaseBranch(repoPath);
  if (!baseBranch) {
    return null;
  }
  const forkRes = await runJj(repoPath, [
    "log",
    "--ignore-working-copy",
    "--no-graph",
    "-r",
    `fork_point(${baseBranch} | @)`,
    "-T",
    'commit_id ++ "\\n"',
  ]);
  const baseRev = forkRes.code === 0 ? forkRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "" : "";
  if (!baseRev || /^0+$/.test(baseRev) || baseRev === parentRev) {
    return null;
  }
  return { baseBranch, baseRev };
}

export function parseJjLogOutput(raw: string): GitCommitSummary[] {
  const commits: GitCommitSummary[] = [];
  for (const record of raw.split("\x1e")) {
    const trimmed = record.replace(/^\r?\n/, "");
    if (!trimmed) {
      continue;
    }
    const fields = trimmed.split("\x1f");
    if (fields.length < 10) {
      continue;
    }
    const [
      changeId = "",
      commitId = "",
      description = "",
      author = "",
      timestamp = "",
      bookmarksRaw = "",
      isWorkingCopyRaw = "",
      isEmptyRaw = "",
      isMutableRaw = "",
      parentsRaw = "",
      hasConflictRaw = "",
      workingCopiesRaw = "",
    ] = fields;
    if (!commitId.trim()) {
      continue;
    }
    const hasConflict = hasConflictRaw.trim() === "true";
    const workingCopies = workingCopiesRaw
      .split(",")
      .map((w) => w.trim())
      .filter((w) => w && w !== "default");
    commits.push({
      changeId: changeId.trim(),
      commitId: commitId.trim(),
      description: description.trim(),
      author: author.trim(),
      timestamp: timestamp.trim(),
      bookmarks: bookmarksRaw
        .split(",")
        .map((b) => b.trim())
        .filter(Boolean),
      isWorkingCopy: isWorkingCopyRaw.trim() === "true",
      isEmpty: isEmptyRaw.trim() === "true",
      isMutable: isMutableRaw.trim() === "true",
      parentIds: parentsRaw
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean),
      ...(hasConflict ? { hasConflict: true } : {}),
      ...(workingCopies.length > 0 ? { workingCopies } : {}),
    });
  }
  return commits;
}

export async function getRepoLog(
  repoPath: string,
  options?: { scope?: "stack" | "history"; limit?: number; offset?: number },
): Promise<{ vcs: VcsKind; commits: GitCommitSummary[]; hasMore: boolean }> {
  const absRepo = path.resolve(repoPath);
  if (!hasMarker(absRepo, ".jj")) {
    return { vcs: "git", commits: [], hasMore: false };
  }
  const scope = options?.scope ?? "stack";
  const limit = Math.max(1, Math.min(200, options?.limit ?? 40));
  const offset = Math.max(0, options?.offset ?? 0);
  const revset = scope === "history" ? "all()" : "ancestors(mutable(), 2)";
  const fetchLimit = offset + limit + 1;
  const template =
    'change_id.shortest(8) ++ "\\x1f" ++ commit_id ++ "\\x1f" ++ description.first_line() ++ "\\x1f" ++ author.name() ++ "\\x1f" ++ committer.timestamp() ++ "\\x1f" ++ local_bookmarks.map(|b| b.name()).join(",") ++ "\\x1f" ++ current_working_copy ++ "\\x1f" ++ empty ++ "\\x1f" ++ !immutable ++ "\\x1f" ++ parents.map(|p| p.commit_id()).join(",") ++ "\\x1f" ++ conflict ++ "\\x1f" ++ working_copies.map(|w| w.name()).join(",") ++ "\\x1e"';
  const res = await runJj(absRepo, [
    "log",
    "--ignore-working-copy",
    "--no-graph",
    "-r",
    revset,
    "--limit",
    String(fetchLimit),
    "-T",
    template,
  ]);
  if (res.code !== 0) {
    return { vcs: "jj", commits: [], hasMore: false };
  }
  const all = parseJjLogOutput(res.stdout);
  const commits = all.slice(offset, offset + limit);
  const hasMore = all.length > offset + limit;
  return { vcs: "jj", commits, hasMore };
}

function buildRepoSummary(
  repo: DiscoveredRepo,
  vcs: VcsKind,
  branch: string,
  baseInfo: { baseBranch: string; baseRev: string } | null,
  files: GitFileEntry[],
  rev?: string,
): GitRepoSummary {
  return {
    id: pathKey(repo.absPath),
    name: path.basename(repo.absPath),
    relPath: repo.relPath,
    absPath: repo.absPath,
    vcs,
    branch,
    ...(baseInfo ? { baseBranch: baseInfo.baseBranch, baseRev: baseInfo.baseRev } : {}),
    ...(rev ? { rev } : {}),
    isSubmodule: repo.isSubmodule,
    isDirty: files.length > 0,
    changedCount: new Set(files.map((f) => f.path)).size,
    files,
  };
}

async function getGitRepoSummary(
  repo: DiscoveredRepo,
  touchedSet: Set<string>,
  uncommittedOnly = false,
): Promise<GitRepoSummary> {
  const statusRes = await runGit(repo.absPath, ["status", "--porcelain=v1", "--branch", "-z", "-uall"]);
  const parsed =
    statusRes.code === 0
      ? parsePorcelainStatusZ(statusRes.stdout, repo.absPath, touchedSet)
      : { branch: "HEAD", files: [] };
  const { branch } = parsed;
  const baseInfo = uncommittedOnly ? null : await resolveGitBaseBranch(repo.absPath, branch);

  let files = parsed.files;
  if (baseInfo) {
    const [diffRes, untrackedRes] = await Promise.all([
      runGit(repo.absPath, ["diff", "--name-status", "-z", baseInfo.baseRev]),
      runGit(repo.absPath, ["ls-files", "--others", "--exclude-standard", "-z"]),
    ]);
    const tracked =
      diffRes.code === 0 ? parseNameStatusZ(diffRes.stdout, repo.absPath, touchedSet) : [];
    const trackedPaths = new Set(tracked.map((f) => f.path));
    const untracked =
      untrackedRes.code === 0
        ? parseUntrackedZ(untrackedRes.stdout, repo.absPath, touchedSet).filter(
            (f) => !trackedPaths.has(f.path),
          )
        : [];
    files = [...tracked, ...untracked];
  }

  return buildRepoSummary(repo, "git", branch, baseInfo, files);
}

async function getJjRepoSummary(
  repo: DiscoveredRepo,
  touchedSet: Set<string>,
  uncommittedOnly = false,
  rev?: string,
): Promise<GitRepoSummary> {
  if (rev) {
    const [summaryRes, metaRes] = await Promise.all([
      runJj(repo.absPath, ["diff", "--summary", "--ignore-working-copy", "-r", rev]),
      runJj(repo.absPath, [
        "log",
        "--ignore-working-copy",
        "--no-graph",
        "-r",
        rev,
        "-T",
        'separate(" ", bookmarks, change_id.shortest(8)) ++ "\\n"',
      ]),
    ]);
    if (summaryRes.notFound && hasMarker(repo.absPath, ".git")) {
      return getGitRepoSummary(repo, touchedSet, uncommittedOnly);
    }
    const label = metaRes.code === 0 ? metaRes.stdout.trim() || rev.slice(0, 8) : rev.slice(0, 8);
    const files =
      summaryRes.code === 0 ? parseJjSummary(summaryRes.stdout, repo.absPath, touchedSet) : [];
    return buildRepoSummary(repo, "jj", label, null, files, rev);
  }

  // Run diff --summary (snapshots working copy) and log --ignore-working-copy in parallel
  // since --ignore-working-copy doesn't lock the working copy and @/@- metadata doesn't depend on the snapshot.
  const [workingRes, logRes] = await Promise.all([
    runJj(repo.absPath, ["diff", "--summary"]),
    runJj(repo.absPath, [
      "log",
      "-r",
      "@ | @-",
      "--no-graph",
      "--ignore-working-copy",
      "-T",
      'if(current_working_copy, "@\\t" ++ separate(" ", bookmarks, change_id.shortest(8)), "@-\\t" ++ commit_id ++ "\\t" ++ local_bookmarks.map(|b| b.name()).join(",")) ++ "\\n"',
    ]),
  ]);
  if (workingRes.notFound && hasMarker(repo.absPath, ".git")) {
    return getGitRepoSummary(repo, touchedSet, uncommittedOnly);
  }

  let branch = "@";
  let parentRev = "";
  let parentOnDefaultBase = false;
  if (logRes.code === 0) {
    for (const line of logRes.stdout.split(/\r?\n/)) {
      if (line.startsWith("@\t")) {
        const label = line.slice(2).trim();
        if (label) {
          branch = label;
        }
      } else if (line.startsWith("@-\t")) {
        const [, commitId = "", bms = ""] = line.split("\t");
        parentRev = commitId.trim();
        const parentBookmarks = new Set(
          bms
            .split(",")
            .map((b) => b.trim())
            .filter(Boolean),
        );
        if (DEFAULT_BASE_BRANCHES.some((b) => parentBookmarks.has(b))) {
          parentOnDefaultBase = true;
        }
      }
    }
  }

  const baseInfo =
    uncommittedOnly || parentOnDefaultBase
      ? null
      : await resolveJjBaseBranch(repo.absPath, parentRev);

  const summaryRes = baseInfo
    ? await runJj(repo.absPath, [
        "diff",
        "--summary",
        "--ignore-working-copy",
        "--from",
        baseInfo.baseRev,
        "--to",
        "@",
      ])
    : workingRes;
  const files =
    summaryRes.code === 0 ? parseJjSummary(summaryRes.stdout, repo.absPath, touchedSet) : [];

  return buildRepoSummary(repo, "jj", branch, baseInfo, files);
}

async function discoverAcrossRoots(
  workspacePath: string | string[],
  maxDepth: number,
  forceRefresh = false,
): Promise<{ primaryRoot: string; repos: DiscoveredRepo[] }> {
  const rawRoots = Array.isArray(workspacePath) ? workspacePath : [workspacePath];
  const uniqueRoots: string[] = [];
  const seenRoots = new Set<string>();
  for (const raw of rawRoots) {
    const resolved = path.resolve(raw);
    const key = pathKey(resolved);
    if (!seenRoots.has(key)) {
      seenRoots.add(key);
      uniqueRoots.push(resolved);
    }
  }
  const primaryRoot = uniqueRoots[0] ?? path.resolve(".");
  const lists = await Promise.all(
    uniqueRoots.map((root) => discoverGitRepos(root, maxDepth, forceRefresh)),
  );
  const byRepo = new Map<string, DiscoveredRepo>();
  for (const list of lists) {
    for (const repo of list) {
      const key = pathKey(repo.absPath);
      if (!byRepo.has(key)) {
        byRepo.set(key, repo);
      }
    }
  }
  return { primaryRoot, repos: [...byRepo.values()] };
}

export async function getWorkspaceGitRepos(
  workspacePath: string | string[],
  touchedFiles: string[] = [],
  maxDepth = 3,
  forceRefresh = false,
  uncommittedOnly = false,
  rev?: string,
): Promise<GitRepoSummary[]> {
  const { primaryRoot, repos: discovered } = await discoverAcrossRoots(
    workspacePath,
    maxDepth,
    forceRefresh,
  );
  const primaryKey = pathKey(primaryRoot);
  const touchedSet = new Set(touchedFiles.map((p) => pathKey(p)));

  const summaries = await Promise.all(
    discovered.map((repo) =>
      repo.vcs === "jj"
        ? getJjRepoSummary(repo, touchedSet, uncommittedOnly, rev)
        : getGitRepoSummary(repo, touchedSet, uncommittedOnly),
    ),
  );

  // Pin dirty repos at top, then primary root repo, then alphabetical by display name/relPath.
  summaries.sort((a, b) => {
    if (a.isDirty !== b.isDirty) {
      return a.isDirty ? -1 : 1;
    }
    const aPrimary = pathKey(a.absPath) === primaryKey;
    const bPrimary = pathKey(b.absPath) === primaryKey;
    if (aPrimary !== bPrimary) {
      return aPrimary ? -1 : 1;
    }
    const aLabel = a.relPath === "." ? a.name : a.relPath;
    const bLabel = b.relPath === "." ? b.name : b.relPath;
    return aLabel.localeCompare(bLabel);
  });

  return summaries;
}

export interface JjRepoCommitState {
  repoPath: string;
  /** Non-empty mutable change IDs not yet on baseBranch (Option B: `*`). */
  unmergedChangeIds: Set<string>;
  /** Non-empty mutable change IDs on baseBranch, not yet on remote_bookmarks() (Option B: `↑`). */
  unpushedChangeIds: Set<string>;
}

export interface WorkspaceVcsProbeResult {
  status: WorkspaceVcsStatus;
  jjRepos: JjRepoCommitState[];
}

interface SingleRepoVcsProbe {
  hasUncommitted: boolean;
  hasUnpushed: boolean;
  vcs: VcsKind;
  jjState?: JjRepoCommitState;
}

async function getSingleRepoVcsFlags(
  repo: DiscoveredRepo,
  scopeToWorkingCopy = false,
): Promise<SingleRepoVcsProbe> {
  if (repo.vcs === "jj") {
    const summaryRes = await runJj(repo.absPath, ["diff", "--summary"]);
    if (summaryRes.notFound && hasMarker(repo.absPath, ".git")) {
      return getSingleRepoVcsFlags({ ...repo, vcs: "git" }, scopeToWorkingCopy);
    }
    const summaryDirty = summaryRes.code === 0 && summaryRes.stdout.trim().length > 0;
    const { baseBranch } = await findJjBaseBranch(repo.absPath);
    const onBaseExpr = baseBranch ? `self.contained_in("::${baseBranch}")` : '"false"';
    const revset = scopeToWorkingCopy
      ? "(remote_bookmarks()..mutable()) & ::@"
      : "remote_bookmarks()..mutable()";
    const mutableRes = await runJj(repo.absPath, [
      "log",
      "--ignore-working-copy",
      "--no-graph",
      "-r",
      revset,
      "-T",
      `change_id ++ "\\x1f" ++ empty ++ "\\x1f" ++ ${onBaseExpr} ++ "\\n"`,
    ]);
    const unmergedChangeIds = new Set<string>();
    const unpushedChangeIds = new Set<string>();
    if (mutableRes.code === 0) {
      for (const rawLine of mutableRes.stdout.split(/\r?\n/)) {
        if (!rawLine) {
          continue;
        }
        const [changeId = "", emptyRaw = "", onBaseRaw = ""] = rawLine.split("\x1f");
        if (!changeId || emptyRaw === "true") {
          continue;
        }
        if (onBaseRaw === "true") {
          unpushedChangeIds.add(changeId);
        } else {
          unmergedChangeIds.add(changeId);
        }
      }
    }
    return {
      hasUncommitted: summaryDirty || unmergedChangeIds.size > 0,
      hasUnpushed: unpushedChangeIds.size > 0,
      vcs: "jj",
      jjState: {
        repoPath: repo.absPath,
        unmergedChangeIds,
        unpushedChangeIds,
      },
    };
  }

  const res = await runGit(repo.absPath, ["status", "--porcelain=v2", "--branch"]);
  if (res.code !== 0) {
    return { hasUncommitted: false, hasUnpushed: false, vcs: "git" };
  }
  let hasUncommitted = false;
  let hasUnpushed = false;
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (!rawLine) {
      continue;
    }
    if (rawLine.startsWith("# branch.ab ")) {
      const match = /\+(\d+)/.exec(rawLine);
      if (match && Number(match[1]) > 0) {
        hasUnpushed = true;
      }
    } else if (!rawLine.startsWith("# ")) {
      hasUncommitted = true;
    }
  }
  return { hasUncommitted, hasUnpushed, vcs: "git" };
}

export async function probeWorkspaceVcs(
  workspaceId: string,
  workspacePath: string | string[],
  maxDepth = 3,
  scopeToWorkingCopy = false,
): Promise<WorkspaceVcsProbeResult> {
  const { repos: discovered } = await discoverAcrossRoots(workspacePath, maxDepth);
  if (discovered.length === 0) {
    return {
      status: { workspaceId, hasUncommitted: false, hasUnpushed: false },
      jjRepos: [],
    };
  }
  const results = await Promise.all(
    discovered.map((repo) => getSingleRepoVcsFlags(repo, scopeToWorkingCopy)),
  );
  const jjRepos: JjRepoCommitState[] = [];
  for (const r of results) {
    if (r.jjState) {
      jjRepos.push(r.jjState);
    }
  }
  return {
    status: {
      workspaceId,
      hasUncommitted: results.some((r) => r.hasUncommitted),
      hasUnpushed: results.some((r) => r.hasUnpushed),
      vcs: jjRepos.length > 0 ? "jj" : "git",
    },
    jjRepos,
  };
}

export async function getJjWorkingCopyCommit(
  repoPath: string,
): Promise<{ repoPath: string; changeId: string; isEmpty: boolean; isMutable: boolean } | null> {
  const absRepo = path.resolve(repoPath);
  if (!hasMarker(absRepo, ".jj")) {
    return null;
  }
  const res = await runJj(absRepo, [
    "log",
    "--no-graph",
    "-r",
    "@",
    "-T",
    'change_id ++ "\\x1f" ++ empty ++ "\\x1f" ++ !immutable ++ "\\n"',
  ]);
  if (res.code !== 0) {
    return null;
  }
  const line = res.stdout.trim().split(/\r?\n/)[0] ?? "";
  const [changeId = "", emptyRaw = "", mutableRaw = ""] = line.split("\x1f");
  if (!changeId) {
    return null;
  }
  return {
    repoPath: absRepo,
    changeId,
    isEmpty: emptyRaw === "true",
    isMutable: mutableRaw === "true",
  };
}

export async function findJjWorkingCopyCommits(
  workspacePath: string | string[],
  maxDepth = 3,
): Promise<Array<{ repoPath: string; changeId: string; isEmpty: boolean; isMutable: boolean }>> {
  const { repos: discovered } = await discoverAcrossRoots(workspacePath, maxDepth);
  const jjRepos = discovered.filter((r) => r.vcs === "jj");
  if (jjRepos.length === 0) {
    return [];
  }
  const results = await Promise.all(jjRepos.map((r) => getJjWorkingCopyCommit(r.absPath)));
  return results.filter((r): r is NonNullable<typeof r> => r !== null);
}

export async function getGitFileDiff(
  repoPath: string,
  filePath: string,
  section: GitFileSection = "unstaged",
  oldPath?: string,
  baseRev?: string,
  rev?: string,
): Promise<GitFileDiff> {
  const absRepo = path.resolve(repoPath);
  const absFile = path.resolve(absRepo, filePath);
  const base: GitFileDiff = {
    repoPath: absRepo,
    filePath,
    absPath: absFile,
    isBinary: false,
    additions: 0,
    deletions: 0,
    hunks: [],
  };

  if (isLikelyBinaryPath(filePath)) {
    return { ...base, isBinary: true };
  }

  if (section === "working" || hasMarker(absRepo, ".jj")) {
    const filesets =
      oldPath && oldPath !== filePath
        ? [formatJjFileset(oldPath), formatJjFileset(filePath)]
        : [formatJjFileset(filePath)];
    const jjArgs = rev
      ? ["diff", "--git", "--context=3", "--ignore-working-copy", "-r", rev, ...filesets]
      : baseRev
        ? ["diff", "--git", "--context=3", "--from", baseRev, "--to", "@", ...filesets]
        : ["diff", "--git", "--context=3", ...filesets];
    const res = await runJj(absRepo, jjArgs);
    if (!res.notFound || !hasMarker(absRepo, ".git")) {
      const parsed = parseUnifiedDiffToSideBySide(res.stdout);
      return { ...base, ...parsed };
    }
  }

  if (section === "untracked") {
    try {
      if (statSync(absFile).isDirectory()) {
        return base;
      }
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

  let args: string[];
  if (section === "branch" && baseRev) {
    const pathArgs = oldPath && oldPath !== filePath ? [oldPath, filePath] : [filePath];
    args = ["diff", "--no-color", "-U3", baseRev, "--", ...pathArgs];
  } else if (section === "staged") {
    args = ["diff", "--cached", "--no-color", "-U3", "--", filePath];
  } else {
    args = ["diff", "--no-color", "-U3", "--", filePath];
  }
  const res = await runGit(absRepo, args);
  const parsed = parseUnifiedDiffToSideBySide(res.stdout);
  return { ...base, ...parsed };
}

const GIT_LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/v1";

function isGitLfsPointer(data: Buffer): boolean {
  return (
    data.length > 0 &&
    data.length < 1024 &&
    data.subarray(0, GIT_LFS_POINTER_PREFIX.length).toString("utf8") === GIT_LFS_POINTER_PREFIX
  );
}

async function resolveGitLfsBlob(
  absRepo: string,
  data: Buffer,
  mimeType: string,
): Promise<
  { ok: true; data: Buffer; mimeType: string } | { ok: false; status: number; error: string }
> {
  if (!isGitLfsPointer(data)) {
    return { ok: true, data, mimeType };
  }
  const smudged = await runProcessBuffer(
    "git",
    ["--no-optional-locks", "-C", absRepo, "lfs", "smudge"],
    {
      cwd: absRepo,
      label: "git-lfs",
      stdin: data.toString("utf8"),
      timeoutMs: VCS_TIMEOUT_MS,
      maxBytes: MAX_IMAGE_DIFF_BYTES,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    },
  );
  if (smudged.tooLarge) {
    return { ok: false, status: 413, error: "Image exceeds size limit" };
  }
  if (smudged.code !== 0 || smudged.stdout.length === 0 || isGitLfsPointer(smudged.stdout)) {
    return { ok: false, status: 404, error: "Git LFS object unavailable" };
  }
  return { ok: true, data: smudged.stdout, mimeType };
}

export async function getGitFileBlob(
  repoPath: string,
  filePath: string,
  side: "before" | "after",
  section: GitFileSection = "unstaged",
  oldPath?: string,
  baseRev?: string,
  rev?: string,
): Promise<
  { ok: true; data: Buffer; mimeType: string } | { ok: false; status: number; error: string }
> {
  const mimeType = getImageMimeType(filePath);
  if (!mimeType) {
    return { ok: false, status: 400, error: "Not a supported image file" };
  }
  const absRepo = path.resolve(repoPath);
  const targetRel = side === "before" && oldPath ? oldPath : filePath;
  const absTarget = path.resolve(absRepo, targetRel);
  const relCheck = path.relative(absRepo, absTarget);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    return { ok: false, status: 403, error: "Path escapes repository root" };
  }

  if (section === "working" || hasMarker(absRepo, ".jj")) {
    const targetRev =
      side === "after" ? rev?.trim() || "@" : rev?.trim() ? `${rev.trim()}-` : baseRev?.trim() || "@-";
    const res = await runProcessBuffer(
      "jj",
      [
        "--no-pager",
        "--color=never",
        "-R",
        absRepo,
        "file",
        "show",
        "--ignore-working-copy",
        "-r",
        targetRev,
        formatJjFileset(targetRel),
      ],
      {
        cwd: absRepo,
        label: "jj",
        timeoutMs: VCS_TIMEOUT_MS,
        maxBytes: MAX_IMAGE_DIFF_BYTES,
        env: { ...process.env, PAGER: "cat" },
      },
    );
    if (res.tooLarge) {
      return { ok: false, status: 413, error: "Image exceeds size limit" };
    }
    if (res.code !== 0) {
      if (!res.notFound || !hasMarker(absRepo, ".git")) {
        return { ok: false, status: 404, error: "Image not found at revision" };
      }
    } else {
      return resolveGitLfsBlob(absRepo, res.stdout, mimeType);
    }
  }

  const gitPath = targetRel.replace(/\\/g, "/");
  if (side === "after" && section !== "staged") {
    try {
      const st = statSync(absTarget);
      if (!st.isFile()) {
        return { ok: false, status: 404, error: "Image not found" };
      }
      if (st.size > MAX_IMAGE_DIFF_BYTES) {
        return { ok: false, status: 413, error: "Image exceeds size limit" };
      }
      const data = Buffer.from(await Bun.file(absTarget).arrayBuffer());
      return { ok: true, data, mimeType };
    } catch {
      return { ok: false, status: 404, error: "Image not found" };
    }
  }

  if (side === "before" && section === "untracked") {
    return { ok: false, status: 404, error: "No previous version for untracked file" };
  }

  const spec =
    side === "after" && section === "staged"
      ? `:${gitPath}`
      : section === "branch" && baseRev
        ? `${baseRev}:${gitPath}`
        : `HEAD:${gitPath}`;
  const res = await runProcessBuffer(
    "git",
    ["--no-optional-locks", "-C", absRepo, "show", spec],
    {
      label: "git",
      timeoutMs: VCS_TIMEOUT_MS,
      maxBytes: MAX_IMAGE_DIFF_BYTES,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    },
  );
  if (res.tooLarge) {
    return { ok: false, status: 413, error: "Image exceeds size limit" };
  }
  if (res.code !== 0) {
    return { ok: false, status: 404, error: "Image not found at revision" };
  }
  return resolveGitLfsBlob(absRepo, res.stdout, mimeType);
}

function parseGitWorktreePorcelain(
  raw: string,
  mainRootPath: string,
): WorkspaceWorktree[] {
  const mainKey = pathKey(mainRootPath);
  const blocks = raw.replace(/\r\n/g, "\n").split(/\n\n+/);
  const out: WorkspaceWorktree[] = [];

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      continue;
    }

    let wtPath = "";
    let branch = "";
    let bare = false;
    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        wtPath = path.resolve(line.slice("worktree ".length).trim());
      } else if (line.startsWith("branch ")) {
        branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
      } else if (line === "bare") {
        bare = true;
      }
    }

    if (!wtPath || bare || !existsSync(wtPath)) {
      continue;
    }

    const isMain = pathKey(wtPath) === mainKey || out.length === 0;
    const vcs: VcsKind = hasMarker(wtPath, ".jj") ? "jj" : "git";
    const name = isMain ? path.basename(wtPath) : branch || path.basename(wtPath);
    out.push({
      path: wtPath,
      name,
      branch: branch || (vcs === "jj" ? "@" : "HEAD"),
      isMain,
      vcs,
    });
  }

  return out;
}

export async function listWorkspaceWorktrees(workspacePath: string): Promise<WorkspaceWorktree[]> {
  const root = path.resolve(workspacePath);
  if (!existsSync(root) || isHomeDir(root)) {
    return [];
  }

  const hasGit = hasMarker(root, ".git");
  const hasJj = hasMarker(root, ".jj");
  if (!hasGit && !hasJj) {
    return [];
  }

  if (hasJj) {
    const res = await runJj(root, [
      "workspace",
      "list",
      "--ignore-working-copy",
      "-T",
      'name ++ "\\x1f" ++ root ++ "\\x1e"',
    ]);
    if (res.code === 0 && res.stdout.trim()) {
      const rootKey = pathKey(root);
      const workspaces: WorkspaceWorktree[] = [];
      for (const rec of res.stdout.split("\x1e")) {
        const trimmed = rec.trim();
        if (!trimmed) {
          continue;
        }
        const [wsName = "", wsRoot = ""] = trimmed.split("\x1f");
        if (!wsName || !wsRoot) {
          continue;
        }
        const absWs = path.resolve(wsRoot);
        workspaces.push({
          path: absWs,
          name: wsName,
          branch: "@",
          isMain: wsName === "default" || pathKey(absWs) === rootKey,
          vcs: "jj",
        });
      }
      if (workspaces.length > 0) {
        return workspaces;
      }
    }
  }

  if (hasGit) {
    const res = await runGit(root, ["worktree", "list", "--porcelain"]);
    if (res.code === 0 && res.stdout.trim()) {
      return parseGitWorktreePorcelain(res.stdout, root);
    }
  }

  return [
    {
      path: root,
      name: path.basename(root),
      branch: hasJj ? "@" : "HEAD",
      isMain: true,
      vcs: hasJj ? "jj" : "git",
    },
  ];
}

export async function createWorkspaceWorktree(
  workspacePath: string,
  slug: string,
  worktreeBaseDir = geminiPath("antigravity", "worktrees"),
): Promise<WorkspaceWorktree> {
  const root = path.resolve(workspacePath);
  const hasGit = hasMarker(root, ".git");
  const hasJj = hasMarker(root, ".jj");
  if (!hasGit && !hasJj) {
    throw new Error(`Workspace is not a git or jj repository: ${root}`);
  }

  const projectName = path.basename(root) || "workspace";
  const parentDir = path.join(worktreeBaseDir, projectName);
  mkdirSync(parentDir, { recursive: true });

  const baseSlug = slug.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "worktree";
  let candidateName = baseSlug;
  let targetDir = path.join(parentDir, candidateName);

  const vcs: VcsKind = hasJj ? "jj" : "git";
  const existingJjNames =
    vcs === "jj"
      ? new Set((await listWorkspaceWorktrees(root)).map((w) => w.name))
      : null;

  for (let suffix = 2; suffix < 100; suffix++) {
    const dirExists = existsSync(targetDir);
    let nameTaken = existingJjNames?.has(candidateName) ?? false;
    if (vcs === "git") {
      const refCheck = await runGit(root, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${candidateName}`,
      ]);
      nameTaken = refCheck.code === 0;
    }
    if (!dirExists && !nameTaken) {
      break;
    }
    candidateName = `${baseSlug}_${suffix}`;
    targetDir = path.join(parentDir, candidateName);
  }

  const res =
    vcs === "jj"
      ? await runJj(root, ["workspace", "add", "--name", candidateName, targetDir])
      : await runGit(root, ["worktree", "add", "-b", candidateName, targetDir, "HEAD"]);
  if (res.code !== 0) {
    const label = vcs === "jj" ? "jj workspace add" : "git worktree add";
    throw new Error(`${label} failed: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return {
    path: path.resolve(targetDir),
    name: candidateName,
    branch: candidateName,
    isMain: false,
    vcs,
  };
}

export async function removeWorkspaceWorktree(
  workspacePath: string,
  worktreePath: string,
): Promise<boolean> {
  const root = path.resolve(workspacePath);
  const targetKey = pathKey(worktreePath);
  if (!targetKey || targetKey === pathKey(root)) {
    return false;
  }

  const worktrees = await listWorkspaceWorktrees(root);
  const match = worktrees.find((wt) => !wt.isMain && pathKey(wt.path) === targetKey);
  if (!match) {
    return false;
  }

  if (match.vcs === "git") {
    const res = await runGit(root, ["worktree", "remove", "--force", match.path]);
    if (res.code !== 0 || existsSync(match.path)) {
      rmSync(match.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      await runGit(root, ["worktree", "prune"]);
    }
    if (match.branch && match.branch !== "main" && match.branch !== "master") {
      await runGit(root, ["branch", "-d", match.branch]);
    }
    return !existsSync(match.path);
  }

  await runJj(root, ["workspace", "forget", match.name]);
  rmSync(match.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  return !existsSync(match.path);
}

export async function commitJjToMain(
  repoPath: string,
  rev?: string,
): Promise<{ ok: true; baseBranch: string; changeId: string } | { ok: false; error: string }> {
  const absRepo = path.resolve(repoPath);
  if (!hasMarker(absRepo, ".jj")) {
    return { ok: false, error: "Not a jj repository" };
  }

  const { baseBranch, error: bmError } = await findJjBaseBranch(absRepo);
  if (bmError) {
    return { ok: false, error: bmError };
  }
  if (!baseBranch) {
    return { ok: false, error: "No local main/master bookmark found" };
  }

  const targetRef = rev?.trim() || "@";
  const metaRes = await runJj(absRepo, [
    "log",
    "--no-graph",
    "-r",
    targetRef,
    "-T",
    'change_id.shortest(8) ++ "\\x1f" ++ commit_id ++ "\\x1f" ++ empty ++ "\\x1f" ++ !immutable ++ "\\x1f" ++ current_working_copy ++ "\\x1f" ++ local_bookmarks.map(|b| b.name()).join(",") ++ "\\n"',
  ]);
  if (metaRes.code !== 0) {
    return { ok: false, error: metaRes.stderr.trim() || `Revision not found: ${targetRef}` };
  }
  const metaLine = metaRes.stdout.trim().split(/\r?\n/)[0] ?? "";
  const [changeId = "", , isEmptyRaw = "", isMutableRaw = "", isWcRaw = "", localBmsRaw = ""] =
    metaLine.split("\x1f");
  if (!changeId) {
    return { ok: false, error: `Revision not found: ${targetRef}` };
  }
  if (isMutableRaw !== "true") {
    return { ok: false, error: "Cannot commit an immutable revision" };
  }
  if (isEmptyRaw === "true") {
    return { ok: false, error: "Nothing to commit: revision is empty" };
  }
  const localBms = new Set(
    localBmsRaw
      .split(",")
      .map((b) => b.trim())
      .filter(Boolean),
  );
  if (localBms.has(baseBranch)) {
    return { ok: false, error: `Revision is already on ${baseBranch}` };
  }

  // Rebase onto baseBranch if baseBranch is not already an ancestor of target.
  const ancRes = await runJj(absRepo, [
    "log",
    "--ignore-working-copy",
    "--no-graph",
    "-r",
    `${baseBranch} & ::${changeId}`,
    "-T",
    'commit_id ++ "\\n"',
  ]);
  const alreadyBased = ancRes.code === 0 && ancRes.stdout.trim().length > 0;
  if (!alreadyBased) {
    const rebaseRes = await runJj(absRepo, ["rebase", "-r", changeId, "-d", baseBranch]);
    if (rebaseRes.code !== 0) {
      return { ok: false, error: rebaseRes.stderr.trim() || `jj rebase onto ${baseBranch} failed` };
    }
    const conflictRes = await runJj(absRepo, [
      "log",
      "--ignore-working-copy",
      "--no-graph",
      "-r",
      changeId,
      "-T",
      "conflict",
    ]);
    if (conflictRes.code === 0 && conflictRes.stdout.trim() === "true") {
      await runJj(absRepo, ["undo"]);
      return { ok: false, error: `Rebase onto ${baseBranch} produced conflicts (reverted)` };
    }
  }

  const setRes = await runJj(absRepo, ["bookmark", "set", baseBranch, "-r", changeId]);
  if (setRes.code !== 0) {
    return { ok: false, error: setRes.stderr.trim() || `Failed to move ${baseBranch} bookmark` };
  }

  if (isWcRaw === "true") {
    const newRes = await runJj(absRepo, ["new", baseBranch]);
    if (newRes.code !== 0) {
      return { ok: false, error: newRes.stderr.trim() || `Failed to run jj new ${baseBranch}` };
    }
  }

  const pushArgs = ["git", "push", "--bookmark", baseBranch];
  let pushRes = await runJj(absRepo, pushArgs);
  if (pushRes.code !== 0) {
    const errText = pushRes.stderr.trim() || pushRes.stdout.trim();
    const untracked = /Non-tracking remote bookmark (\S+) exists/.exec(errText);
    if (untracked?.[1]) {
      const trackRes = await runJj(absRepo, ["bookmark", "track", untracked[1]]);
      if (trackRes.code === 0) {
        pushRes = await runJj(absRepo, pushArgs);
      }
    }
  }
  if (pushRes.code !== 0) {
    const detail = pushRes.stderr.trim() || pushRes.stdout.trim() || "unknown error";
    return {
      ok: false,
      error: `Committed to ${baseBranch} locally, but push failed: ${detail}`,
    };
  }

  return { ok: true, baseBranch, changeId };
}

export async function checkoutJjCommit(
  repoPath: string,
  rev: string,
): Promise<{ ok: true; rev: string } | { ok: false; error: string }> {
  const absRepo = path.resolve(repoPath);
  if (!hasMarker(absRepo, ".jj")) {
    return { ok: false, error: "Not a jj repository" };
  }
  const targetRef = rev.trim();
  if (!targetRef) {
    return { ok: false, error: "Revision is required" };
  }
  const res = await runJj(absRepo, ["edit", targetRef]);
  if (res.code !== 0) {
    return { ok: false, error: res.stderr.trim() || res.stdout.trim() || `jj edit ${targetRef} failed` };
  }
  return { ok: true, rev: targetRef };
}

export async function rebaseJjCommit(
  repoPath: string,
  sourceRev: string,
  destRev: string,
): Promise<{ ok: true; sourceRev: string; destRev: string } | { ok: false; error: string }> {
  const absRepo = path.resolve(repoPath);
  if (!hasMarker(absRepo, ".jj")) {
    return { ok: false, error: "Not a jj repository" };
  }
  const src = sourceRev.trim();
  const dest = destRev.trim();
  if (!src || !dest) {
    return { ok: false, error: "sourceRev and destRev are required" };
  }
  if (src === dest) {
    return { ok: false, error: "Cannot rebase a commit onto itself" };
  }
  const res = await runJj(absRepo, ["rebase", "-r", src, "-d", dest]);
  if (res.code !== 0) {
    return { ok: false, error: res.stderr.trim() || res.stdout.trim() || "jj rebase failed" };
  }
  return { ok: true, sourceRev: src, destRev: dest };
}

export async function abandonJjCommit(
  repoPath: string,
  rev: string,
): Promise<{ ok: true; rev: string } | { ok: false; error: string }> {
  const absRepo = path.resolve(repoPath);
  if (!hasMarker(absRepo, ".jj")) {
    return { ok: false, error: "Not a jj repository" };
  }
  const targetRef = rev.trim();
  if (!targetRef) {
    return { ok: false, error: "Revision is required" };
  }
  const res = await runJj(absRepo, ["abandon", targetRef]);
  if (res.code !== 0) {
    return {
      ok: false,
      error: res.stderr.trim() || res.stdout.trim() || `jj abandon ${targetRef} failed`,
    };
  }
  return { ok: true, rev: targetRef };
}

export async function forgetJjWorkspace(
  repoPath: string,
  workspaceName: string,
): Promise<{ ok: true; workspaceName: string } | { ok: false; error: string }> {
  const absRepo = path.resolve(repoPath);
  if (!hasMarker(absRepo, ".jj")) {
    return { ok: false, error: "Not a jj repository" };
  }
  const target = workspaceName.trim();
  if (!target) {
    return { ok: false, error: "Workspace name is required" };
  }
  if (target === "default") {
    return { ok: false, error: "Cannot forget the default workspace" };
  }
  const res = await runJj(absRepo, ["workspace", "forget", target]);
  if (res.code !== 0) {
    return {
      ok: false,
      error: res.stderr.trim() || res.stdout.trim() || `jj workspace forget ${target} failed`,
    };
  }
  return { ok: true, workspaceName: target };
}
