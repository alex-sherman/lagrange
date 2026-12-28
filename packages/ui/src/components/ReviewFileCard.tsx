import type React from "react";
import { Fragment, memo, useCallback, useState } from "react";
import { MAX_DIFF_LINES, type GitFileEntry } from "@lagrange/shared";
import {
  cellClass,
  formatReviewLineTag,
  statusClass,
  toUnifiedLines,
  type CommentDraftTarget,
  type DiffEntryState,
  type ReviewComment,
} from "./review-utils";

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
        rows={1}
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
        <button type="button" className="primary-btn" disabled={!value.trim()} onClick={commit}>
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

function ImageDiffPane({
  label,
  src,
  alt,
}: {
  label: string;
  src: string;
  alt: string;
}) {
  const [failed, setFailed] = useState(false);
  return (
    <div className="diff-image-pane">
      <div className="diff-image-label">{label}</div>
      <div className="diff-image-stage">
        {failed ? (
          <div className="diff-image-empty">Unavailable</div>
        ) : (
          <img src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} />
        )}
      </div>
    </div>
  );
}

interface ReviewFileCardProps {
  fileKey: string;
  file: GitFileEntry;
  displayPath: string;
  fileIdx: number;
  isFocused: boolean;
  isCollapsed: boolean;
  diffLayout: "split" | "unified";
  entry?: DiffEntryState;
  beforeImageUrl?: string | null;
  afterImageUrl?: string | null;
  fileComments: ReviewComment[];
  draftTarget: CommentDraftTarget | null;
  editingCommentId: string | null;
  canOpenInEditor: boolean;
  onRegisterRef: (fileKey: string, el: HTMLDivElement | null) => void;
  onToggleCollapse: (fileKey: string, fileIdx: number) => void;
  onOpenInEditor: (absPath: string, line?: number) => void;
  onLineClick: (
    e: React.MouseEvent,
    fileKey: string,
    displayPath: string,
    side: "old" | "new",
    lineNum: number | null | undefined,
  ) => void;
  onStartEditComment: (commentId: string) => void;
  onCancelEditComment: () => void;
  onSaveEditedComment: (commentId: string, text: string) => void;
  onRemoveComment: (commentId: string) => void;
  onSaveDraftComment: (text: string) => void;
  onCancelDraftComment: () => void;
}

export const ReviewFileCard = memo(function ReviewFileCard({
  fileKey,
  file,
  displayPath,
  fileIdx,
  isFocused,
  isCollapsed,
  diffLayout,
  entry,
  beforeImageUrl,
  afterImageUrl,
  fileComments,
  draftTarget,
  editingCommentId,
  canOpenInEditor,
  onRegisterRef,
  onToggleCollapse,
  onOpenInEditor,
  onLineClick,
  onStartEditComment,
  onCancelEditComment,
  onSaveEditedComment,
  onRemoveComment,
  onSaveDraftComment,
  onCancelDraftComment,
}: ReviewFileCardProps) {
  const diff = entry?.diff;
  const fileCommentCount = fileComments.length;
  const registerEl = useCallback(
    (el: HTMLDivElement | null) => onRegisterRef(fileKey, el),
    [onRegisterRef, fileKey],
  );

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
      draftTarget.fileKey === fileKey &&
      ((draftTarget.side === "new" && newNum != null && draftTarget.endLine === newNum) ||
        (draftTarget.side === "old" && oldNum != null && draftTarget.endLine === oldNum));

    if (matched.length === 0 && !showDraft) {
      return null;
    }

    return (
      <tr className="diff-comment-row">
        <td colSpan={colSpan}>
          <div className="diff-comment-stack">
            {matched.map((c) => {
              const tag = formatReviewLineTag(c.displayPath, c.side, c.startLine, c.endLine);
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
                          onClick={() => onStartEditComment(c.id)}
                        >
                          Edit
                        </button>
                      )}
                      <button
                        type="button"
                        className="diff-comment-action"
                        title="Remove comment"
                        onClick={() => onRemoveComment(c.id)}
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
                      onSubmit={(val) => onSaveEditedComment(c.id, val)}
                      onCancel={onCancelEditComment}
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
                  <span className="diff-comment-hint">Shift+click another line for range</span>
                </div>
                <CommentEditor
                  key={`draft-${draftTarget.fileKey}-${draftTarget.side}-${draftTarget.startLine}-${draftTarget.endLine}`}
                  submitLabel="Queue Comment"
                  onSubmit={onSaveDraftComment}
                  onCancel={onCancelDraftComment}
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
        draftTarget.fileKey === fileKey &&
        draftTarget.side === side &&
        num != null &&
        num >= draftTarget.startLine &&
        num <= draftTarget.endLine,
    );

  return (
    <div
      ref={registerEl}
      data-file-key={fileKey}
      className={`diff-file-card${isCollapsed ? " collapsed" : ""}${isFocused ? " focused" : ""}`}
    >
      <div className="diff-file-card-head">
        <button
          type="button"
          className="diff-file-toggle"
          aria-expanded={!isCollapsed}
          onClick={() => onToggleCollapse(fileKey, fileIdx)}
          title={displayPath}
        >
          {file.touchedBySession && (
            <span className="status-dot unread" title="Touched by active session" />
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
              <span style={{ color: "var(--danger-text)" }}>-{diff.deletions}</span>
            </span>
          )}
          <span className={statusClass(file.status)}>
            {file.status === "??" ? "U" : file.status}
          </span>
          {canOpenInEditor && (
            <button
              type="button"
              className="icon-btn"
              title="Open in editor"
              onClick={() => onOpenInEditor(file.absPath, diff?.hunks[0]?.newStart)}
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
            <div className="diff-card-placeholder" style={{ color: "var(--danger-text)" }}>
              {entry.error ?? "Failed to load diff"}
            </div>
          )}
          {entry?.status === "loaded" && diff?.isBinary && (beforeImageUrl || afterImageUrl) && (
            <div className="diff-image-grid">
              {beforeImageUrl && (
                <ImageDiffPane
                  key={`before-${beforeImageUrl}`}
                  label="Before"
                  src={beforeImageUrl}
                  alt={`Before ${displayPath}`}
                />
              )}
              {afterImageUrl && (
                <ImageDiffPane
                  key={`after-${afterImageUrl}`}
                  label="After"
                  src={afterImageUrl}
                  alt={`After ${displayPath}`}
                />
              )}
            </div>
          )}
          {entry?.status === "loaded" && diff?.isBinary && !beforeImageUrl && !afterImageUrl && (
            <div className="diff-card-placeholder">Binary file — diff skipped.</div>
          )}
          {entry?.status === "loaded" && diff?.isTooLarge && (
            <div className="diff-card-placeholder">
              Diff skipped (
              {(diff.totalLines ?? diff.additions + diff.deletions).toLocaleString()} lines exceeds{" "}
              {MAX_DIFF_LINES.toLocaleString()}-line limit).
            </div>
          )}
          {entry?.status === "loaded" &&
            diff &&
            !diff.isBinary &&
            !diff.isTooLarge &&
            diff.hunks.length === 0 && (
              <div className="diff-card-placeholder">No line changes in this diff.</div>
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
                          const side: "old" | "new" = line.kind === "del" ? "old" : "new";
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
                                    num ? "Click to comment (Shift+click for range)" : undefined
                                  }
                                  onClick={(e) => onLineClick(e, fileKey, displayPath, side, num)}
                                >
                                  {num ?? ""}
                                </td>
                                <td className={cellClass(line.kind, false, "diff-sign")}>
                                  {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                                </td>
                                <td className={cellClass(line.kind, false)}>{line.text}</td>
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
                                  leftSelected || rightSelected ? "diff-row-selected" : undefined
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
                                  onClick={(e) => onLineClick(e, fileKey, displayPath, "old", row.left.num)}
                                >
                                  {row.left.num ?? ""}
                                </td>
                                <td className={cellClass(row.left.kind, false, "diff-divider")}>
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
                                  onClick={(e) => onLineClick(e, fileKey, displayPath, "new", row.right.num)}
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
});
