import { describe, expect, test } from "bun:test";
import type { GitCommitSummary, GitRepoSummary, SessionEvent } from "@lagrange/shared";
import * as THREE from "three";
import { strToU8, zipSync } from "three/examples/jsm/libs/fflate.module.js";
import { buildTimeline, formatToolDuration } from "../src/components/chat-timeline";
import {
  clearComposerDraft,
  getComposerDraftKey,
  loadComposerDraft,
  saveComposerDraft,
} from "../src/components/composer-drafts";
import { buildHtmlPreviewSrcDoc } from "../src/components/HtmlPreviewBlock";
import { parseLagrangeConvUrl } from "../src/platform";
import {
  buildRepoFileTree,
  computeCommitGraph,
  formatReviewLineTag,
  formatReviewPrompt,
  toUnifiedLines,
} from "../src/components/review-utils";
import { collectExplodeParts, parseThreeMfExplodeMetadata } from "../src/components/StlViewer";
import { resolveSessionVcsStatus } from "../src/components/VcsIndicators";
import { resolveSessionAssetSrc } from "../src/utils";

describe("chat-timeline", () => {
  test("groups consecutive tool calls, updates in-place by toolCallId, and tracks timing", () => {
    const events: SessionEvent[] = [
      { seq: 1, sessionId: "s1", ts: 1000, type: "user_message", text: "Fix bug" },
      {
        seq: 2,
        sessionId: "s1",
        ts: 1100,
        type: "tool_call",
        toolCallId: "tc-1",
        title: "read_file app.ts",
        status: "in_progress",
      },
      {
        seq: 3,
        sessionId: "s1",
        ts: 1550,
        type: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
      },
      {
        seq: 4,
        sessionId: "s1",
        ts: 1600,
        type: "tool_call",
        toolCallId: "tc-2",
        title: "ask_question",
        status: "completed",
      },
      {
        seq: 5,
        sessionId: "s1",
        ts: 1700,
        type: "tool_call",
        toolCallId: "tc-3",
        title: "edit_file app.ts",
        status: "in_progress",
      },
      {
        seq: 6,
        sessionId: "s1",
        ts: 2100,
        type: "tool_call_update",
        toolCallId: "tc-3",
        title: "Edited app.ts",
        status: "completed",
      },
      { seq: 7, sessionId: "s1", ts: 2200, type: "agent_message_chunk", text: "Done " },
      { seq: 8, sessionId: "s1", ts: 2250, type: "agent_message_chunk", text: "now." },
    ];

    const timeline = buildTimeline(events);
    expect(timeline).toHaveLength(3);
    expect(timeline[0]).toMatchObject({ kind: "user", text: "Fix bug" });
    expect(timeline[1]).toMatchObject({
      kind: "tools",
      calls: [
        {
          toolCallId: "tc-1",
          title: "read_file app.ts",
          status: "completed",
          startedAt: 1100,
          finishedAt: 1550,
        },
        {
          toolCallId: "tc-3",
          title: "Edited app.ts",
          status: "completed",
          startedAt: 1700,
          finishedAt: 2100,
        },
      ],
    });
    expect(timeline[2]).toMatchObject({ kind: "assistant", text: "Done now." });
  });

  test("omits startedAt for already-completed synthetic transcript tool calls", () => {
    const events: SessionEvent[] = [
      {
        seq: 1,
        sessionId: "s1",
        ts: 5000,
        type: "tool_call",
        toolCallId: "transcript-1",
        title: "read_file foo.ts",
        status: "completed",
      },
    ];
    const timeline = buildTimeline(events);
    expect(timeline[0]?.kind).toBe("tools");
    if (timeline[0]?.kind === "tools") {
      expect(timeline[0].calls[0]?.startedAt).toBeUndefined();
      expect(timeline[0].calls[0]?.finishedAt).toBeUndefined();
    }
  });

  test("formats tool durations cleanly across ms, s, and m", () => {
    expect(formatToolDuration(42)).toBe("42ms");
    expect(formatToolDuration(1460)).toBe("1.5s");
    expect(formatToolDuration(75_000)).toBe("1m 15s");
  });

  test("renders notice items for abnormal turn_end stopReasons and ignores end_turn/error", () => {
    const events: SessionEvent[] = [
      { seq: 1, sessionId: "s1", ts: 1000, type: "user_message", text: "Run" },
      { seq: 2, sessionId: "s1", ts: 1100, type: "turn_end", stopReason: "cancelled" },
      { seq: 3, sessionId: "s1", ts: 1200, type: "turn_end", stopReason: "max_tokens" },
      { seq: 4, sessionId: "s1", ts: 1300, type: "turn_end", stopReason: "auto_compact" },
      { seq: 5, sessionId: "s1", ts: 1400, type: "turn_end", stopReason: "end_turn" },
      { seq: 6, sessionId: "s1", ts: 1500, type: "turn_end", stopReason: "error" },
    ];
    const items = buildTimeline(events);
    expect(items).toEqual([
      { kind: "user", key: 1, text: "Run", attachments: undefined },
      { kind: "notice", key: 2, label: "Turn cancelled" },
      { kind: "notice", key: 3, label: "Stopped (max tokens)" },
      { kind: "notice", key: 4, label: "Auto-compacted context" },
    ]);
  });
});

describe("review-utils", () => {
  test("compacts single-child directory chains and sorts dirs before files", () => {
    const repo: GitRepoSummary = {
      id: "r1",
      name: "lagrange",
      relPath: ".",
      absPath: "C:\\Code\\lagrange",
      vcs: "git",
      branch: "main",
      isSubmodule: false,
      isDirty: true,
      changedCount: 3,
      files: [
        {
          path: "README.md",
          absPath: "C:\\Code\\lagrange\\README.md",
          status: "M",
          section: "unstaged",
          touchedBySession: false,
        },
        {
          path: "packages/daemon/src/server.ts",
          absPath: "C:\\Code\\lagrange\\packages\\daemon\\src\\server.ts",
          status: "M",
          section: "unstaged",
          touchedBySession: true,
        },
        {
          path: "packages/daemon/src/config.ts",
          absPath: "C:\\Code\\lagrange\\packages\\daemon\\src\\config.ts",
          status: "A",
          section: "staged",
          touchedBySession: false,
        },
      ],
    };

    const { nodes: tree, files } = buildRepoFileTree(repo);
    expect(tree).toHaveLength(2);
    expect(tree[0]!.kind).toBe("dir");
    if (tree[0]!.kind === "dir") {
      expect(tree[0]!.name).toBe("packages/daemon/src");
      expect(tree[0]!.children.map((c) => c.name)).toEqual(["config.ts", "server.ts"]);
      expect(tree[0]!.children.map((c) => (c.kind === "file" ? c.fileIdx : -1))).toEqual([0, 1]);
    }
    expect(tree[1]!.kind).toBe("file");
    expect(tree[1]!.name).toBe("README.md");
    if (tree[1]!.kind === "file") {
      expect(tree[1]!.fileIdx).toBe(2);
    }
    expect(files.map((f) => f.file.path)).toEqual([
      "packages/daemon/src/config.ts",
      "packages/daemon/src/server.ts",
      "README.md",
    ]);
  });

  test("formats review line tags and multi-line review prompts", () => {
    expect(formatReviewLineTag("src/app.ts", "new", 12, 12)).toBe("src/app.ts:12");
    expect(formatReviewLineTag("src/app.ts", "old", 4, 8)).toBe("src/app.ts:4-8 (old)");
    expect(
      formatReviewPrompt([
        {
          id: "c1",
          fileKey: "k1",
          displayPath: "src/app.ts",
          side: "new",
          startLine: 10,
          endLine: 12,
          text: "Extract helper\nKeep it pure",
        },
      ]),
    ).toBe("Review comments:\n\n- `src/app.ts:10-12`: Extract helper\n  Keep it pure");
  });

  test("converts side-by-side rows into unified diff lines", () => {
    const unified = toUnifiedLines([
      {
        left: { kind: "context", num: 1, text: "a" },
        right: { kind: "context", num: 1, text: "a" },
      },
      {
        left: { kind: "del", num: 2, text: "old" },
        right: { kind: "add", num: 2, text: "new" },
      },
    ]);
    expect(unified).toEqual([
      { kind: "context", oldNum: 1, newNum: 1, text: "a" },
      { kind: "del", oldNum: 2, text: "old" },
      { kind: "add", newNum: 2, text: "new" },
    ]);
  });
});

describe("resolveSessionAssetSrc", () => {
  const buildUrl = (sid: string, name: string) => `/sessions/${sid}/artifacts/file?name=${name}`;

  test("preserves http/data URLs and normalizes brain, file://, and workspace paths", () => {
    expect(resolveSessionAssetSrc(buildUrl, "s1", "https://example.com/a.png")).toBe(
      "https://example.com/a.png",
    );
    expect(
      resolveSessionAssetSrc(
        buildUrl,
        "s1",
        "file:///C:/Users/Vector/.gemini/antigravity/brain/conv-1/model.stl",
      ),
    ).toBe("/sessions/s1/artifacts/file?name=model.stl");
    expect(
      resolveSessionAssetSrc(buildUrl, "s1", "file:///C:/Code/sofle/Case/left.stl"),
    ).toBe("/sessions/s1/artifacts/file?name=C:/Code/sofle/Case/left.stl");
    expect(resolveSessionAssetSrc(buildUrl, "s1", "./renders/case.stl")).toBe(
      "/sessions/s1/artifacts/file?name=renders/case.stl",
    );
  });
});

describe("composer-drafts", () => {
  test("isolates drafts per conversation and per draft workspace, and clears cleanly", () => {
    const k1 = getComposerDraftKey({ id: "sess-1", workspaceId: "ws-a" });
    const k2 = getComposerDraftKey({ id: "sess-2", workspaceId: "ws-a" });
    const d1 = getComposerDraftKey({ id: "draft", workspaceId: "ws-a" });
    const d2 = getComposerDraftKey({ id: "draft", workspaceId: "ws-b" });

    expect(k1).toBe("sess-1");
    expect(d1).toBe("draft:ws-a");
    expect(d2).toBe("draft:ws-b");

    saveComposerDraft(k1, { text: "hello session 1", attachments: [] });
    saveComposerDraft(k2, { text: "hello session 2", attachments: [] });
    saveComposerDraft(d1, { text: "new prompt for ws-a", attachments: [] });

    expect(loadComposerDraft(k1).text).toBe("hello session 1");
    expect(loadComposerDraft(k2).text).toBe("hello session 2");
    expect(loadComposerDraft(d1).text).toBe("new prompt for ws-a");
    expect(loadComposerDraft(d2).text).toBe("");

    clearComposerDraft(k1);
    expect(loadComposerDraft(k1).text).toBe("");
    expect(loadComposerDraft(k2).text).toBe("hello session 2");

    clearComposerDraft(k2);
    clearComposerDraft(d1);
  });
});

describe("buildHtmlPreviewSrcDoc", () => {
  test("wraps HTML fragments with a document shell and optional resize script", () => {
    const fragment = "<div class=\"card\">Hello</div>";
    const wrapped = buildHtmlPreviewSrcDoc(fragment, "preview-1");
    expect(wrapped).toContain("<!DOCTYPE html>");
    expect(wrapped).toContain(fragment);
    expect(wrapped).toContain("lagrange-html-preview-height");
    expect(wrapped).toContain("preview-1");
    expect(wrapped).toContain("body{display:flow-root;}");
    expect(wrapped).toContain("if(!(h>0)&&d){h=d.scrollHeight;}");

    const staticWrapped = buildHtmlPreviewSrcDoc(fragment);
    expect(staticWrapped).toContain(fragment);
    expect(staticWrapped).not.toContain("lagrange-html-preview-height");
  });

  test("preserves full HTML documents and injects resize script before </body>", () => {
    const doc = "<!DOCTYPE html><html><body><h1>Demo</h1></body></html>";
    const injected = buildHtmlPreviewSrcDoc(doc, "preview-2");
    expect(injected).toContain("<h1>Demo</h1>");
    expect(injected).toContain("lagrange-html-preview-height");
    expect(injected.endsWith("</body></html>")).toBe(true);
    expect(buildHtmlPreviewSrcDoc(doc)).toBe(doc);
  });
});

describe("computeCommitGraph", () => {
  const makeCommit = (
    commitId: string,
    parentIds: string[],
    extra?: Partial<GitCommitSummary>,
  ): GitCommitSummary => ({
    changeId: commitId.slice(0, 8),
    commitId,
    description: `commit ${commitId}`,
    author: "Dev",
    timestamp: "2026-12-24 00:00:00",
    bookmarks: [],
    isWorkingCopy: false,
    isEmpty: false,
    isMutable: true,
    parentIds,
    ...extra,
  });

  test("assigns lanes for linear, sibling branch, and multi-parent merge commits", () => {
    const commits = [
      makeCommit("merge", ["featA", "featB"], { isWorkingCopy: true }),
      makeCommit("featA", ["base"]),
      makeCommit("featB", ["base"]),
      makeCommit("base", [], { isMutable: false, bookmarks: ["main"] }),
    ];

    const layout = computeCommitGraph(commits);
    expect(layout.laneCount).toBe(2);
    expect(layout.rows.map((r) => ({ id: r.commit.commitId, lane: r.lane }))).toEqual([
      { id: "merge", lane: 0 },
      { id: "featA", lane: 0 },
      { id: "featB", lane: 1 },
      { id: "base", lane: 0 },
    ]);

    const mergeOut = layout.rows[0]!.edges.filter((e) => e.kind === "bottom-out");
    expect(mergeOut).toHaveLength(2);
    expect(mergeOut.map((e) => e.toLane)).toEqual([0, 1]);

    const featBOut = layout.rows[2]!.edges.filter((e) => e.kind === "bottom-out");
    expect(featBOut).toHaveLength(1);
    expect(featBOut[0]).toMatchObject({ fromLane: 1, toLane: 0 });

    const baseIn = layout.rows[3]!.edges.filter((e) => e.kind === "top-in");
    expect(baseIn).toHaveLength(1);
    expect(baseIn[0]).toMatchObject({ fromLane: 0, toLane: 0 });
  });
});

describe("resolveSessionVcsStatus", () => {
  const mainWs = { id: "ws1", path: "/repo" };
  const mainSession = { id: "s1", workspaceId: "ws1", cwd: "/repo" };
  const worktreeSession = { id: "s1", workspaceId: "ws1", cwd: "/worktrees/feat" };

  test("inherits workspace hasUnpushed for jj sessions while keeping hasUncommitted per-session", () => {
    const vcsStatusByWs = {
      ws1: { workspaceId: "ws1", hasUncommitted: true, hasUnpushed: true, vcs: "jj" as const },
    };
    expect(
      resolveSessionVcsStatus({ session: mainSession, workspace: mainWs, vcsStatusBySession: {}, vcsStatusByWs }),
    ).toEqual({
      hasUncommitted: false,
      hasUnpushed: true,
    });
    expect(
      resolveSessionVcsStatus({
        session: mainSession,
        workspace: mainWs,
        vcsStatusBySession: { s1: { sessionId: "s1", hasUncommitted: true, hasUnpushed: false } },
        vcsStatusByWs,
      }),
    ).toEqual({
      hasUncommitted: true,
      hasUnpushed: true,
    });
    expect(
      resolveSessionVcsStatus({
        session: mainSession,
        workspace: mainWs,
        vcsStatusBySession: {},
        vcsStatusByWs: {
          ws1: { workspaceId: "ws1", hasUncommitted: true, hasUnpushed: false, vcs: "jj" as const },
        },
      }),
    ).toBeUndefined();
  });

  test("falls back to full workspace status for git sessions", () => {
    const vcsStatusByWs = {
      ws1: { workspaceId: "ws1", hasUncommitted: true, hasUnpushed: false, vcs: "git" as const },
    };
    expect(
      resolveSessionVcsStatus({ session: mainSession, workspace: mainWs, vcsStatusBySession: {}, vcsStatusByWs }),
    ).toEqual(vcsStatusByWs.ws1);
  });

  test("does not fall back to main workspace status for git worktree sessions", () => {
    const vcsStatusByWs = {
      ws1: { workspaceId: "ws1", hasUncommitted: true, hasUnpushed: true, vcs: "git" as const },
    };
    expect(
      resolveSessionVcsStatus({
        session: worktreeSession,
        workspace: mainWs,
        vcsStatusBySession: {},
        vcsStatusByWs,
      }),
    ).toBeUndefined();
    expect(
      resolveSessionVcsStatus({
        session: worktreeSession,
        workspace: mainWs,
        vcsStatusBySession: { s1: { sessionId: "s1", hasUncommitted: false, hasUnpushed: false } },
        vcsStatusByWs,
      }),
    ).toEqual({ sessionId: "s1", hasUncommitted: false, hasUnpushed: false });
  });
});

describe("parseThreeMfExplodeMetadata", () => {
  test("extracts XML-escaped lagrange:explode vectors and ignores malformed entries", () => {
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
      '  <metadata name="lagrange:explode">{&quot;GPU&quot;: [0, -80, 0], &quot;Core&quot;: [0, 0, 0], &quot;Bad&quot;: [1, 2]}</metadata>',
      "</model>",
    ].join("\n");
    const zipped = zipSync({ "3D/3dmodel.model": strToU8(xml) });
    const map = parseThreeMfExplodeMetadata(zipped.buffer as ArrayBuffer);

    expect(map.size).toBe(2);
    expect(map.get("GPU")?.toArray()).toEqual([0, -80, 0]);
    expect(map.get("Core")?.toArray()).toEqual([0, 0, 0]);
    expect(map.has("Bad")).toBe(false);
  });

  test("returns an empty map for non-ZIP or metadata-less buffers", () => {
    const nonZip = new TextEncoder().encode("solid test\nendsolid test\n");
    expect(parseThreeMfExplodeMetadata(nonZip.buffer as ArrayBuffer).size).toBe(0);
  });
});

describe("collectExplodeParts", () => {
  test("unwraps GLTFLoader Object3D root wrapper and reads userData.explode vectors", () => {
    const scene = new THREE.Group();
    const gltfRoot = new THREE.Object3D();
    gltfRoot.name = "__lagrange_3mf_root__";
    gltfRoot.rotation.x = -Math.PI / 2;

    const partA = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10));
    partA.name = "Shell";
    partA.userData = { explode: [0, 0, -25] };

    const partB = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10));
    partB.name = "Bezel";
    partB.userData = { explode: [0, 0, 35] };

    gltfRoot.add(partA, partB);
    scene.add(gltfRoot);
    scene.updateMatrixWorld(true);

    const parts = collectExplodeParts(scene, new THREE.Vector3(0, 0, 0));
    expect(parts).toHaveLength(2);
    expect(parts[0]?.object).toBe(partA);
    expect(parts[0]?.offset.toArray()).toEqual([0, 0, -25]);
    expect(parts[1]?.object).toBe(partB);
    expect(parts[1]?.offset.toArray()).toEqual([0, 0, 35]);
  });
});

describe("parseLagrangeConvUrl", () => {
  test("extracts session id from lagrange://conv/{id} and ignores non-conv URLs", () => {
    expect(parseLagrangeConvUrl("lagrange://conv/30694186-3c0d-4e75-ab78-bcd769017d0c")).toBe(
      "30694186-3c0d-4e75-ab78-bcd769017d0c",
    );
    expect(parseLagrangeConvUrl("LAGRANGE://CONV/abc-123/?foo=bar#hash")).toBe("abc-123");
    expect(parseLagrangeConvUrl("lagrange://pair?u=http://localhost&t=secret")).toBeNull();
    expect(parseLagrangeConvUrl("lagrange://conv/")).toBeNull();
    expect(parseLagrangeConvUrl("https://example.com/conv/abc")).toBeNull();
  });
});
