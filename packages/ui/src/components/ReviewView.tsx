import type React from "react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  errorMessage,
  isImagePath,
  type GitCommitSummary,
  type GitRepoSummary,
  type Workspace,
} from "@lagrange/shared";
import type { LagrangeClient } from "../api";
import { useMobileDrawers } from "../hooks/useMobileDrawers";
import { usePlatform } from "../platform";
import { handleScrollKey, isTypingTarget } from "../utils";
import { ReviewFileCard } from "./ReviewFileCard";
import { ReviewFileTree } from "./ReviewFileTree";
import {
  buildRepoFileTree,
  computeCommitGraph,
  formatReviewLineTag,
  formatReviewPrompt,
  type CommentDraftTarget,
  type DiffEntryState,
  type DiffTreeNode,
  type FlatFileItem,
  type ReviewComment,
} from "./review-utils";

export { formatReviewLineTag, formatReviewPrompt, type ReviewComment };

const EMPTY_COMMENTS: ReviewComment[] = [];

interface ReviewViewProps {
  client: LagrangeClient;
  workspace: Workspace;
  activeSessionId: string | null;
  compact?: boolean;
  comments: ReviewComment[];
  onCommentsChange: (updater: (prev: ReviewComment[]) => ReviewComment[]) => void;
  onSelectSessionId?: (sessionId: string) => void;
  onTreeOpenChange?: (open: boolean) => void;
  onClose?: () => void;
}

export const ReviewView = memo(function ReviewView({
  client,
  workspace,
  activeSessionId,
  compact = false,
  comments,
  onCommentsChange,
  onSelectSessionId,
  onTreeOpenChange,
  onClose,
}: ReviewViewProps) {
  const platform = usePlatform();
  const [repos, setRepos] = useState<GitRepoSummary[]>([]);
  const [selectedRepoId, setSelectedRepoId] = useState<string | null>(null);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [diffsByKey, setDiffsByKey] = useState<Record<string, DiffEntryState>>({});
  const [collapsedKeys, setCollapsedKeys] = useState<Record<string, boolean>>({});
  const [observerNonce, setObserverNonce] = useState(0);
  const [focusedIdx, setFocusedIdx] = useState(0);
  const [diffLayout, setDiffLayout] = useState<"split" | "unified">(compact ? "unified" : "split");
  const [treeOpen, setTreeOpen] = useState(!compact);
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [uncommittedOnly, setUncommittedOnly] = useState(false);
  const [selectedRev, setSelectedRev] = useState<string | null>(null);
  const [logScope, setLogScope] = useState<"stack" | "history">("stack");
  const [logCommits, setLogCommits] = useState<GitCommitSummary[]>([]);
  const [logHasMore, setLogHasMore] = useState(false);
  const [loadingLog, setLoadingLog] = useState(false);
  const [committing, setCommitting] = useState(false);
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
  const diffEpochRef = useRef(0);
  const requestedKeysRef = useRef<Set<string>>(new Set());
  const pendingQueueRef = useRef<FlatFileItem[]>([]);
  const activeWorkersRef = useRef(0);
  const flatFilesByKeyRef = useRef<Map<string, FlatFileItem>>(new Map());
  const collapsedKeysRef = useRef<Record<string, boolean>>(collapsedKeys);
  collapsedKeysRef.current = collapsedKeys;

  const logReqIdRef = useRef(0);

  const loadLog = useCallback(
    async (repoPath: string, scope: "stack" | "history", offset = 0) => {
      const reqId = ++logReqIdRef.current;
      setLoadingLog(true);
      try {
        const res = await client.getGitLog(workspace.id, repoPath, scope, 40, offset);
        if (reqId === logReqIdRef.current) {
          setLogCommits((prev) => (offset > 0 ? [...prev, ...res.commits] : res.commits));
          setLogHasMore(res.hasMore);
        }
      } catch {
        if (reqId === logReqIdRef.current && offset === 0) {
          setLogCommits([]);
          setLogHasMore(false);
        }
      } finally {
        if (reqId === logReqIdRef.current) {
          setLoadingLog(false);
        }
      }
    },
    [client, workspace.id],
  );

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
          selectedRev ?? undefined,
        );
        if (reqId === reqIdRef.current) {
          setRepos(data);
          setSelectedRepoId((prev) =>
            prev && data.some((r) => r.id === prev) ? prev : (data[0]?.id ?? null),
          );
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
    [client, workspace.id, activeSessionId, uncommittedOnly, selectedRev],
  );

  useEffect(() => {
    setSelectedRepoId(null);
    setSelectedRev(null);
    setLogScope("stack");
    setLogCommits([]);
    setLogHasMore(false);
  }, [workspace.id, activeSessionId]);

  useEffect(() => {
    void loadRepos();
  }, [loadRepos]);

  const activeRepo = useMemo(() => {
    if (repos.length === 0) {
      return null;
    }
    if (selectedRepoId) {
      const match = repos.find((r) => r.id === selectedRepoId);
      if (match) {
        return match;
      }
    }
    return repos[0] ?? null;
  }, [repos, selectedRepoId]);

  const activeJjRepo = activeRepo?.vcs === "jj" ? activeRepo : null;

  const handleSelectRepo = useCallback((repoId: string) => {
    setSelectedRepoId(repoId);
    setSelectedRev(null);
    setLogScope("stack");
    setLogCommits([]);
    setLogHasMore(false);
    setFocusedIdx(0);
    setCollapsedDirs({});
    if (feedScrollRef.current) {
      feedScrollRef.current.scrollTop = 0;
    }
  }, []);

  useEffect(() => {
    if (!activeJjRepo) {
      logReqIdRef.current += 1;
      setLogCommits([]);
      setLogHasMore(false);
      setLoadingLog(false);
      return;
    }
    void loadLog(activeJjRepo.absPath, logScope, 0);
  }, [activeJjRepo?.absPath, logScope, loadLog]);

  const graphLayout = useMemo(() => computeCommitGraph(logCommits), [logCommits]);
  const selectedCommit = useMemo(
    () => (selectedRev ? logCommits.find((c) => c.commitId === selectedRev) ?? null : null),
    [selectedRev, logCommits],
  );

  const canCommitJj = useMemo(() => {
    if (!activeJjRepo) {
      return false;
    }
    if (selectedCommit) {
      return (
        selectedCommit.isMutable &&
        !selectedCommit.isEmpty &&
        !selectedCommit.bookmarks.includes("main") &&
        !selectedCommit.bookmarks.includes("master")
      );
    }
    return activeJjRepo.isDirty;
  }, [activeJjRepo, selectedCommit]);

  const handleCommitToMain = useCallback(async () => {
    if (!activeJjRepo || committing) {
      return;
    }
    setCommitting(true);
    setErrorMsg(null);
    try {
      await client.commitJjToMain(workspace.id, activeJjRepo.absPath, selectedRev ?? undefined);
      setSelectedRev(null);
      setUncommittedOnly(false);
      void loadRepos(true);
      void loadLog(activeJjRepo.absPath, logScope, 0);
    } catch (err) {
      setErrorMsg(errorMessage(err));
      void loadRepos(true);
      void loadLog(activeJjRepo.absPath, logScope, 0);
    } finally {
      setCommitting(false);
    }
  }, [activeJjRepo, committing, client, workspace.id, selectedRev, loadRepos, loadLog, logScope]);

  const handleCheckoutCommit = useCallback(
    async (commitId: string) => {
      if (!activeJjRepo || committing) {
        return;
      }
      setCommitting(true);
      setErrorMsg(null);
      try {
        await client.checkoutJjCommit(workspace.id, activeJjRepo.absPath, commitId);
        setSelectedRev(null);
        setUncommittedOnly(false);
        void loadRepos(true);
        void loadLog(activeJjRepo.absPath, logScope, 0);
      } catch (err) {
        setErrorMsg(errorMessage(err));
      } finally {
        setCommitting(false);
      }
    },
    [activeJjRepo, committing, client, workspace.id, loadRepos, loadLog, logScope],
  );

  const handleRebaseCommit = useCallback(
    async (sourceCommitId: string, destCommitId: string) => {
      if (!activeJjRepo || committing) {
        return;
      }
      setCommitting(true);
      setErrorMsg(null);
      try {
        await client.rebaseJjCommit(
          workspace.id,
          activeJjRepo.absPath,
          sourceCommitId,
          destCommitId,
        );
        void loadRepos(true);
        void loadLog(activeJjRepo.absPath, logScope, 0);
      } catch (err) {
        setErrorMsg(errorMessage(err));
        void loadRepos(true);
        void loadLog(activeJjRepo.absPath, logScope, 0);
      } finally {
        setCommitting(false);
      }
    },
    [activeJjRepo, committing, client, workspace.id, loadRepos, loadLog, logScope],
  );

  const handleAbandonCommit = useCallback(
    async (commitId: string) => {
      if (!activeJjRepo || committing) {
        return;
      }
      setCommitting(true);
      setErrorMsg(null);
      try {
        await client.abandonJjCommit(workspace.id, activeJjRepo.absPath, commitId);
        setSelectedRev((prev) => (prev === commitId ? null : prev));
        void loadRepos(true);
        void loadLog(activeJjRepo.absPath, logScope, 0);
      } catch (err) {
        setErrorMsg(errorMessage(err));
        void loadRepos(true);
        void loadLog(activeJjRepo.absPath, logScope, 0);
      } finally {
        setCommitting(false);
      }
    },
    [activeJjRepo, committing, client, workspace.id, loadRepos, loadLog, logScope],
  );

  const handleForgetWorkspace = useCallback(
    async (workspaceName: string) => {
      if (!activeJjRepo || committing) {
        return;
      }
      setCommitting(true);
      setErrorMsg(null);
      try {
        await client.forgetJjWorkspace(workspace.id, activeJjRepo.absPath, workspaceName);
        void loadRepos(true);
        void loadLog(activeJjRepo.absPath, logScope, 0);
      } catch (err) {
        setErrorMsg(errorMessage(err));
        void loadRepos(true);
        void loadLog(activeJjRepo.absPath, logScope, 0);
      } finally {
        setCommitting(false);
      }
    },
    [activeJjRepo, committing, client, workspace.id, loadRepos, loadLog, logScope],
  );

  const { treeNodes, flatFiles } = useMemo(() => {
    if (!activeRepo || !activeRepo.isDirty) {
      return { treeNodes: [] as DiffTreeNode[], flatFiles: [] as FlatFileItem[] };
    }
    const { nodes, files } = buildRepoFileTree(activeRepo, 0);
    return { treeNodes: nodes, flatFiles: files };
  }, [activeRepo]);

  flatFilesByKeyRef.current = useMemo(
    () => new Map(flatFiles.map((item) => [item.key, item])),
    [flatFiles],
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

  const pumpDiffQueue = useCallback(() => {
    const maxConcurrent = 6;
    while (activeWorkersRef.current < maxConcurrent && pendingQueueRef.current.length > 0) {
      const item = pendingQueueRef.current.shift();
      if (!item) {
        break;
      }
      const epoch = diffEpochRef.current;
      activeWorkersRef.current += 1;
      void (async () => {
        try {
          const diff = await client.getGitDiff(
            workspace.id,
            item.repo.absPath,
            item.file.path,
            item.file.section,
            item.file.oldPath,
            item.repo.baseRev,
            item.repo.rev,
          );
          if (epoch === diffEpochRef.current) {
            setDiffsByKey((prev) => ({
              ...prev,
              [item.key]: { status: "loaded", diff },
            }));
          }
        } catch (err) {
          if (epoch === diffEpochRef.current) {
            setDiffsByKey((prev) => ({
              ...prev,
              [item.key]: {
                status: "error",
                error: errorMessage(err),
              },
            }));
          }
        } finally {
          if (epoch === diffEpochRef.current) {
            activeWorkersRef.current -= 1;
            pumpDiffQueue();
          }
        }
      })();
    }
  }, [client, workspace.id]);

  const requestDiff = useCallback(
    (key: string, priority: "high" | "normal" = "normal") => {
      if (requestedKeysRef.current.has(key)) {
        return;
      }
      const item = flatFilesByKeyRef.current.get(key);
      if (!item) {
        return;
      }
      requestedKeysRef.current.add(key);
      if (priority === "high") {
        pendingQueueRef.current.unshift(item);
      } else {
        pendingQueueRef.current.push(item);
      }
      pumpDiffQueue();
    },
    [pumpDiffQueue],
  );

  // Reset in-flight queue whenever the repo/file list changes.
  useEffect(() => {
    diffEpochRef.current += 1;
    requestedKeysRef.current.clear();
    pendingQueueRef.current = [];
    activeWorkersRef.current = 0;
  }, [client, workspace.id, flatFiles]);

  // Lazily fetch diffs as file cards approach the review viewport.
  useEffect(() => {
    if (flatFiles.length === 0) {
      return;
    }
    const root = feedScrollRef.current;
    if (!root) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) {
            continue;
          }
          const key = entry.target.getAttribute("data-file-key");
          if (key && !collapsedKeysRef.current[key]) {
            requestDiff(key, "normal");
          }
        }
      },
      { root, rootMargin: "1400px 0px", threshold: 0 },
    );

    for (const item of flatFiles) {
      const el = fileCardRefs.current[item.key];
      if (el) {
        observer.observe(el);
      }
    }

    return () => observer.disconnect();
  }, [flatFiles, observerNonce, requestDiff]);

  const toggleCollapse = useCallback(
    (key: string) => {
      const expanding = Boolean(collapsedKeysRef.current[key]);
      setCollapsedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
      if (expanding) {
        requestDiff(key, "high");
      }
    },
    [requestDiff],
  );

  const allCollapsed = useMemo(
    () => flatFiles.length > 0 && flatFiles.every((f) => Boolean(collapsedKeys[f.key])),
    [flatFiles, collapsedKeys],
  );

  const toggleAllCollapsed = useCallback(() => {
    if (allCollapsed) {
      setCollapsedKeys({});
      setObserverNonce((n) => n + 1);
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

  const handleRegisterCardRef = useCallback((key: string, el: HTMLDivElement | null) => {
    fileCardRefs.current[key] = el;
  }, []);

  const handleToggleCardCollapse = useCallback(
    (key: string, fileIdx: number) => {
      if (fileIdx >= 0) {
        setFocusedIdx(fileIdx);
      }
      toggleCollapse(key);
    },
    [toggleCollapse],
  );

  const handleOpenInEditor = useCallback(
    (absPath: string, line?: number) => {
      void platform.openInEditor?.(absPath, line);
    },
    [platform],
  );

  const handleStartEditComment = useCallback((commentId: string) => {
    setDraftTarget(null);
    setEditingCommentId(commentId);
  }, []);

  const handleCancelEditComment = useCallback(() => {
    setEditingCommentId(null);
  }, []);

  const handleRemoveComment = useCallback(
    (commentId: string) => {
      onCommentsChange((prev) => prev.filter((x) => x.id !== commentId));
    },
    [onCommentsChange],
  );

  const handleCancelDraftComment = useCallback(() => {
    setDraftTarget(null);
  }, []);

  const jumpToFile = useCallback(
    (key: string, idx: number) => {
      ignoreScrollSyncUntilRef.current = performance.now() + 200;
      if (idx >= 0) {
        setFocusedIdx(idx);
      }
      setCollapsedKeys((prev) => (prev[key] ? { ...prev, [key]: false } : prev));
      requestDiff(key, "high");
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
    [compact, requestDiff],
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
        if (!collapsedKeysRef.current[target.key]) {
          requestDiff(target.key, "high");
        }
        fileCardRefs.current[target.key]?.scrollIntoView({
          behavior: "auto",
          block: "start",
        });
      }
    },
    [flatFiles, focusedIdx, isCardVisible, findVisibleFileIndex, requestDiff],
  );

  // Keyboard navigation in Review mode:
  // j/k (or ←/→) next/prev file, ↑/↓ & PgUp/PgDn scroll feed, Enter collapse file, Ctrl+Enter collapse all, Ctrl+Alt+M merge, o open focused file, r refresh
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === "m") {
        if (!activeJjRepo || !canCommitJj || committing || loadingRepos) {
          return;
        }
        e.preventDefault();
        void handleCommitToMain();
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

      if (e.key === "Escape") {
        if (!draftTarget && !editingCommentId) {
          e.preventDefault();
          if (compact && treeOpen) {
            setTreeOpen(false);
          } else {
            onClose?.();
          }
        }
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
        if (activeJjRepo) {
          void loadLog(activeJjRepo.absPath, logScope, 0);
        }
      } else if (e.key === "u") {
        e.preventDefault();
        setSelectedRev(null);
        setUncommittedOnly((v) => !v);
      } else if ((e.key === "[" || e.key === "]") && logCommits.length > 0) {
        e.preventDefault();
        const curIdx = selectedRev ? logCommits.findIndex((c) => c.commitId === selectedRev) : -1;
        if (e.key === "]") {
          const nextIdx = curIdx < 0 ? 0 : Math.min(logCommits.length - 1, curIdx + 1);
          setSelectedRev(logCommits[nextIdx]?.commitId ?? null);
        } else if (curIdx > 0) {
          setSelectedRev(logCommits[curIdx - 1]?.commitId ?? null);
        } else {
          setSelectedRev(null);
        }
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
    flatFiles,
    jumpFile,
    resolveActiveFileIndex,
    toggleCollapse,
    toggleAllCollapsed,
    loadRepos,
    loadLog,
    activeJjRepo,
    canCommitJj,
    committing,
    loadingRepos,
    handleCommitToMain,
    logScope,
    logCommits,
    selectedRev,
    platform,
    diffsByKey,
    draftTarget,
    editingCommentId,
    compact,
    treeOpen,
    onClose,
  ]);

  const hasCommitLog = Boolean(activeJjRepo && logCommits.length > 0);
  const canShowSidebar = flatFiles.length > 0 || hasCommitLog;

  const treeDrawerWidth =
    typeof window !== "undefined" ? Math.min(window.innerWidth * 0.84, 310) : 310;
  const treeDrawer = useMobileDrawers({
    isCompact: compact,
    disabled: !canShowSidebar,
    artifactsOpen: treeOpen,
    hasActiveSession: canShowSidebar,
    rightDrawerWidth: treeDrawerWidth,
    onSetArtifactsOpen: setTreeOpen,
  });

  useEffect(() => {
    onTreeOpenChange?.(compact && canShowSidebar && (treeOpen || treeDrawer.anyDrawerDragging));
  }, [onTreeOpenChange, compact, canShowSidebar, treeOpen, treeDrawer.anyDrawerDragging]);

  useEffect(() => {
    return () => onTreeOpenChange?.(false);
  }, [onTreeOpenChange]);

  const fileCountLabel = `${flatFiles.length} changed ${flatFiles.length === 1 ? "file" : "files"}`;
  const summaryText = loadingRepos
    ? repos.length > 1
      ? "Scanning..."
      : "Scanning repositories..."
    : selectedCommit
      ? `${selectedCommit.changeId}: ${fileCountLabel}`
      : flatFiles.length === 0
        ? repos.length > 1
          ? "Clean"
          : "Working tree clean"
        : fileCountLabel;

  return (
    <div className={`review-view${compact ? " compact" : ""}`}>
      <div className="review-toolbar">
        <div className="review-toolbar-summary">
          {repos.length > 1 && activeRepo && (
            <select
              className="review-repo-select"
              aria-label="Repository"
              value={activeRepo.id}
              onChange={(e) => handleSelectRepo(e.target.value)}
            >
              {repos.map((r) => {
                const label = r.relPath === "." ? r.name : r.relPath;
                return (
                  <option key={r.id} value={r.id}>
                    {r.changedCount > 0 ? `${label} (${r.changedCount})` : label}
                  </option>
                );
              })}
            </select>
          )}
          <span>{summaryText}</span>
        </div>
        <div className="review-toolbar-actions">
          {!hasCommitLog && (
            <button
              type="button"
              className="secondary-btn"
              title="Toggle uncommitted changes only vs branch diff against main (u)"
              onClick={() => setUncommittedOnly((v) => !v)}
            >
              {uncommittedOnly ? "Diff: Uncommitted" : "Diff: vs Main"}
            </button>
          )}
          {canShowSidebar && (
            <button
              type="button"
              className={`secondary-btn${treeOpen ? " active" : ""}`}
              title="Toggle file tree (f)"
              onClick={() => setTreeOpen((v) => !v)}
            >
              Files
            </button>
          )}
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
          {activeJjRepo && canCommitJj && (
            <button
              type="button"
              className="secondary-btn"
              title={`Rebase ${selectedCommit ? selectedCommit.changeId : "@"} onto ${activeJjRepo.baseBranch ?? "main"}, move bookmark, push, and update (Ctrl+Alt+M)`}
              onClick={() => void handleCommitToMain()}
              disabled={committing || loadingRepos}
            >
              {committing ? "Merging..." : "Merge"}
            </button>
          )}
          <button
            type="button"
            className="secondary-btn"
            onClick={() => {
              void loadRepos(true);
              if (activeJjRepo) {
                void loadLog(activeJjRepo.absPath, logScope, 0);
              }
            }}
            disabled={loadingRepos}
          >
            Refresh
          </button>
        </div>
      </div>

      <div
        className="review-body"
        onTouchStart={treeDrawer.handleTouchStart}
        onTouchMove={treeDrawer.handleTouchMove}
        onTouchEnd={treeDrawer.handleTouchEnd}
        onTouchCancel={treeDrawer.handleTouchEnd}
      >
        {compact && canShowSidebar && (treeOpen || treeDrawer.anyDrawerDragging) && (
          <div
            className={`sidebar-backdrop review-tree-backdrop${treeDrawer.anyDrawerDragging ? " dragging" : ""}`}
            style={{ opacity: treeDrawer.backdropOpacity }}
            onClick={() => setTreeOpen(false)}
            aria-hidden="true"
          />
        )}
        {canShowSidebar && (compact || treeOpen) && (
          <ReviewFileTree
            className={
              compact
                ? `${treeOpen ? "open" : ""}${treeDrawer.artifactsDragPx !== null ? " dragging" : ""}`.trim()
                : undefined
            }
            style={
              compact && treeDrawer.artifactsDragPx !== null
                ? {
                    transform: `translateX(${treeDrawer.artifactsDrawerWidth - treeDrawer.artifactsDragPx}px)`,
                  }
                : undefined
            }
            ariaHidden={compact && !treeOpen}
            nodes={treeNodes}
            focusedIdx={focusedIdx}
            collapsedDirs={collapsedDirs}
            commentsByFile={commentsByFile}
            onToggleDir={(dirId) =>
              setCollapsedDirs((prev) => ({ ...prev, [dirId]: !prev[dirId] }))
            }
            onSelectFile={jumpToFile}
            commitLog={
              activeJjRepo && logCommits.length > 0
                ? {
                    rows: graphLayout.rows,
                    laneCount: graphLayout.laneCount,
                    activeSessionId,
                    selectedRev,
                    uncommittedOnly,
                    scope: logScope,
                    hasMore: logHasMore,
                    loading: loadingLog,
                    onSelectVsMain: () => {
                      setSelectedRev(null);
                      setUncommittedOnly(false);
                    },
                    onSelectWorkingCopy: () => {
                      setSelectedRev(null);
                      setUncommittedOnly(true);
                    },
                    onSelectCommit: (commitId) => {
                      setSelectedRev(commitId);
                    },
                    onCheckoutCommit: (commitId) => {
                      void handleCheckoutCommit(commitId);
                    },
                    onRebaseCommit: (sourceCommitId, destCommitId) => {
                      void handleRebaseCommit(sourceCommitId, destCommitId);
                    },
                    onAbandonCommit: (commitId) => {
                      void handleAbandonCommit(commitId);
                    },
                    onForgetWorkspace: (workspaceName) => {
                      void handleForgetWorkspace(workspaceName);
                    },
                    onSelectSession: onSelectSessionId,
                    onSetScope: setLogScope,
                    onLoadMore: () =>
                      void loadLog(activeJjRepo.absPath, "history", logCommits.length),
                  }
                : undefined
            }
          />
        )}

        <div className="review-feed" ref={feedScrollRef} onScroll={handleFeedScroll} tabIndex={-1}>
          {errorMsg && (
            <div className="connect-error" style={{ margin: "4px 0" }}>
              {errorMsg}
            </div>
          )}

          {flatFiles.length === 0 && !errorMsg && (
            <div className="empty-state">
              <div>
                {loadingRepos
                  ? "Scanning repositories..."
                  : selectedCommit
                    ? "No file changes in this commit."
                    : activeRepo
                      ? "Working tree is clean."
                      : "All discovered repositories are clean."}
              </div>
              {!compact && (
                <div style={{ fontSize: 12 }}>
                  Press <span className="kbd">Ctrl+G</span> to return to Chat.
                </div>
              )}
            </div>
          )}

          {activeRepo && flatFiles.length > 0 && (
            <section key={activeRepo.id} className="review-repo-group">
              <div className="review-repo-banner">
                <div className="repo-name" title={activeRepo.absPath}>
                  {activeRepo.relPath === "." ? activeRepo.name : activeRepo.relPath}
                </div>
                <div className="repo-badges">
                  {activeRepo.vcs === "jj" && <span className="pill jj">jj</span>}
                  {activeRepo.isSubmodule && <span className="pill sub">sub</span>}
                  <span className="pill">
                    {activeRepo.baseBranch
                      ? `${activeRepo.branch} vs ${activeRepo.baseBranch}`
                      : activeRepo.branch}
                  </span>
                  <span className="pill green">{activeRepo.changedCount}</span>
                </div>
              </div>

              {flatFiles.map(({ file, key }, fileIdx) => {
                const displayPath =
                  activeRepo.relPath === "." ? file.path : `${activeRepo.relPath}/${file.path}`;
                const fileComments = commentsByFile.get(key) ?? EMPTY_COMMENTS;
                const cardDraftTarget = draftTarget?.fileKey === key ? draftTarget : null;
                const cardEditingCommentId =
                  editingCommentId && fileComments.some((c) => c.id === editingCommentId)
                    ? editingCommentId
                    : null;
                const showImageDiff = isImagePath(file.path);
                const isAdded = file.status === "A" || file.status === "??" || file.section === "untracked";
                const isDeleted = file.status === "D";
                const beforeImageUrl =
                  showImageDiff && !isAdded
                    ? client.getGitFileBlobUrl(
                        workspace.id,
                        activeRepo.absPath,
                        file.path,
                        "before",
                        file.section,
                        file.oldPath,
                        activeRepo.baseRev,
                        activeRepo.rev,
                      )
                    : null;
                const afterImageUrl =
                  showImageDiff && !isDeleted
                    ? client.getGitFileBlobUrl(
                        workspace.id,
                        activeRepo.absPath,
                        file.path,
                        "after",
                        file.section,
                        file.oldPath,
                        activeRepo.baseRev,
                        activeRepo.rev,
                      )
                    : null;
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
                    beforeImageUrl={beforeImageUrl}
                    afterImageUrl={afterImageUrl}
                    fileComments={fileComments}
                    draftTarget={cardDraftTarget}
                    editingCommentId={cardEditingCommentId}
                    canOpenInEditor={Boolean(platform.openInEditor)}
                    onRegisterRef={handleRegisterCardRef}
                    onToggleCollapse={handleToggleCardCollapse}
                    onOpenInEditor={handleOpenInEditor}
                    onLineClick={handleLineClick}
                    onStartEditComment={handleStartEditComment}
                    onCancelEditComment={handleCancelEditComment}
                    onSaveEditedComment={saveEditedComment}
                    onRemoveComment={handleRemoveComment}
                    onSaveDraftComment={saveDraftComment}
                    onCancelDraftComment={handleCancelDraftComment}
                  />
                );
              })}
            </section>
          )}
        </div>
      </div>
    </div>
  );
});
