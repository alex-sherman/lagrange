import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DiffLineKind,
  GitFileDiff,
  GitFileEntry,
  GitFileSection,
  GitRepoSummary,
  Workspace,
} from "@lagrange/shared";
import type { LagrangeClient } from "../api";
import { usePlatform } from "../platform";

interface ReviewViewProps {
  client: LagrangeClient;
  workspace: Workspace;
  activeSessionId: string | null;
  refreshTick: number;
  compact?: boolean;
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

interface FlatFileItem {
  repo: GitRepoSummary;
  file: GitFileEntry;
  key: string;
}

const WORKING_SECTIONS: { label: string; key: GitFileSection }[] = [
  { label: "Working Copy", key: "working" },
  { label: "Staged", key: "staged" },
  { label: "Unstaged", key: "unstaged" },
  { label: "Untracked", key: "untracked" },
];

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

export function ReviewView({
  client,
  workspace,
  activeSessionId,
  refreshTick,
  compact = false,
}: ReviewViewProps) {
  const platform = usePlatform();
  const [repos, setRepos] = useState<GitRepoSummary[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [showFilesMobile, setShowFilesMobile] = useState(true);
  const [diff, setDiff] = useState<GitFileDiff | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [activeHunkIdx, setActiveHunkIdx] = useState(0);
  const hunkRefs = useRef<(HTMLDivElement | null)[]>([]);
  const diffScrollRef = useRef<HTMLDivElement | null>(null);
  const reqIdRef = useRef(0);

  const loadRepos = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoadingRepos(true);
    setErrorMsg(null);
    try {
      const data = await client.getGitRepos(workspace.id, activeSessionId ?? undefined);
      if (reqId === reqIdRef.current) {
        setRepos(data);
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
  }, [client, workspace.id, activeSessionId]);

  useEffect(() => {
    void loadRepos();
  }, [loadRepos, refreshTick]);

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

  const selectedItem = useMemo(
    () => flatFiles.find((f) => f.key === selectedKey) ?? flatFiles[0] ?? null,
    [flatFiles, selectedKey],
  );

  useEffect(() => {
    if (!selectedItem) {
      setDiff(null);
      return;
    }
    let cancelled = false;
    setLoadingDiff(true);
    setActiveHunkIdx(0);
    if (diffScrollRef.current) diffScrollRef.current.scrollTop = 0;
    void client
      .getGitDiff(
        workspace.id,
        selectedItem.repo.absPath,
        selectedItem.file.path,
        selectedItem.file.section,
        selectedItem.file.oldPath,
      )
      .then((d) => {
        if (!cancelled) setDiff(d);
      })
      .catch((err) => {
        if (!cancelled) {
          setDiff(null);
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDiff(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspace.id, selectedItem]);

  const jumpHunk = useCallback(
    (delta: number) => {
      const total = diff?.hunks.length ?? 0;
      if (total === 0) return;
      setActiveHunkIdx((prev) => {
        const next = (prev + delta + total) % total;
        hunkRefs.current[next]?.scrollIntoView({ behavior: "smooth", block: "start" });
        return next;
      });
    },
    [diff],
  );

  // Context keyboard navigation in Review mode:
  // ←/→ (or k/j) prev/next file, ↑/↓ & PgUp/PgDn scroll diff, [/] repos, n/p hunks, o open, r refresh
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;

      if (e.key === "ArrowRight" || e.key === "j" || e.key === "ArrowLeft" || e.key === "k") {
        if (flatFiles.length === 0) return;
        e.preventDefault();
        const delta = e.key === "ArrowRight" || e.key === "j" ? 1 : -1;
        const curIdx = selectedItem ? flatFiles.findIndex((f) => f.key === selectedItem.key) : delta > 0 ? -1 : 0;
        const target = flatFiles[(curIdx + delta + flatFiles.length) % flatFiles.length];
        if (target) setSelectedKey(target.key);
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const el = diffScrollRef.current;
        if (!el) return;
        e.preventDefault();
        el.scrollBy({ top: e.key === "ArrowDown" ? 80 : -80 });
      } else if (e.key === "PageDown" || e.key === "PageUp") {
        const el = diffScrollRef.current;
        if (!el) return;
        e.preventDefault();
        const step = Math.max(120, Math.floor(el.clientHeight * 0.85));
        el.scrollBy({ top: e.key === "PageDown" ? step : -step });
      } else if (e.key === "Home" || e.key === "End") {
        const el = diffScrollRef.current;
        if (!el) return;
        e.preventDefault();
        el.scrollTop = e.key === "Home" ? 0 : el.scrollHeight;
      } else if (e.key === "]" || e.key === "[") {
        if (visibleRepos.length === 0) return;
        e.preventDefault();
        const curRepoIdx = selectedItem
          ? visibleRepos.findIndex((r) => r.absPath === selectedItem.repo.absPath)
          : -1;
        const delta = e.key === "]" ? 1 : -1;
        const targetRepo =
          visibleRepos[(curRepoIdx + delta + visibleRepos.length) % visibleRepos.length];
        const firstFile = targetRepo?.files[0];
        if (targetRepo && firstFile) {
          setSelectedKey(`${targetRepo.absPath}::${firstFile.section}::${firstFile.path}`);
        }
      } else if (e.key === "n") {
        e.preventDefault();
        jumpHunk(1);
      } else if (e.key === "p") {
        e.preventDefault();
        jumpHunk(-1);
      } else if (e.key === "r") {
        e.preventDefault();
        void loadRepos();
      } else if (e.key === "o" && selectedItem) {
        e.preventDefault();
        const line = diff?.hunks[activeHunkIdx]?.newStart;
        void platform.openInEditor?.(selectedItem.file.absPath, line);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [flatFiles, selectedItem, visibleRepos, jumpHunk, loadRepos, diff, activeHunkIdx, platform]);

  return (
    <div className={`review-view${compact ? " compact" : ""}`}>
      <div className="review-split">
        {(!compact || showFilesMobile) && (
        <div className="review-rail">
          {errorMsg && (
            <div style={{ padding: 10, color: "#ff8a80", fontSize: 12, fontFamily: "var(--font-mono)" }}>
              {errorMsg}
            </div>
          )}
          {visibleRepos.length === 0 && !errorMsg && (
            <div style={{ padding: 14, color: "var(--text-muted)", fontSize: 12.5 }}>
              {loadingRepos
                ? "Scanning repositories..."
                : "All discovered repositories are clean."}
            </div>
          )}

          {visibleRepos.map((repo) => (
            <div key={repo.id} className="repo-card">
              <div className="repo-head">
                <div style={{ minWidth: 0 }}>
                  <div className="repo-name" title={repo.absPath}>
                    {repo.relPath === "." ? repo.name : repo.relPath}
                  </div>
                </div>
                <div className="repo-badges">
                  {repo.vcs === "jj" && <span className="pill jj">jj</span>}
                  {repo.isSubmodule && <span className="pill sub">sub</span>}
                  <span className="pill">{repo.branch}</span>
                  <span className="pill green">{repo.changedCount}</span>
                </div>
              </div>

              {WORKING_SECTIONS.map((sec) => {
                  const files = repo.files.filter((f) => f.section === sec.key);
                  if (files.length === 0) return null;
                  return (
                    <div key={sec.key}>
                      <div className="file-section-label">
                        {sec.label} ({files.length})
                      </div>
                      {files.map((file) => {
                        const key = `${repo.absPath}::${file.section}::${file.path}`;
                        const active = selectedItem?.key === key;
                        return (
                          <button
                            key={key}
                            type="button"
                            className={`file-row${active ? " active" : ""}`}
                            onClick={() => {
                              setSelectedKey(key);
                              if (compact) {
                                setShowFilesMobile(false);
                              }
                            }}
                            title={file.path}
                          >
                            <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                              {file.touchedBySession && (
                                <span
                                  className="status-dot unread"
                                  title="Touched by active session"
                                />
                              )}
                              <span className="file-row-path">{file.path}</span>
                            </span>
                            <span className={statusClass(file.status)}>
                              {file.status === "??" ? "U" : file.status}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
            </div>
          ))}
        </div>
        )}

        {(!compact || !showFilesMobile) && (
        <div className="diff-pane">
          {!selectedItem ? (
            <div className="empty-state">
              <div>No changed files to inspect.</div>
              {compact ? (
                <button
                  type="button"
                  className="secondary-btn"
                  onClick={() => setShowFilesMobile(true)}
                >
                  Back to Files
                </button>
              ) : (
                <div style={{ fontSize: 12 }}>
                  Press <span className="kbd">Ctrl+G</span> to return to Chat.
                </div>
              )}
            </div>
          ) : (
            <>
              <div className="diff-file-header">
                {compact && (
                  <button
                    type="button"
                    className="secondary-btn diff-back-btn"
                    onClick={() => setShowFilesMobile(true)}
                  >
                    ← Files
                  </button>
                )}
                <span className="diff-file-path" title={selectedItem.file.absPath}>
                  {selectedItem.file.path}
                </span>
                {diff && !diff.isBinary && (
                  <span className="diff-file-stats">
                    <span style={{ color: "var(--green-neon)" }}>+{diff.additions}</span>{" "}
                    <span style={{ color: "#ff8a80" }}>-{diff.deletions}</span>
                  </span>
                )}
              </div>

              <div className="diff-scroll" ref={diffScrollRef}>
                {loadingDiff && (
                  <div style={{ padding: 18, color: "var(--text-muted)" }}>Loading diff...</div>
                )}
                {!loadingDiff && diff?.isBinary && (
                  <div style={{ padding: 18, color: "var(--text-muted)" }}>
                    Binary or large file — open in external editor (<span className="kbd">o</span>).
                  </div>
                )}
                {!loadingDiff && diff && !diff.isBinary && diff.hunks.length === 0 && (
                  <div style={{ padding: 18, color: "var(--text-muted)" }}>
                    No line changes in this diff.
                  </div>
                )}
                {!loadingDiff &&
                  diff?.hunks.map((hunk, hIdx) => (
                    <div
                      key={hIdx}
                      ref={(el) => {
                        hunkRefs.current[hIdx] = el;
                      }}
                      className={`diff-hunk${hIdx === activeHunkIdx ? " active-hunk" : ""}`}
                    >
                      <div className="diff-hunk-header">{hunk.header}</div>
                      {compact ? (
                        <table className="diff-table diff-table-unified">
                          <tbody>
                            {toUnifiedLines(hunk.rows).map((line, rIdx) => (
                              <tr key={rIdx}>
                                <td className={cellClass(line.kind, true)}>
                                  {line.newNum ?? line.oldNum ?? ""}
                                </td>
                                <td className={cellClass(line.kind, false, "diff-sign")}>
                                  {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                                </td>
                                <td className={cellClass(line.kind, false)}>{line.text}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      ) : (
                        <table className="diff-table">
                          <tbody>
                            {hunk.rows.map((row, rIdx) => (
                              <tr key={rIdx}>
                                <td className={cellClass(row.left.kind, true)}>
                                  {row.left.num ?? ""}
                                </td>
                                <td className={cellClass(row.left.kind, false, "diff-divider")}>
                                  {row.left.text}
                                </td>
                                <td className={cellClass(row.right.kind, true)}>
                                  {row.right.num ?? ""}
                                </td>
                                <td className={cellClass(row.right.kind, false)}>
                                  {row.right.text}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  ))}
              </div>
            </>
          )}
        </div>
        )}
      </div>
    </div>
  );
}
