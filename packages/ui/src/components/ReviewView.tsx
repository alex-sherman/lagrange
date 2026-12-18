import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorMessage, type GitRepoSummary, type Workspace } from "@lagrange/shared";
import type { LagrangeClient } from "../api";
import { usePlatform } from "../platform";
import { handleScrollKey, isTypingTarget } from "../utils";
import { ReviewFileCard } from "./ReviewFileCard";
import { ReviewFileTree } from "./ReviewFileTree";
import {
  buildRepoFileTree,
  formatReviewLineTag,
  formatReviewPrompt,
  type CommentDraftTarget,
  type DiffEntryState,
  type FlatFileItem,
  type ReviewComment,
} from "./review-utils";

export { formatReviewLineTag, formatReviewPrompt, type ReviewComment };

interface ReviewViewProps {
  client: LagrangeClient;
  workspace: Workspace;
  activeSessionId: string | null;
  compact?: boolean;
  hidden?: boolean;
  comments: ReviewComment[];
  onCommentsChange: (updater: (prev: ReviewComment[]) => ReviewComment[]) => void;
}

export function ReviewView({
  client,
  workspace,
  activeSessionId,
  compact = false,
  hidden = false,
  comments,
  onCommentsChange,
}: ReviewViewProps) {
  const platform = usePlatform();
  const [repos, setRepos] = useState<GitRepoSummary[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [diffsByKey, setDiffsByKey] = useState<Record<string, DiffEntryState>>({});
  const [collapsedKeys, setCollapsedKeys] = useState<Record<string, boolean>>({});
  const [focusedIdx, setFocusedIdx] = useState(0);
  const [diffLayout, setDiffLayout] = useState<"split" | "unified">(compact ? "unified" : "split");
  const [treeOpen, setTreeOpen] = useState(!compact);
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [uncommittedOnly, setUncommittedOnly] = useState(false);
  const [draftTarget, setDraftTarget] = useState<CommentDraftTarget | null>(null);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);

  useEffect(() => {
    setDiffLayout(compact ? "unified" : "split");
    setTreeOpen(!compact);
  }, [compact]);

  const feedScrollRef = useRef<HTMLDivElement | null>(null);
  const fileCardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const reqIdRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  const ignoreScrollSyncUntilRef = useRef(0);

  const loadRepos = useCallback(
    async (forceRefresh = false) => {
      const reqId = ++reqIdRef.current;
      setLoadingRepos(true);
      setErrorMsg(null);
      try {
        const data = await client.getGitRepos(
          workspace.id,
          activeSessionId ?? undefined,
          forceRefresh,
          uncommittedOnly,
        );
        if (reqId === reqIdRef.current) {
          setRepos(data);
          setDiffsByKey({});
        }
      } catch (err) {
        if (reqId === reqIdRef.current) {
          setErrorMsg(errorMessage(err));
        }
      } finally {
        if (reqId === reqIdRef.current) {
          setLoadingRepos(false);
        }
      }
    },
    [client, workspace.id, activeSessionId, uncommittedOnly],
  );

  useEffect(() => {
    void loadRepos();
  }, [loadRepos]);

  const visibleRepos = useMemo(() => repos.filter((r) => r.isDirty), [repos]);

  const flatFiles = useMemo<FlatFileItem[]>(() => {
    const out: FlatFileItem[] = [];
    for (const repo of visibleRepos) {
      for (const file of repo.files) {
        out.push({
          repo,
          file,
          key: `${repo.absPath}::${file.section}::${file.path}`,
        });
      }
    }
    return out;
  }, [visibleRepos]);

  const flatIdxByKey = useMemo(() => {
    const map = new Map<string, number>();
    flatFiles.forEach((item, idx) => map.set(item.key, idx));
    return map;
  }, [flatFiles]);

  const repoTrees = useMemo(
    () =>
      visibleRepos.map((repo) => ({
        repo,
        nodes: buildRepoFileTree(repo, flatIdxByKey),
      })),
    [visibleRepos, flatIdxByKey],
  );

  useEffect(() => {
    setFocusedIdx((prev) => {
      if (flatFiles.length === 0) {
        return 0;
      }
      return Math.min(prev, flatFiles.length - 1);
    });
  }, [flatFiles.length]);

  const isCardVisible = useCallback(
    (idx: number): boolean => {
      const feedEl = feedScrollRef.current;
      const item = flatFiles[idx];
      if (!feedEl || !item) {
        return false;
      }
      const cardEl = fileCardRefs.current[item.key];
      if (!cardEl) {
        return false;
      }
      const feedRect = feedEl.getBoundingClientRect();
      const cardRect = cardEl.getBoundingClientRect();
      return cardRect.bottom > feedRect.top + 4 && cardRect.top < feedRect.bottom - 4;
    },
    [flatFiles],
  );

  const findVisibleFileIndex = useCallback(
    (edge: "top" | "bottom"): number => {
      if (flatFiles.length === 0) {
        return 0;
      }
      let firstVisible = -1;
      let lastVisible = -1;
      for (let i = 0; i < flatFiles.length; i++) {
        if (isCardVisible(i)) {
          if (firstVisible === -1) {
            firstVisible = i;
          }
          lastVisible = i;
        }
      }
      if (edge === "top") {
        return firstVisible !== -1 ? firstVisible : 0;
      }
      return lastVisible !== -1 ? lastVisible : flatFiles.length - 1;
    },
    [flatFiles, isCardVisible],
  );

  const resolveActiveFileIndex = useCallback((): number => {
    if (isCardVisible(focusedIdx)) {
      return focusedIdx;
    }
    const topIdx = findVisibleFileIndex("top");
    setFocusedIdx(topIdx);
    return topIdx;
  }, [focusedIdx, isCardVisible, findVisibleFileIndex]);

  // Fetch all file diffs in bounded parallel batches so every expanded file renders cleanly.
  useEffect(() => {
    if (flatFiles.length === 0) {
      return;
    }
    let cancelled = false;
    const queue = [...flatFiles];
    const concurrency = 6;

    setDiffsByKey((prev) => {
      const next = { ...prev };
      for (const item of flatFiles) {
        if (!next[item.key]) {
          next[item.key] = { status: "loading" };
        }
      }
      return next;
    });

    const runWorker = async () => {
      while (!cancelled && queue.length > 0) {
        const item = queue.shift();
        if (!item) break;
        try {
          const diff = await client.getGitDiff(
            workspace.id,
            item.repo.absPath,
            item.file.path,
            item.file.section,
            item.file.oldPath,
            item.repo.baseRev,
          );
          if (!cancelled) {
            setDiffsByKey((prev) => ({
              ...prev,
              [item.key]: { status: "loaded", diff },
            }));
          }
        } catch (err) {
          if (!cancelled) {
            setDiffsByKey((prev) => ({
              ...prev,
              [item.key]: {
                status: "error",
                error: errorMessage(err),
              },
            }));
          }
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(concurrency, flatFiles.length) },
      () => void runWorker(),
    );
    void Promise.all(workers);

    return () => {
      cancelled = true;
    };
  }, [client, workspace.id, flatFiles]);

  const toggleCollapse = useCallback((key: string) => {
    setCollapsedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const allCollapsed = useMemo(
    () => flatFiles.length > 0 && flatFiles.every((f) => Boolean(collapsedKeys[f.key])),
    [flatFiles, collapsedKeys],
  );

  const toggleAllCollapsed = useCallback(() => {
    if (allCollapsed) {
      setCollapsedKeys({});
    } else {
      const next: Record<string, boolean> = {};
      for (const item of flatFiles) {
        next[item.key] = true;
      }
      setCollapsedKeys(next);
    }
  }, [allCollapsed, flatFiles]);

  const commentsByFile = useMemo(() => {
    const map = new Map<string, ReviewComment[]>();
    for (const c of comments) {
      const list = map.get(c.fileKey);
      if (list) {
        list.push(c);
      } else {
        map.set(c.fileKey, [c]);
      }
    }
    return map;
  }, [comments]);

  const handleLineClick = useCallback(
    (
      e: React.MouseEvent,
      fileKey: string,
      displayPath: string,
      side: "old" | "new",
      lineNum: number | null | undefined,
    ) => {
      if (!lineNum) {
        return;
      }
      setEditingCommentId(null);
      if (
        e.shiftKey &&
        draftTarget &&
        draftTarget.fileKey === fileKey &&
        draftTarget.side === side
      ) {
        setDraftTarget({
          ...draftTarget,
          startLine: Math.min(draftTarget.startLine, lineNum),
          endLine: Math.max(draftTarget.endLine, lineNum),
        });
        return;
      }
      setDraftTarget({
        fileKey,
        displayPath,
        side,
        startLine: lineNum,
        endLine: lineNum,
      });
    },
    [draftTarget],
  );

  const saveDraftComment = useCallback(
    (trimmed: string) => {
      if (!draftTarget) {
        return;
      }
      const next: ReviewComment = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        fileKey: draftTarget.fileKey,
        displayPath: draftTarget.displayPath,
        side: draftTarget.side,
        startLine: draftTarget.startLine,
        endLine: draftTarget.endLine,
        text: trimmed,
      };
      onCommentsChange((prev) => [...prev, next]);
      setDraftTarget(null);
    },
    [draftTarget, onCommentsChange],
  );

  const saveEditedComment = useCallback(
    (id: string, trimmed: string) => {
      onCommentsChange((prev) => prev.map((c) => (c.id === id ? { ...c, text: trimmed } : c)));
      setEditingCommentId(null);
    },
    [onCommentsChange],
  );

  const jumpToFile = useCallback(
    (key: string, idx: number) => {
      ignoreScrollSyncUntilRef.current = performance.now() + 200;
      if (idx >= 0) {
        setFocusedIdx(idx);
      }
      setCollapsedKeys((prev) => (prev[key] ? { ...prev, [key]: false } : prev));
      if (compact) {
        setTreeOpen(false);
      }
      requestAnimationFrame(() => {
        fileCardRefs.current[key]?.scrollIntoView({
          behavior: "auto",
          block: "start",
        });
      });
    },
    [compact],
  );

  const handleFeedScroll = useCallback(() => {
    if (performance.now() < ignoreScrollSyncUntilRef.current) {
      return;
    }
    if (scrollRafRef.current !== null) {
      return;
    }
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const topIdx = findVisibleFileIndex("top");
      setFocusedIdx((prev) => (prev === topIdx ? prev : topIdx));
    });
  }, [findVisibleFileIndex]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const jumpFile = useCallback(
    (delta: number) => {
      if (flatFiles.length === 0) {
        return;
      }
      ignoreScrollSyncUntilRef.current = performance.now() + 200;
      if (!isCardVisible(focusedIdx)) {
        const next = findVisibleFileIndex(delta < 0 ? "top" : "bottom");
        setFocusedIdx(next);
        const target = flatFiles[next];
        if (target) {
          fileCardRefs.current[target.key]?.scrollIntoView({
            behavior: "auto",
            block: "nearest",
          });
        }
        return;
      }
      const next = Math.max(0, Math.min(flatFiles.length - 1, focusedIdx + delta));
      if (next === focusedIdx) {
        return;
      }
      setFocusedIdx(next);
      const target = flatFiles[next];
      if (target) {
        fileCardRefs.current[target.key]?.scrollIntoView({
          behavior: "auto",
          block: "start",
        });
      }
    },
    [flatFiles, focusedIdx, isCardVisible, findVisibleFileIndex],
  );

  // Keyboard navigation in Review mode:
  // j/k (or ←/→) next/prev file, ↑/↓ & PgUp/PgDn scroll feed, Enter collapse file, Ctrl+Enter collapse all, o open focused file, r refresh
  useEffect(() => {
    if (hidden) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === "Enter") {
        if (flatFiles.length === 0) {
          return;
        }
        e.preventDefault();
        toggleAllCollapsed();
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }

      if (e.key === "ArrowRight" || e.key === "j" || e.key === "ArrowLeft" || e.key === "k") {
        if (flatFiles.length === 0) {
          return;
        }
        e.preventDefault();
        jumpFile(e.key === "ArrowRight" || e.key === "j" ? 1 : -1);
      } else if (e.key === "Enter") {
        if (flatFiles.length === 0) {
          return;
        }
        const idx = resolveActiveFileIndex();
        const item = flatFiles[idx];
        if (!item) {
          return;
        }
        e.preventDefault();
        const cardEl = fileCardRefs.current[item.key];
        const feedEl = feedScrollRef.current;
        const wasScrolledPastHead = Boolean(
          cardEl && feedEl && cardEl.getBoundingClientRect().top < feedEl.getBoundingClientRect().top,
        );
        toggleCollapse(item.key);
        if (wasScrolledPastHead && cardEl) {
          requestAnimationFrame(() => {
            cardEl.scrollIntoView({ behavior: "auto", block: "start" });
          });
        }
      } else if (handleScrollKey(e, feedScrollRef.current, { homeEnd: true })) {
        return;
      } else if (e.key === "r") {
        e.preventDefault();
        void loadRepos(true);
      } else if (e.key === "u") {
        e.preventDefault();
        setUncommittedOnly((v) => !v);
      } else if (e.key === "f") {
        if (flatFiles.length > 0) {
          e.preventDefault();
          setTreeOpen((v) => !v);
        }
      } else if (e.key === "o") {
        if (flatFiles.length === 0) {
          return;
        }
        const idx = resolveActiveFileIndex();
        const item = flatFiles[idx];
        if (item && platform.openInEditor) {
          e.preventDefault();
          const line = diffsByKey[item.key]?.diff?.hunks[0]?.newStart;
          void platform.openInEditor(item.file.absPath, line);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    hidden,
    flatFiles,
    jumpFile,
    resolveActiveFileIndex,
    toggleCollapse,
    toggleAllCollapsed,
    loadRepos,
    platform,
    diffsByKey,
  ]);

  return (
    <div
      className={`review-view${compact ? " compact" : ""}`}
      style={hidden ? { display: "none" } : undefined}
    >
      <div className="review-toolbar">
        <div className="review-toolbar-summary">
          {loadingRepos
            ? "Scanning repositories..."
            : flatFiles.length === 0
              ? "Working tree clean"
              : `${flatFiles.length} changed ${flatFiles.length === 1 ? "file" : "files"} across ${visibleRepos.length} ${visibleRepos.length === 1 ? "repo" : "repos"}`}
        </div>
        <div className="review-toolbar-actions">
          <button
            type="button"
            className="secondary-btn"
            title="Toggle uncommitted changes only vs branch diff against main (u)"
            onClick={() => setUncommittedOnly((v) => !v)}
          >
            {uncommittedOnly ? "Diff: Uncommitted" : "Diff: vs Main"}
          </button>
          {flatFiles.length > 0 && (
            <>
              <button
                type="button"
                className={`secondary-btn${treeOpen ? " active" : ""}`}
                title="Toggle file tree (f)"
                onClick={() => setTreeOpen((v) => !v)}
              >
                Files
              </button>
              <button
                type="button"
                className="secondary-btn"
                onClick={() => setDiffLayout((m) => (m === "split" ? "unified" : "split"))}
              >
                {diffLayout === "split" ? "Unified" : "Side-by-Side"}
              </button>
              <button
                type="button"
                className="secondary-btn"
                onClick={toggleAllCollapsed}
              >
                {allCollapsed ? "Expand All" : "Collapse All"}
              </button>
            </>
          )}
          <button
            type="button"
            className="secondary-btn"
            onClick={() => void loadRepos(true)}
            disabled={loadingRepos}
          >
            Refresh
          </button>
        </div>
      </div>

      <div className="review-body">
        {treeOpen && flatFiles.length > 0 && (
          <ReviewFileTree
            repoTrees={repoTrees}
            focusedIdx={focusedIdx}
            collapsedDirs={collapsedDirs}
            commentsByFile={commentsByFile}
            onToggleDir={(dirId) =>
              setCollapsedDirs((prev) => ({ ...prev, [dirId]: !prev[dirId] }))
            }
            onSelectFile={jumpToFile}
          />
        )}

        <div className="review-feed" ref={feedScrollRef} onScroll={handleFeedScroll}>
          {errorMsg && (
            <div className="connect-error" style={{ margin: "4px 0" }}>
              {errorMsg}
            </div>
          )}

          {visibleRepos.length === 0 && !errorMsg && (
            <div className="empty-state">
              <div>
                {loadingRepos
                  ? "Scanning repositories..."
                  : "All discovered repositories are clean."}
              </div>
              {!compact && (
                <div style={{ fontSize: 12 }}>
                  Press <span className="kbd">Ctrl+G</span> to return to Chat.
                </div>
              )}
            </div>
          )}

          {visibleRepos.map((repo) => (
            <section key={repo.id} className="review-repo-group">
              <div className="review-repo-banner">
                <div className="repo-name" title={repo.absPath}>
                  {repo.relPath === "." ? repo.name : repo.relPath}
                </div>
                <div className="repo-badges">
                  {repo.vcs === "jj" && <span className="pill jj">jj</span>}
                  {repo.isSubmodule && <span className="pill sub">sub</span>}
                  <span className="pill">
                    {repo.baseBranch ? `${repo.branch} vs ${repo.baseBranch}` : repo.branch}
                  </span>
                  <span className="pill green">{repo.changedCount}</span>
                </div>
              </div>

              {repo.files.map((file) => {
                const key = `${repo.absPath}::${file.section}::${file.path}`;
                const displayPath =
                  repo.relPath === "." ? file.path : `${repo.relPath}/${file.path}`;
                const fileIdx = flatIdxByKey.get(key) ?? -1;
                return (
                  <ReviewFileCard
                    key={key}
                    fileKey={key}
                    file={file}
                    displayPath={displayPath}
                    fileIdx={fileIdx}
                    isFocused={fileIdx === focusedIdx}
                    isCollapsed={Boolean(collapsedKeys[key])}
                    diffLayout={diffLayout}
                    entry={diffsByKey[key]}
                    fileComments={commentsByFile.get(key) ?? []}
                    draftTarget={draftTarget}
                    editingCommentId={editingCommentId}
                    canOpenInEditor={Boolean(platform.openInEditor)}
                    onRegisterRef={(el) => {
                      fileCardRefs.current[key] = el;
                    }}
                    onToggleCollapse={() => {
                      if (fileIdx >= 0) {
                        setFocusedIdx(fileIdx);
                      }
                      toggleCollapse(key);
                    }}
                    onOpenInEditor={(line) => void platform.openInEditor?.(file.absPath, line)}
                    onLineClick={(e, side, num) => handleLineClick(e, key, displayPath, side, num)}
                    onStartEditComment={(commentId) => {
                      setDraftTarget(null);
                      setEditingCommentId(commentId);
                    }}
                    onCancelEditComment={() => setEditingCommentId(null)}
                    onSaveEditedComment={saveEditedComment}
                    onRemoveComment={(commentId) =>
                      onCommentsChange((prev) => prev.filter((x) => x.id !== commentId))
                    }
                    onSaveDraftComment={saveDraftComment}
                    onCancelDraftComment={() => setDraftTarget(null)}
                  />
                );
              })}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
