import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildUntrackedSideBySide,
  isLikelyBinaryPath,
  parseUnifiedDiffToSideBySide,
  type GitFileDiff,
  type GitFileEntry,
  type GitFileSection,
  type GitRepoSummary,
  type VcsKind,
  type WorkspaceVcsStatus,
  type WorkspaceWorktree,
} from "@lagrange/shared";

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

function normKey(p: string): string {
  return path.resolve(p).toLowerCase();
}

const VCS_TIMEOUT_MS = 12_000;

interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
  notFound?: boolean;
}

function runCmd(
  bin: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; label: string },
): Promise<CmdResult> {
  return new Promise((resolve) => {
    const proc = spawn(bin, args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: options.env ?? process.env,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const finish = (code: number, stderrExtra = "", notFound = false) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8") + stderrExtra,
        notFound,
      });
    };
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // Ignore kill error
      }
      finish(124, `${options.label} command timed out`);
    }, VCS_TIMEOUT_MS);

    proc.stdout.on("data", (d: Buffer) => outChunks.push(d));
    proc.stderr.on("data", (d: Buffer) => errChunks.push(d));
    proc.on("error", (err: NodeJS.ErrnoException) => {
      finish(1, err.message, err.code === "ENOENT");
    });
    proc.on("close", (code) => finish(code ?? 1));
  });
}

function runGit(repoPath: string, args: string[]): Promise<CmdResult> {
  return runCmd("git", ["--no-optional-locks", "-C", repoPath, ...args], {
    label: "git",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    },
  });
}

function runJj(repoPath: string, args: string[]): Promise<CmdResult> {
  return runCmd("jj", ["--no-pager", "--color=never", "-R", repoPath, ...args], {
    cwd: repoPath,
    label: "jj",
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
  const prefixes = paths.map((p) => `${normKey(path.resolve(p))}::`);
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
  if (normKey(root) === normKey(os.homedir())) {
    return [];
  }

  const cacheKey = `${normKey(root)}::${maxDepth}`;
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
    const key = normKey(resolved);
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

  // Also expand all nested submodules recursively for every discovered git/colocated repo,
  // regardless of depth (e.g. submodules nested >3 layers deep).
  await Promise.all(
    gitSubmoduleRoots.map(async (repoAbsPath) => {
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
        const subHasJj = existsSync(path.join(subAbs, ".jj"));
        const subHasGit = existsSync(path.join(subAbs, ".git"));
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

function parsePorcelainZ(
  raw: string,
  repoPath: string,
  touchedSet: Set<string>,
): GitFileEntry[] {
  const entries: GitFileEntry[] = [];
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) {
      continue;
    }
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
    const absPath = path.resolve(repoPath, parsed.path);
    entries.push({
      path: parsed.path,
      absPath,
      status,
      section: "working",
      oldPath: parsed.oldPath,
      touchedBySession: touchedSet.has(normKey(absPath)),
    });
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
    const absPath = path.resolve(repoPath, filePath);
    entries.push({
      path: filePath,
      absPath,
      status,
      section: "branch",
      oldPath,
      touchedBySession: touchedSet.has(normKey(absPath)),
    });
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
    const absPath = path.resolve(repoPath, filePath);
    entries.push({
      path: filePath,
      absPath,
      status: "??",
      section: "untracked",
      touchedBySession: touchedSet.has(normKey(absPath)),
    });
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
  const available = new Set(
    refsRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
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

async function resolveJjBaseBranch(
  repoPath: string,
): Promise<{ baseBranch: string; baseRev: string } | null> {
  const bmRes = await runJj(repoPath, [
    "bookmark",
    "list",
    "--ignore-working-copy",
    "-T",
    'if(!remote, name ++ "\\n")',
  ]);
  if (bmRes.code !== 0) {
    return null;
  }
  const bookmarks = new Set(
    bmRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const baseBranch = bookmarks.has("main") ? "main" : bookmarks.has("master") ? "master" : null;
  if (!baseBranch) {
    return null;
  }
  const [forkRes, parentRes] = await Promise.all([
    runJj(repoPath, [
      "log",
      "--ignore-working-copy",
      "--no-graph",
      "-r",
      `fork_point(${baseBranch} | @)`,
      "-T",
      'commit_id ++ "\\n"',
    ]),
    runJj(repoPath, [
      "log",
      "--ignore-working-copy",
      "--no-graph",
      "-r",
      "@-",
      "-T",
      'commit_id ++ "\\n"',
    ]),
  ]);
  const baseRev = forkRes.code === 0 ? forkRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "" : "";
  const parentRev = parentRes.code === 0 ? parentRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "" : "";
  if (!baseRev || /^0+$/.test(baseRev) || baseRev === parentRev) {
    return null;
  }
  return { baseBranch, baseRev };
}

async function getGitRepoSummary(
  repo: DiscoveredRepo,
  touchedSet: Set<string>,
  uncommittedOnly = false,
): Promise<GitRepoSummary> {
  const branchRes = await runGit(repo.absPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRes.code === 0 ? branchRes.stdout.trim() : "HEAD";
  const baseInfo = uncommittedOnly ? null : await resolveGitBaseBranch(repo.absPath, branch);

  let files: GitFileEntry[];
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
  } else {
    const statusRes = await runGit(repo.absPath, ["status", "--porcelain=v1", "-z", "-uall"]);
    files =
      statusRes.code === 0 ? parsePorcelainZ(statusRes.stdout, repo.absPath, touchedSet) : [];
  }
  const uniqueFiles = new Set(files.map((f) => f.path)).size;

  return {
    id: normKey(repo.absPath),
    name: path.basename(repo.absPath),
    relPath: repo.relPath,
    absPath: repo.absPath,
    vcs: "git",
    branch,
    ...(baseInfo ? { baseBranch: baseInfo.baseBranch, baseRev: baseInfo.baseRev } : {}),
    isSubmodule: repo.isSubmodule,
    isDirty: files.length > 0,
    changedCount: uniqueFiles,
    files,
  };
}

async function getJjRepoSummary(
  repo: DiscoveredRepo,
  touchedSet: Set<string>,
  uncommittedOnly = false,
): Promise<GitRepoSummary> {
  // Run diff --summary first so jj snapshots the working copy once,
  // then query @ metadata and branch base with --ignore-working-copy to avoid lock contention.
  const workingRes = await runJj(repo.absPath, ["diff", "--summary"]);
  if (workingRes.notFound && existsSync(path.join(repo.absPath, ".git"))) {
    return getGitRepoSummary(repo, touchedSet, uncommittedOnly);
  }

  const [logRes, baseInfo] = await Promise.all([
    runJj(repo.absPath, [
      "log",
      "-r",
      "@",
      "--no-graph",
      "--ignore-working-copy",
      "-T",
      'separate(" ", bookmarks, change_id.shortest(8)) ++ "\\n"',
    ]),
    uncommittedOnly ? Promise.resolve(null) : resolveJjBaseBranch(repo.absPath),
  ]);
  const branch = logRes.code === 0 && logRes.stdout.trim() ? logRes.stdout.trim() : "@";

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
  const uniqueFiles = new Set(files.map((f) => f.path)).size;

  return {
    id: normKey(repo.absPath),
    name: path.basename(repo.absPath),
    relPath: repo.relPath,
    absPath: repo.absPath,
    vcs: "jj",
    branch,
    ...(baseInfo ? { baseBranch: baseInfo.baseBranch, baseRev: baseInfo.baseRev } : {}),
    isSubmodule: repo.isSubmodule,
    isDirty: files.length > 0,
    changedCount: uniqueFiles,
    files,
  };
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
    const key = normKey(resolved);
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
      const key = normKey(repo.absPath);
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
): Promise<GitRepoSummary[]> {
  const { primaryRoot, repos: discovered } = await discoverAcrossRoots(
    workspacePath,
    maxDepth,
    forceRefresh,
  );
  const primaryKey = normKey(primaryRoot);
  const touchedSet = new Set(touchedFiles.map((p) => normKey(p)));

  const summaries = await Promise.all(
    discovered.map((repo) =>
      repo.vcs === "jj"
        ? getJjRepoSummary(repo, touchedSet, uncommittedOnly)
        : getGitRepoSummary(repo, touchedSet, uncommittedOnly),
    ),
  );

  // Pin dirty repos at top, then primary root repo, then alphabetical by display name/relPath.
  summaries.sort((a, b) => {
    if (a.isDirty !== b.isDirty) {
      return a.isDirty ? -1 : 1;
    }
    const aPrimary = normKey(a.absPath) === primaryKey;
    const bPrimary = normKey(b.absPath) === primaryKey;
    if (aPrimary !== bPrimary) {
      return aPrimary ? -1 : 1;
    }
    const aLabel = a.relPath === "." ? a.name : a.relPath;
    const bLabel = b.relPath === "." ? b.name : b.relPath;
    return aLabel.localeCompare(bLabel);
  });

  return summaries;
}

async function getSingleRepoVcsFlags(
  repo: DiscoveredRepo,
): Promise<{ hasUncommitted: boolean; hasUnpushed: boolean }> {
  if (repo.vcs === "jj") {
    const summaryRes = await runJj(repo.absPath, ["diff", "--summary"]);
    if (summaryRes.notFound && existsSync(path.join(repo.absPath, ".git"))) {
      return getSingleRepoVcsFlags({ ...repo, vcs: "git" });
    }
    const hasUncommitted = summaryRes.code === 0 && summaryRes.stdout.trim().length > 0;
    const aheadRes = await runJj(repo.absPath, [
      "log",
      "--ignore-working-copy",
      "-r",
      "remote_bookmarks()..@-",
      "--no-graph",
      "-T",
      'commit_id ++ "\\n"',
    ]);
    const hasUnpushed = aheadRes.code === 0 && aheadRes.stdout.trim().length > 0;
    return { hasUncommitted, hasUnpushed };
  }

  const res = await runGit(repo.absPath, ["status", "--porcelain=v2", "--branch"]);
  if (res.code !== 0) {
    return { hasUncommitted: false, hasUnpushed: false };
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
  return { hasUncommitted, hasUnpushed };
}

export async function getWorkspaceVcsStatus(
  workspaceId: string,
  workspacePath: string | string[],
  maxDepth = 3,
): Promise<WorkspaceVcsStatus> {
  const { repos: discovered } = await discoverAcrossRoots(workspacePath, maxDepth);
  if (discovered.length === 0) {
    return { workspaceId, hasUncommitted: false, hasUnpushed: false };
  }
  const results = await Promise.all(discovered.map((repo) => getSingleRepoVcsFlags(repo)));
  return {
    workspaceId,
    hasUncommitted: results.some((r) => r.hasUncommitted),
    hasUnpushed: results.some((r) => r.hasUnpushed),
  };
}

export async function getGitFileDiff(
  repoPath: string,
  filePath: string,
  section: GitFileSection = "unstaged",
  oldPath?: string,
  baseRev?: string,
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

  if (isLikelyBinaryPath(filePath)) {
    return { ...base, isBinary: true };
  }

  if (section === "working" || existsSync(path.join(absRepo, ".jj"))) {
    const filesets =
      oldPath && oldPath !== filePath
        ? [formatJjFileset(oldPath), formatJjFileset(filePath)]
        : [formatJjFileset(filePath)];
    const jjArgs = baseRev
      ? ["diff", "--git", "--context=3", "--from", baseRev, "--to", "@", ...filesets]
      : ["diff", "--git", "--context=3", ...filesets];
    const res = await runJj(absRepo, jjArgs);
    if (!res.notFound || !existsSync(path.join(absRepo, ".git"))) {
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

export function parseGitWorktreePorcelain(
  raw: string,
  mainRootPath: string,
): WorkspaceWorktree[] {
  const mainKey = normKey(mainRootPath);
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

    const isMain = normKey(wtPath) === mainKey || out.length === 0;
    const vcs: VcsKind = existsSync(path.join(wtPath, ".jj")) ? "jj" : "git";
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
  if (!existsSync(root) || normKey(root) === normKey(os.homedir())) {
    return [];
  }

  const hasGit = existsSync(path.join(root, ".git"));
  const hasJj = existsSync(path.join(root, ".jj"));
  if (!hasGit && !hasJj) {
    return [];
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
  worktreeBaseDir = path.join(os.homedir(), ".gemini", "antigravity", "worktrees"),
): Promise<WorkspaceWorktree> {
  const root = path.resolve(workspacePath);
  const hasGit = existsSync(path.join(root, ".git"));
  const hasJj = existsSync(path.join(root, ".jj"));
  if (!hasGit && !hasJj) {
    throw new Error(`Workspace is not a git or jj repository: ${root}`);
  }

  const projectName = path.basename(root) || "workspace";
  const parentDir = path.join(worktreeBaseDir, projectName);
  mkdirSync(parentDir, { recursive: true });

  const baseSlug = slug.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "worktree";
  let candidateName = baseSlug;
  let targetDir = path.join(parentDir, candidateName);

  for (let suffix = 2; suffix < 100; suffix++) {
    const dirExists = existsSync(targetDir);
    let branchExists = false;
    if (hasGit) {
      const refCheck = await runGit(root, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${candidateName}`,
      ]);
      branchExists = refCheck.code === 0;
    }
    if (!dirExists && !branchExists) {
      break;
    }
    candidateName = `${baseSlug}_${suffix}`;
    targetDir = path.join(parentDir, candidateName);
  }

  if (hasGit) {
    const res = await runGit(root, ["worktree", "add", "-b", candidateName, targetDir, "HEAD"]);
    if (res.code !== 0) {
      throw new Error(`git worktree add failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
    return {
      path: path.resolve(targetDir),
      name: candidateName,
      branch: candidateName,
      isMain: false,
      vcs: "git",
    };
  }

  const res = await runJj(root, ["workspace", "add", "--name", candidateName, targetDir]);
  if (res.code !== 0) {
    throw new Error(`jj workspace add failed: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return {
    path: path.resolve(targetDir),
    name: candidateName,
    branch: candidateName,
    isMain: false,
    vcs: "jj",
  };
}
