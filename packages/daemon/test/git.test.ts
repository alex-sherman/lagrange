import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { discoverGitRepos, getGitFileDiff, getWorkspaceGitRepos } from "../src/git";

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
    expect(untrackedDiff.isUntracked).toBe(true);
    expect(untrackedDiff.additions).toBe(1);
  });
});
