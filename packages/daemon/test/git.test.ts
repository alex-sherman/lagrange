import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  abandonJjCommit,
  createWorkspaceWorktree,
  discoverGitRepos,
  forgetJjWorkspace,
  formatJjFileset,
  getGitFileDiff,
  getJjWorkingCopyCommit,
  getRepoLog,
  getWorkspaceGitRepos,
  listWorkspaceWorktrees,
  parseJjLogOutput,
  parseJjSummary,
  probeWorkspaceVcs,
  removeWorkspaceWorktree,
} from "../src/git";
import { Store } from "../src/store";

const tmpRoot = path.resolve(import.meta.dir, "../../../.test-tmp/git-suite");

async function git(cwd: string, ...args: string[]) {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Lagrange Test",
      GIT_AUTHOR_EMAIL: "test@lagrange.local",
      GIT_COMMITTER_NAME: "Lagrange Test",
      GIT_COMMITTER_EMAIL: "test@lagrange.local",
    },
  });
  const code = await proc.exited;
  if (code !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${err}`);
  }
}

describe("multi-repo git discovery & diffs", () => {
  const workspaceDir = path.join(tmpRoot, "workspace");
  const cleanRepo = path.join(workspaceDir, "alpha-clean");
  const dirtyRepo = path.join(workspaceDir, "beta-dirty");
  const subOrigin = path.join(tmpRoot, "sub-origin");

  beforeAll(async () => {
    rmSync(tmpRoot, { recursive: true, force: true });
    mkdirSync(cleanRepo, { recursive: true });
    mkdirSync(dirtyRepo, { recursive: true });
    mkdirSync(subOrigin, { recursive: true });

    // Create clean repo
    await git(cleanRepo, "init");
    writeFileSync(path.join(cleanRepo, "a.txt"), "hello\n");
    await git(cleanRepo, "add", ".");
    await git(cleanRepo, "commit", "-m", "init clean");

    // Create submodule origin repo
    await git(subOrigin, "init");
    writeFileSync(path.join(subOrigin, "sub.txt"), "v1\n");
    await git(subOrigin, "add", ".");
    await git(subOrigin, "commit", "-m", "init sub");

    // Create dirty repo with a submodule nested 4 levels deep (> depth 3!)
    await git(dirtyRepo, "init");
    writeFileSync(path.join(dirtyRepo, "app.ts"), "export const x = 1;\n");
    await git(dirtyRepo, "add", ".");
    await git(dirtyRepo, "commit", "-m", "init dirty");
    await git(
      dirtyRepo,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      subOrigin,
      "a/b/c/deep-sub",
    );
    await git(dirtyRepo, "commit", "-m", "add deep submodule");

    // Modify files in dirtyRepo and deep-sub
    writeFileSync(path.join(dirtyRepo, "app.ts"), "export const x = 2;\nexport const y = 3;\n");
    writeFileSync(path.join(dirtyRepo, "new-file.txt"), "untracked line\n");
    writeFileSync(path.join(dirtyRepo, "a/b/c/deep-sub/sub.txt"), "v2\n");
  });

  afterAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("discovers repos up to depth 3 plus deeply nested submodules", async () => {
    const repos = await discoverGitRepos(workspaceDir, 3);
    const relPaths = repos.map((r) => r.relPath).sort();
    expect(relPaths).toEqual(["alpha-clean", "beta-dirty", "beta-dirty/a/b/c/deep-sub"]);
    const deepSub = repos.find((r) => r.relPath === "beta-dirty/a/b/c/deep-sub");
    expect(deepSub?.isSubmodule).toBe(true);
  });

  test("pins dirty repos at top and produces side-by-side diffs", async () => {
    const touched = [path.join(dirtyRepo, "app.ts")];
    const summaries = await getWorkspaceGitRepos(workspaceDir, touched, 3);
    expect(summaries).toHaveLength(3);
    // Dirty repos come before clean repo
    expect(summaries[0]!.isDirty).toBe(true);
    expect(summaries[1]!.isDirty).toBe(true);
    expect(summaries[2]!.relPath).toBe("alpha-clean");
    expect(summaries[2]!.isDirty).toBe(false);

    const beta = summaries.find((r) => r.relPath === "beta-dirty")!;
    const appEntry = beta.files.find((f) => f.path === "app.ts");
    expect(appEntry?.touchedBySession).toBe(true);
    expect(appEntry?.section).toBe("unstaged");

    const diff = await getGitFileDiff(beta.absPath, "app.ts", "unstaged");
    expect(diff.additions).toBe(2);
    expect(diff.deletions).toBe(1);
    expect(diff.hunks[0]?.rows[0]?.left.kind).toBe("del");
    expect(diff.hunks[0]?.rows[0]?.right.kind).toBe("add");

    const untrackedDiff = await getGitFileDiff(beta.absPath, "new-file.txt", "untracked");
    expect(untrackedDiff.additions).toBe(1);
  });
});

describe("jj repository discovery & parsing", () => {
  const jjWorkspace = path.join(tmpRoot, "jj-workspace");
  const jjOnlyRepo = path.join(jjWorkspace, "solo-jj");
  const colocatedRepo = path.join(jjWorkspace, "colocated");

  beforeAll(() => {
    rmSync(jjWorkspace, { recursive: true, force: true });
    mkdirSync(path.join(jjOnlyRepo, ".jj", "repo"), { recursive: true });
    mkdirSync(path.join(colocatedRepo, ".jj", "repo"), { recursive: true });
    mkdirSync(path.join(colocatedRepo, ".git"), { recursive: true });
  });

  afterAll(() => {
    rmSync(jjWorkspace, { recursive: true, force: true });
  });

  test("discovers standalone and colocated jj repos without duplicates", async () => {
    const repos = await discoverGitRepos(jjWorkspace, 3);
    const byRel = new Map(repos.map((r) => [r.relPath, r]));
    expect(repos).toHaveLength(2);
    expect(byRel.get("solo-jj")?.vcs).toBe("jj");
    expect(byRel.get("colocated")?.vcs).toBe("jj");
    expect(byRel.get("colocated")?.isSubmodule).toBe(false);
  });

  test("parses jj diff --summary output including renames, copies, and spaces", () => {
    const repoPath = path.resolve(jjOnlyRepo);
    const touched = new Set([path.resolve(repoPath, "src/app.ts").toLowerCase()]);
    const raw = [
      "M src/app.ts",
      "A docs/my notes.md",
      "D old.txt",
      "R src/{old.ts => new.ts}",
      "R src/{ => nested/}moved.ts",
      "C a/orig.ts => b/copy.ts",
    ].join("\n");

    const entries = parseJjSummary(raw, repoPath, touched);
    expect(entries).toHaveLength(6);

    expect(entries[0]).toMatchObject({
      path: "src/app.ts",
      status: "M",
      section: "working",
      touchedBySession: true,
    });
    expect(entries[1]).toMatchObject({
      path: "docs/my notes.md",
      status: "A",
      section: "working",
      touchedBySession: false,
    });
    expect(entries[2]).toMatchObject({
      path: "old.txt",
      status: "D",
      section: "working",
    });
    expect(entries[3]).toMatchObject({
      path: "src/new.ts",
      oldPath: "src/old.ts",
      status: "R",
      section: "working",
    });
    expect(entries[4]).toMatchObject({
      path: "src/nested/moved.ts",
      oldPath: "src/moved.ts",
      status: "R",
      section: "working",
    });
    expect(entries[5]).toMatchObject({
      path: "b/copy.ts",
      oldPath: "a/orig.ts",
      status: "C",
      section: "working",
    });
  });

  test("formats jj root-file filesets safely", () => {
    expect(formatJjFileset("src\\foo bar.ts")).toBe('root-file:"src/foo bar.ts"');
    expect(formatJjFileset('weird"name.txt')).toBe('root-file:"weird\\"name.txt"');
  });

  test("parses jj log records with multi-parent IDs, bookmarks, and conflicts", () => {
    const raw = [
      ["abcd1234", "c1", "merge feature", "Dev", "2026-12-24 10:00:00", "main,topic", "true", "false", "true", "p1,p2", "true"].join("\x1f"),
      ["efgh5678", "p1", "", "Dev", "2026-12-24 09:00:00", "", "false", "true", "false", "p0", "false"].join("\x1f"),
    ].join("\x1e") + "\x1e";

    const parsed = parseJjLogOutput(raw);
    expect(parsed).toEqual([
      {
        changeId: "abcd1234",
        commitId: "c1",
        description: "merge feature",
        author: "Dev",
        timestamp: "2026-12-24 10:00:00",
        bookmarks: ["main", "topic"],
        isWorkingCopy: true,
        isEmpty: false,
        isMutable: true,
        parentIds: ["p1", "p2"],
        hasConflict: true,
      },
      {
        changeId: "efgh5678",
        commitId: "p1",
        description: "",
        author: "Dev",
        timestamp: "2026-12-24 09:00:00",
        bookmarks: [],
        isWorkingCopy: false,
        isEmpty: true,
        isMutable: false,
        parentIds: ["p0"],
      },
    ]);
  });
});

async function runJjTest(cwd: string, ...args: string[]) {
  const proc = Bun.spawn(["jj", "--no-pager", "--color=never", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      JJ_USER: "Lagrange Test",
      JJ_EMAIL: "test@lagrange.local",
    },
  });
  const code = await proc.exited;
  if (code !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`jj ${args.join(" ")} failed in ${cwd}: ${err}`);
  }
}

const hasJj = Boolean(Bun.which("jj"));

describe.skipIf(!hasJj)("live jj integration", () => {
  const liveRoot = mkdtempSync(path.join(tmpdir(), "lg-jj-"));
  const liveRepo = path.join(liveRoot, "my-jj-repo");

  beforeAll(async () => {
    rmSync(liveRoot, { recursive: true, force: true });
    mkdirSync(liveRepo, { recursive: true });
    await runJjTest(liveRepo, "git", "init");
    writeFileSync(path.join(liveRepo, "hello.ts"), "export const a = 1;\n");
    writeFileSync(path.join(liveRepo, "remove-me.txt"), "bye\n");
    writeFileSync(path.join(liveRepo, "old-name.txt"), "same content\n");
    await runJjTest(liveRepo, "commit", "-m", "initial");

    // Working copy (@) edits: modify, add, delete, rename
    writeFileSync(path.join(liveRepo, "hello.ts"), "export const a = 2;\nexport const b = 3;\n");
    writeFileSync(path.join(liveRepo, "added.txt"), "fresh line\n");
    rmSync(path.join(liveRepo, "remove-me.txt"));
    rmSync(path.join(liveRepo, "old-name.txt"));
    writeFileSync(path.join(liveRepo, "new-name.txt"), "same content\n");
  });

  afterAll(() => {
    rmSync(liveRoot, { recursive: true, force: true });
  });

  test("lists jj working copy changes and generates side-by-side diffs", async () => {
    const touched = [path.join(liveRepo, "hello.ts")];
    const summaries = await getWorkspaceGitRepos(liveRoot, touched, 3);
    expect(summaries).toHaveLength(1);

    const repo = summaries[0]!;
    expect(repo.vcs).toBe("jj");
    expect(repo.isDirty).toBe(true);
    expect(repo.branch.length).toBeGreaterThan(0);

    const byPath = new Map(repo.files.map((f) => [f.path, f]));
    expect(byPath.get("hello.ts")).toMatchObject({
      status: "M",
      section: "working",
      touchedBySession: true,
    });
    expect(byPath.get("added.txt")).toMatchObject({ status: "A", section: "working" });
    expect(byPath.get("remove-me.txt")).toMatchObject({ status: "D", section: "working" });

    const modDiff = await getGitFileDiff(repo.absPath, "hello.ts", "working");
    expect(modDiff.additions).toBe(2);
    expect(modDiff.deletions).toBe(1);
    expect(modDiff.hunks[0]?.rows[0]?.left.kind).toBe("del");
    expect(modDiff.hunks[0]?.rows[0]?.right.kind).toBe("add");

    const addDiff = await getGitFileDiff(repo.absPath, "added.txt", "working");
    expect(addDiff.additions).toBe(1);
    expect(addDiff.deletions).toBe(0);

    const delDiff = await getGitFileDiff(repo.absPath, "remove-me.txt", "working");
    expect(delDiff.additions).toBe(0);
    expect(delDiff.deletions).toBe(1);
  });

  test("probes jj unmerged vs merged-unpushed commits and tracks per-session ownership", async () => {
    const scopeRepo = path.join(liveRoot, "scope-repo");
    rmSync(scopeRepo, { recursive: true, force: true });
    mkdirSync(scopeRepo, { recursive: true });
    await runJjTest(scopeRepo, "git", "init");
    writeFileSync(path.join(scopeRepo, "base.txt"), "base\n");
    await runJjTest(scopeRepo, "bookmark", "create", "main", "-r", "@");
    await runJjTest(scopeRepo, "new", "main", "-m", "feature A");
    writeFileSync(path.join(scopeRepo, "a.txt"), "from session A\n");

    const wcA = await getJjWorkingCopyCommit(scopeRepo);
    expect(wcA).not.toBeNull();
    expect(wcA!.isEmpty).toBe(false);
    expect(wcA!.isMutable).toBe(true);

    // Before merging to main: wcA is unmerged (*), not unpushed (↑)
    const beforeMerge = await probeWorkspaceVcs("ws-1", scopeRepo, 1);
    expect(beforeMerge.status.vcs).toBe("jj");
    expect(beforeMerge.status.hasUncommitted).toBe(true);
    expect(beforeMerge.jjRepos).toHaveLength(1);
    expect(beforeMerge.jjRepos[0]!.unmergedChangeIds.has(wcA!.changeId)).toBe(true);
    expect(beforeMerge.jjRepos[0]!.unpushedChangeIds.has(wcA!.changeId)).toBe(false);

    // After moving main onto wcA and creating empty @: wcA flips to unpushed (↑)
    await runJjTest(scopeRepo, "bookmark", "set", "main", "-r", "@");
    await runJjTest(scopeRepo, "new", "main");
    const afterMerge = await probeWorkspaceVcs("ws-1", scopeRepo, 1);
    expect(afterMerge.status.hasUncommitted).toBe(false);
    expect(afterMerge.status.hasUnpushed).toBe(true);
    expect(afterMerge.jjRepos[0]!.unmergedChangeIds.has(wcA!.changeId)).toBe(false);
    expect(afterMerge.jjRepos[0]!.unpushedChangeIds.has(wcA!.changeId)).toBe(true);

    // Store enforces single first-owner per (repo, change_id)
    const dbPath = path.join(liveRoot, "commits-test.sqlite");
    rmSync(dbPath, { force: true });
    const store = new Store(dbPath);
    try {
      const ws = store.upsertWorkspace(scopeRepo, "scope");
      const sA = store.createSession(ws.id, "Session A");
      const sB = store.createSession(ws.id, "Session B");
      expect(store.addSessionCommit(sA.id, scopeRepo, wcA!.changeId)).toBe(true);
      expect(store.addSessionCommit(sB.id, scopeRepo.toUpperCase(), wcA!.changeId)).toBe(false);
      const rows = store.listSessionCommitsForWorkspace(ws.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.sessionId).toBe(sA.id);
      expect(rows[0]?.changeId).toBe(wcA!.changeId);
    } finally {
      store.close();
    }
  });
  test("isolates scoped jj workspace probes from uncommitted changes in main and sibling workspaces", async () => {
    const mainDir = path.join(liveRoot, "iso-main");
    const wtCleanDir = path.join(liveRoot, "iso-wt-clean");
    const wtDirtyDir = path.join(liveRoot, "iso-wt-dirty");
    rmSync(mainDir, { recursive: true, force: true });
    rmSync(wtCleanDir, { recursive: true, force: true });
    rmSync(wtDirtyDir, { recursive: true, force: true });
    mkdirSync(mainDir, { recursive: true });

    await runJjTest(mainDir, "git", "init");
    writeFileSync(path.join(mainDir, "base.txt"), "base\n");
    await runJjTest(mainDir, "bookmark", "create", "main", "-r", "@");

    // Add two secondary jj workspaces branched from main
    await runJjTest(mainDir, "workspace", "add", "--name", "wt_clean", "-r", "main", wtCleanDir);
    await runJjTest(mainDir, "workspace", "add", "--name", "wt_dirty", "-r", "main", wtDirtyDir);

    // Make uncommitted changes in main (default@) and in wt_dirty, leaving wt_clean empty
    await runJjTest(mainDir, "new", "main", "-m", "main wip");
    writeFileSync(path.join(mainDir, "main-wip.txt"), "main change\n");
    writeFileSync(path.join(wtDirtyDir, "sibling-wip.txt"), "sibling change\n");

    // Unscoped probe on main sees uncommitted changes
    const mainProbe = await probeWorkspaceVcs("ws-iso", mainDir, 1);
    expect(mainProbe.status.hasUncommitted).toBe(true);

    // Scoped probe on wt_clean must NOT inherit changes from main or wt_dirty
    const cleanProbe = await probeWorkspaceVcs("ws-iso", wtCleanDir, 1, true);
    expect(cleanProbe.status.hasUncommitted).toBe(false);

    // Scoped probe on wt_dirty sees its own changes
    const dirtyProbe = await probeWorkspaceVcs("ws-iso", wtDirtyDir, 1, true);
    expect(dirtyProbe.status.hasUncommitted).toBe(true);

    // Scoped probe also detects a stacked mutable parent commit even when @ itself is empty
    await runJjTest(wtDirtyDir, "new", "-m", "empty child on top of dirty");
    const stackedProbe = await probeWorkspaceVcs("ws-iso", wtDirtyDir, 1, true);
    expect(stackedProbe.status.hasUncommitted).toBe(true);
  });

  test("abandons a mutable jj commit via abandonJjCommit", async () => {
    const abandonRepo = path.join(liveRoot, "abandon-repo");
    mkdirSync(abandonRepo, { recursive: true });
    await runJjTest(abandonRepo, "git", "init");
    writeFileSync(path.join(abandonRepo, "base.txt"), "base\n");
    await runJjTest(abandonRepo, "bookmark", "create", "main", "-r", "@");
    await runJjTest(abandonRepo, "new", "main", "-m", "throwaway commit");
    writeFileSync(path.join(abandonRepo, "scratch.txt"), "temp\n");
    const target = await getJjWorkingCopyCommit(abandonRepo);
    expect(target).not.toBeNull();

    const res = await abandonJjCommit(abandonRepo, target!.changeId);
    expect(res).toEqual({ ok: true, rev: target!.changeId });

    const log = await getRepoLog(abandonRepo, { scope: "stack" });
    expect(log.commits.some((c) => c.changeId === target!.changeId)).toBe(false);
    expect(existsSync(path.join(abandonRepo, "scratch.txt"))).toBe(false);
  });

  test("reports non-default working copies in getRepoLog and forgets workspaces", async () => {
    const mainDir = path.join(liveRoot, "wc-log-main");
    const wtDir = path.join(liveRoot, "wc-log-feature");
    rmSync(mainDir, { recursive: true, force: true });
    rmSync(wtDir, { recursive: true, force: true });
    mkdirSync(mainDir, { recursive: true });
    await runJjTest(mainDir, "git", "init");
    writeFileSync(path.join(mainDir, "base.txt"), "base\n");
    await runJjTest(mainDir, "bookmark", "create", "main", "-r", "@");
    await runJjTest(mainDir, "workspace", "add", "--name", "feature_chat", "-r", "main", wtDir);

    const before = await getRepoLog(mainDir, { scope: "stack" });
    expect(before.commits.some((c) => c.workingCopies?.includes("feature_chat"))).toBe(true);
    expect(before.commits.some((c) => c.workingCopies?.includes("default"))).toBe(false);

    const refuseDefault = await forgetJjWorkspace(mainDir, "default");
    expect(refuseDefault.ok).toBe(false);

    const forgot = await forgetJjWorkspace(mainDir, "feature_chat");
    expect(forgot).toEqual({ ok: true, workspaceName: "feature_chat" });

    const after = await getRepoLog(mainDir, { scope: "stack" });
    expect(after.commits.some((c) => c.workingCopies?.includes("feature_chat"))).toBe(false);
  });
});

describe("git worktree discovery & diffs", () => {
  const wtRoot = path.join(tmpRoot, "wt-suite");
  const mainRepo = path.join(wtRoot, "main-repo");
  const worktreeDir = path.join(wtRoot, "feature-wt");

  beforeAll(async () => {
    rmSync(wtRoot, { recursive: true, force: true });
    mkdirSync(mainRepo, { recursive: true });
    await git(mainRepo, "init");
    writeFileSync(path.join(mainRepo, "index.ts"), "export const v = 1;\n");
    await git(mainRepo, "add", ".");
    await git(mainRepo, "commit", "-m", "init");
    await git(mainRepo, "worktree", "add", "-b", "feature-wt", worktreeDir);

    // Dirty only the worktree, keep mainRepo clean
    writeFileSync(path.join(worktreeDir, "index.ts"), "export const v = 2;\n");
  });

  afterAll(() => {
    rmSync(wtRoot, { recursive: true, force: true });
  });

  test("treats a worktree root as a normal repo (not a submodule) with its own branch and diff", async () => {
    const wtRepos = await getWorkspaceGitRepos(worktreeDir, [], 3);
    expect(wtRepos).toHaveLength(1);
    const repo = wtRepos[0]!;
    expect(repo.vcs).toBe("git");
    expect(repo.isSubmodule).toBe(false);
    expect(repo.branch).toBe("feature-wt");
    expect(repo.isDirty).toBe(true);
    expect(repo.files.map((f) => f.path)).toEqual(["index.ts"]);

    const diff = await getGitFileDiff(repo.absPath, "index.ts", "unstaged");
    expect(diff.additions).toBe(1);
    expect(diff.deletions).toBe(1);

    const mainRepos = await getWorkspaceGitRepos(mainRepo, [], 3);
    expect(mainRepos[0]?.isDirty).toBe(false);
  });

  test("lists worktrees and creates deduplicated worktrees under a custom base dir", async () => {
    const listed = await listWorkspaceWorktrees(mainRepo);
    expect(listed.length).toBeGreaterThanOrEqual(2);
    expect(listed.some((w) => w.isMain)).toBe(true);
    expect(listed.some((w) => !w.isMain && w.branch === "feature-wt")).toBe(true);

    const customBase = path.join(wtRoot, "created-worktrees");
    const wt1 = await createWorkspaceWorktree(mainRepo, "add_dark_mode", customBase);
    expect(wt1.isMain).toBe(false);
    expect(wt1.branch).toBe("add_dark_mode");
    expect(wt1.path).toBe(path.resolve(customBase, "main-repo", "add_dark_mode"));

    // Creating with the same slug should auto-deduplicate to _2
    const wt2 = await createWorkspaceWorktree(mainRepo, "add_dark_mode", customBase);
    expect(wt2.branch).toBe("add_dark_mode_2");
    expect(wt2.path).toBe(path.resolve(customBase, "main-repo", "add_dark_mode_2"));

    // removeWorkspaceWorktree removes a non-main worktree (even if dirty) and refuses to touch mainRepo
    writeFileSync(path.join(wt2.path, "dirty.txt"), "uncommitted\n");
    expect(await removeWorkspaceWorktree(mainRepo, mainRepo)).toBe(false);
    expect(existsSync(mainRepo)).toBe(true);
    expect(await removeWorkspaceWorktree(mainRepo, wt2.path)).toBe(true);
    expect(existsSync(wt2.path)).toBe(false);
    const afterRemove = await listWorkspaceWorktrees(mainRepo);
    expect(afterRemove.some((w) => w.branch === "add_dark_mode_2")).toBe(false);
  });
});

describe("branch diff against main", () => {
  const branchRoot = path.join(tmpRoot, "branch-diff-suite");
  const repoDir = path.join(branchRoot, "repo");

  beforeAll(async () => {
    rmSync(branchRoot, { recursive: true, force: true });
    mkdirSync(repoDir, { recursive: true });
    await git(repoDir, "init");
    await git(repoDir, "checkout", "-b", "main");
    writeFileSync(path.join(repoDir, "shared.ts"), "export const x = 1;\n");
    writeFileSync(path.join(repoDir, "main-only.ts"), "export const m = 1;\n");
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "init main");

    // Cut feature branch and commit a change
    await git(repoDir, "checkout", "-b", "feat/cool");
    writeFileSync(path.join(repoDir, "shared.ts"), "export const x = 2;\n");
    writeFileSync(path.join(repoDir, "committed.ts"), "export const c = true;\n");
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "branch commit");

    // Advance main independently so merge-base differs from main tip
    await git(repoDir, "checkout", "main");
    writeFileSync(path.join(repoDir, "main-only.ts"), "export const m = 2;\n");
    await git(repoDir, "add", ".");
    await git(repoDir, "commit", "-m", "advance main");

    // Switch back to feature branch and add an untracked file
    await git(repoDir, "checkout", "feat/cool");
    writeFileSync(path.join(repoDir, "scratch.ts"), "export const s = 1;\n");
  });

  afterAll(() => {
    rmSync(branchRoot, { recursive: true, force: true });
  });

  test("compares feature branch against merge-base with main and includes untracked files", async () => {
    const repos = await getWorkspaceGitRepos(branchRoot, [], 3, true);
    expect(repos).toHaveLength(1);
    const repo = repos[0]!;
    expect(repo.branch).toBe("feat/cool");
    expect(repo.baseBranch).toBe("main");
    expect(repo.baseRev).toBeTruthy();
    expect(repo.isDirty).toBe(true);

    const byPath = new Map(repo.files.map((f) => [f.path, f]));
    // Unrelated commit on main should NOT appear in branch diff
    expect(byPath.has("main-only.ts")).toBe(false);
    expect(byPath.get("shared.ts")).toMatchObject({ status: "M", section: "branch" });
    expect(byPath.get("committed.ts")).toMatchObject({ status: "A", section: "branch" });
    expect(byPath.get("scratch.ts")).toMatchObject({ status: "??", section: "untracked" });

    const sharedDiff = await getGitFileDiff(
      repo.absPath,
      "shared.ts",
      "branch",
      undefined,
      repo.baseRev,
    );
    expect(sharedDiff.additions).toBe(1);
    expect(sharedDiff.deletions).toBe(1);

    const committedDiff = await getGitFileDiff(
      repo.absPath,
      "committed.ts",
      "branch",
      undefined,
      repo.baseRev,
    );
    expect(committedDiff.additions).toBe(1);
    expect(committedDiff.deletions).toBe(0);

    // With uncommittedOnly=true, committed branch changes are excluded and only working-tree changes show
    const uncommittedRepos = await getWorkspaceGitRepos(branchRoot, [], 3, false, true);
    expect(uncommittedRepos).toHaveLength(1);
    expect(uncommittedRepos[0]!.baseBranch).toBeUndefined();
    expect(uncommittedRepos[0]!.files.map((f) => f.path)).toEqual(["scratch.ts"]);
  });
});
