import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DiffLineKind,
  GitFileDiff,
  GitFileEntry,
  GitRepoSummary,
  Workspace,
} from "@lagrange/shared";
import type { LagrangeClient } from "../api";
import { usePlatform } from "../platform";

export interface ReviewComment {
  id: string;
  fileKey: string;
  displayPath: string;
  side: "old" | "new";
  startLine: number;
  endLine: number;
  text: string;
}

interface CommentDraftTarget {
  fileKey: string;
  displayPath: string;
  side: "old" | "new";
  startLine: number;
  endLine: number;
}

interface ReviewViewProps {
  client: LagrangeClient;
  workspace: Workspace;
  activeSessionId: string | null;
  compact?: boolean;
  hidden?: boolean;
  comments: ReviewComment[];
  onCommentsChange: (updater: (prev: ReviewComment[]) => ReviewComment[]) => void;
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

function CommentEditor({
  initialValue = "",
  placeholder = "Add review comment...",
  submitLabel,
  onSubmit,
  onCancel,
}: {
  initialValue?: string;
  placeholder?: string;
  submitLabel: string;
  onSubmit: (text: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initialValue);

  const commit = () => {
    const trimmed = value.trim();
    if (!trimmed) {
      return;
    }
    onSubmit(trimmed);
  };

  return (
    <div className="diff-comment-editor">
      <textarea
        autoFocus
        rows={2}
        className="diff-comment-input"
        placeholder={placeholder}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          } else if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            commit();
          }
        }}
      />
      <div className="diff-comment-editor-actions">
        <button type="button" className="secondary-btn" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="primary-btn"
          disabled={!value.trim()}
          onClick={commit}
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

interface FlatFileItem {
  repo: GitRepoSummary;
  file: GitFileEntry;
  key: string;
}

interface UnifiedDiffLine {
  kind: "context" | "add" | "del";
  oldNum?: number | null;
  newNum?: number | null;
  text: string;
}

function toUnifiedLines(rows: GitFileDiff["hunks"][number]["rows"]): UnifiedDiffLine[] {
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

function cellClass(kind: DiffLineKind, isNum: boolean, extra?: string): string {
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

function statusClass(status: string): string {
  if (status === "??" || status === "A") return "pill status-added";
  if (status === "D") return "pill status-deleted";
  if (status === "M" || status === "R" || status === "C") return "pill status-modified";
  return "pill";
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

interface DiffEntryState {
  status: "loading" | "loaded" | "error";
  diff?: GitFileDiff;
  error?: string;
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
  const [uncommittedOnly, setUncommittedOnly] = useState(false);
  const [draftTarget, setDraftTarget] = useState<CommentDraftTarget | null>(null);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);

  useEffect(() => {
    setDiffLayout(compact ? "unified" : "split");
  }, [compact]);

  const feedScrollRef = useRef<HTMLDivElement | null>(null);
  const fileCardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const reqIdRef = useRef(0);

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
          setErrorMsg(err instanceof Error ? err.message : String(err));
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
                error: err instanceof Error ? err.message : String(err),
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

  const commentsCountByFile = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of comments) {
      map.set(c.fileKey, (map.get(c.fileKey) ?? 0) + 1);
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

  const jumpFile = useCallback(
    (delta: number) => {
      if (flatFiles.length === 0) {
        return;
      }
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
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const el = feedScrollRef.current;
        if (!el) return;
        e.preventDefault();
        el.scrollBy({ top: e.key === "ArrowDown" ? 80 : -80 });
      } else if (e.key === "PageDown" || e.key === "PageUp") {
        const el = feedScrollRef.current;
        if (!el) return;
        e.preventDefault();
        const step = Math.max(120, Math.floor(el.clientHeight * 0.85));
        el.scrollBy({ top: e.key === "PageDown" ? step : -step });
      } else if (e.key === "Home" || e.key === "End") {
        const el = feedScrollRef.current;
        if (!el) return;
        e.preventDefault();
        el.scrollTop = e.key === "Home" ? 0 : el.scrollHeight;
      } else if (e.key === "r") {
        e.preventDefault();
        void loadRepos(true);
      } else if (e.key === "u") {
        e.preventDefault();
        setUncommittedOnly((v) => !v);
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

      <div className="review-feed" ref={feedScrollRef}>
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
              const displayPath = repo.relPath === "." ? file.path : `${repo.relPath}/${file.path}`;
              const fileIdx = flatIdxByKey.get(key) ?? -1;
              const isFocused = fileIdx === focusedIdx;
              const entry = diffsByKey[key];
              const diff = entry?.diff;
              const isCollapsed = Boolean(collapsedKeys[key]);
              const fileComments = comments.filter((c) => c.fileKey === key);
              const fileCommentCount = commentsCountByFile.get(key) ?? 0;

              const renderInlineComments = (
                colSpan: number,
                oldNum?: number | null,
                newNum?: number | null,
              ) => {
                const matched = fileComments.filter(
                  (c) =>
                    (c.side === "new" && newNum != null && c.endLine === newNum) ||
                    (c.side === "old" && oldNum != null && c.endLine === oldNum),
                );
                const showDraft =
                  draftTarget !== null &&
                  draftTarget.fileKey === key &&
                  ((draftTarget.side === "new" &&
                    newNum != null &&
                    draftTarget.endLine === newNum) ||
                    (draftTarget.side === "old" &&
                      oldNum != null &&
                      draftTarget.endLine === oldNum));

                if (matched.length === 0 && !showDraft) {
                  return null;
                }

                return (
                  <tr className="diff-comment-row">
                    <td colSpan={colSpan}>
                      <div className="diff-comment-stack">
                        {matched.map((c) => {
                          const tag = formatReviewLineTag(
                            c.displayPath,
                            c.side,
                            c.startLine,
                            c.endLine,
                          );
                          const isEditing = editingCommentId === c.id;
                          return (
                            <div key={c.id} className="diff-comment-card">
                              <div className="diff-comment-head">
                                <span className="diff-comment-tag">{tag}</span>
                                <div className="diff-comment-actions">
                                  {!isEditing && (
                                    <button
                                      type="button"
                                      className="diff-comment-action"
                                      onClick={() => {
                                        setDraftTarget(null);
                                        setEditingCommentId(c.id);
                                      }}
                                    >
                                      Edit
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="diff-comment-action"
                                    title="Remove comment"
                                    onClick={() =>
                                      onCommentsChange((prev) => prev.filter((x) => x.id !== c.id))
                                    }
                                  >
                                    ×
                                  </button>
                                </div>
                              </div>
                              {isEditing ? (
                                <CommentEditor
                                  key={`edit-${c.id}`}
                                  initialValue={c.text}
                                  submitLabel="Save"
                                  onSubmit={(val) => saveEditedComment(c.id, val)}
                                  onCancel={() => setEditingCommentId(null)}
                                />
                              ) : (
                                <div className="diff-comment-body">{c.text}</div>
                              )}
                            </div>
                          );
                        })}

                        {showDraft && draftTarget && (
                          <div className="diff-comment-card draft">
                            <div className="diff-comment-head">
                              <span className="diff-comment-tag">
                                {formatReviewLineTag(
                                  draftTarget.displayPath,
                                  draftTarget.side,
                                  draftTarget.startLine,
                                  draftTarget.endLine,
                                )}
                              </span>
                              <span className="diff-comment-hint">
                                Shift+click another line for range
                              </span>
                            </div>
                            <CommentEditor
                              key={`draft-${draftTarget.fileKey}-${draftTarget.side}-${draftTarget.startLine}-${draftTarget.endLine}`}
                              submitLabel="Queue Comment"
                              onSubmit={saveDraftComment}
                              onCancel={() => setDraftTarget(null)}
                            />
                          </div>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              };

              const isLineInDraft = (side: "old" | "new", num?: number | null): boolean =>
                Boolean(
                  draftTarget &&
                    draftTarget.fileKey === key &&
                    draftTarget.side === side &&
                    num != null &&
                    num >= draftTarget.startLine &&
                    num <= draftTarget.endLine,
                );

              return (
                <div
                  key={key}
                  ref={(el) => {
                    fileCardRefs.current[key] = el;
                  }}
                  className={`diff-file-card${isCollapsed ? " collapsed" : ""}${isFocused ? " focused" : ""}`}
                >
                  <div className="diff-file-card-head">
                    <button
                      type="button"
                      className="diff-file-toggle"
                      aria-expanded={!isCollapsed}
                      onClick={() => {
                        if (fileIdx >= 0) {
                          setFocusedIdx(fileIdx);
                        }
                        toggleCollapse(key);
                      }}
                      title={file.path}
                    >
                      <span className="diff-chevron">{isCollapsed ? "▸" : "▾"}</span>
                      {file.touchedBySession && (
                        <span
                          className="status-dot unread"
                          title="Touched by active session"
                        />
                      )}
                      <span className="diff-file-path">{file.path}</span>
                    </button>

                    <div className="diff-file-meta">
                      {fileCommentCount > 0 && (
                        <span className="pill green">
                          {fileCommentCount} {fileCommentCount === 1 ? "comment" : "comments"}
                        </span>
                      )}
                      {diff && !diff.isBinary && (
                        <span className="diff-file-stats">
                          <span style={{ color: "var(--green-neon)" }}>+{diff.additions}</span>{" "}
                          <span style={{ color: "#ff8a80" }}>-{diff.deletions}</span>
                        </span>
                      )}
                      <span className={statusClass(file.status)}>
                        {file.status === "??" ? "U" : file.status}
                      </span>
                      {platform.openInEditor && (
                        <button
                          type="button"
                          className="icon-btn"
                          title="Open in editor"
                          onClick={() =>
                            void platform.openInEditor?.(
                              file.absPath,
                              diff?.hunks[0]?.newStart,
                            )
                          }
                        >
                          ↗
                        </button>
                      )}
                    </div>
                  </div>

                  {!isCollapsed && (
                    <div className="diff-file-card-body">
                      {(!entry || entry.status === "loading") && (
                        <div className="diff-card-placeholder">Loading diff...</div>
                      )}
                      {entry?.status === "error" && (
                        <div className="diff-card-placeholder" style={{ color: "#ff8a80" }}>
                          {entry.error ?? "Failed to load diff"}
                        </div>
                      )}
                      {entry?.status === "loaded" && diff?.isBinary && (
                        <div className="diff-card-placeholder">
                          Binary file — diff skipped.
                        </div>
                      )}
                      {entry?.status === "loaded" && diff?.isTooLarge && (
                        <div className="diff-card-placeholder">
                          Diff skipped ({(diff.totalLines ?? diff.additions + diff.deletions).toLocaleString()} lines exceeds 1,000-line limit).
                        </div>
                      )}
                      {entry?.status === "loaded" &&
                        diff &&
                        !diff.isBinary &&
                        !diff.isTooLarge &&
                        diff.hunks.length === 0 && (
                        <div className="diff-card-placeholder">
                          No line changes in this diff.
                        </div>
                      )}
                      {entry?.status === "loaded" &&
                        diff &&
                        !diff.isBinary &&
                        !diff.isTooLarge &&
                        diff.hunks.map((hunk, hIdx) => (
                          <div key={hIdx} className="diff-hunk">
                            <div className="diff-hunk-header">{hunk.header}</div>
                            <div className="diff-table-scroll">
                              {diffLayout === "unified" ? (
                                <table className="diff-table diff-table-unified">
                                  <tbody>
                                    {toUnifiedLines(hunk.rows).map((line, rIdx) => {
                                      const side: "old" | "new" =
                                        line.kind === "del" ? "old" : "new";
                                      const num = side === "old" ? line.oldNum : line.newNum;
                                      const selected = isLineInDraft(side, num);
                                      return (
                                        <Fragment key={rIdx}>
                                          <tr className={selected ? "diff-row-selected" : undefined}>
                                            <td
                                              className={cellClass(
                                                line.kind,
                                                true,
                                                num ? "diff-num-clickable" : undefined,
                                              )}
                                              title={
                                                num
                                                  ? "Click to comment (Shift+click for range)"
                                                  : undefined
                                              }
                                              onClick={(e) =>
                                                handleLineClick(e, key, displayPath, side, num)
                                              }
                                            >
                                              {num ?? ""}
                                            </td>
                                            <td className={cellClass(line.kind, false, "diff-sign")}>
                                              {line.kind === "add"
                                                ? "+"
                                                : line.kind === "del"
                                                  ? "-"
                                                  : " "}
                                            </td>
                                            <td className={cellClass(line.kind, false)}>
                                              {line.text}
                                            </td>
                                          </tr>
                                          {renderInlineComments(
                                            3,
                                            line.kind === "del" ? line.oldNum : null,
                                            line.kind === "del" ? null : line.newNum,
                                          )}
                                        </Fragment>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              ) : (
                                <table className="diff-table">
                                  <tbody>
                                    {hunk.rows.map((row, rIdx) => {
                                      const leftSelected = isLineInDraft("old", row.left.num);
                                      const rightSelected = isLineInDraft("new", row.right.num);
                                      return (
                                        <Fragment key={rIdx}>
                                          <tr
                                            className={
                                              leftSelected || rightSelected
                                                ? "diff-row-selected"
                                                : undefined
                                            }
                                          >
                                            <td
                                              className={cellClass(
                                                row.left.kind,
                                                true,
                                                row.left.num ? "diff-num-clickable" : undefined,
                                              )}
                                              title={
                                                row.left.num
                                                  ? "Click to comment on old line (Shift+click for range)"
                                                  : undefined
                                              }
                                              onClick={(e) =>
                                                handleLineClick(
                                                  e,
                                                  key,
                                                  displayPath,
                                                  "old",
                                                  row.left.num,
                                                )
                                              }
                                            >
                                              {row.left.num ?? ""}
                                            </td>
                                            <td
                                              className={cellClass(
                                                row.left.kind,
                                                false,
                                                "diff-divider",
                                              )}
                                            >
                                              {row.left.text}
                                            </td>
                                            <td
                                              className={cellClass(
                                                row.right.kind,
                                                true,
                                                row.right.num ? "diff-num-clickable" : undefined,
                                              )}
                                              title={
                                                row.right.num
                                                  ? "Click to comment on line (Shift+click for range)"
                                                  : undefined
                                              }
                                              onClick={(e) =>
                                                handleLineClick(
                                                  e,
                                                  key,
                                                  displayPath,
                                                  "new",
                                                  row.right.num,
                                                )
                                              }
                                            >
                                              {row.right.num ?? ""}
                                            </td>
                                            <td className={cellClass(row.right.kind, false)}>
                                              {row.right.text}
                                            </td>
                                          </tr>
                                          {renderInlineComments(4, row.left.num, row.right.num)}
                                        </Fragment>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              )}
                            </div>
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              );
            })}
          </section>
        ))}
      </div>
    </div>
  );
}
