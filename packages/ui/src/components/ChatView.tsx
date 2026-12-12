import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  AgentQuestionItem,
  ConfigOption,
  ContextUsage,
  PromptAttachment,
  PromptPayload,
  SessionEvent,
  SessionSummary,
  Workspace,
  WorkspaceWorktree,
} from "@lagrange/shared";
import { Markdown } from "./Markdown";
import {
  formatReviewLineTag,
  formatReviewPrompt,
  type ReviewComment,
} from "./ReviewView";

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(n));
}

function ContextUsageRing({ usage }: { usage: ContextUsage }) {
  const ratio = Math.max(0, Math.min(1, usage.used / usage.size));
  const visualRatio = usage.used > 0 ? Math.max(ratio, 0.03) : 0;
  const r = 7.5;
  const circumference = 2 * Math.PI * r;
  const dashOffset = circumference * (1 - visualRatio);
  const pctLabel =
    usage.used > 0 && ratio < 0.005 ? "<1%" : `${Math.round(ratio * 100)}%`;
  const levelClass = ratio >= 0.85 ? " high" : ratio >= 0.6 ? " warn" : "";
  const tooltip = `Context: ${formatTokenCount(usage.used)} / ${formatTokenCount(usage.size)} (${pctLabel})`;

  return (
    <span
      className={`context-ring${levelClass}`}
      data-tooltip={tooltip}
      aria-label={tooltip}
    >
      <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
        <circle className="context-ring-track" cx="10" cy="10" r={r} />
        <circle
          className="context-ring-fill"
          cx="10"
          cy="10"
          r={r}
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
        />
      </svg>
    </span>
  );
}

function ConfigDropdown({
  option,
  onSelect,
}: {
  option: ConfigOption;
  onSelect: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDocClick);
    return () => window.removeEventListener("mousedown", onDocClick);
  }, [open]);

  const current = option.options.find((o) => o.value === option.currentValue) ?? option.options[0];

  return (
    <div className="config-dropdown" ref={wrapRef}>
      <button
        type="button"
        className={`config-trigger${open ? " open" : ""}`}
        onClick={() => setOpen((o) => !o)}
        title={option.name}
      >
        <span>{current?.name ?? option.currentValue}</span>
        <span className="config-caret">▾</span>
      </button>

      {open && (
        <div className="config-menu">
          {option.options.map((choice) => {
            const active = choice.value === option.currentValue;
            return (
              <button
                key={choice.value}
                type="button"
                className={`config-menu-item${active ? " active" : ""}`}
                onClick={() => {
                  onSelect(choice.value);
                  setOpen(false);
                }}
              >
                <span>{choice.name}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function AttachmentRow({
  attachments,
  onRemove,
  style,
}: {
  attachments: PromptAttachment[];
  onRemove?: (idx: number) => void;
  style?: React.CSSProperties;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className="attachment-row" style={style}>
      {attachments.map((att, idx) => (
        <div key={idx} className="attachment-chip">
          <img src={`data:${att.mimeType};base64,${att.data}`} alt={att.name ?? "img"} />
          <span>{att.name ?? "image"}</span>
          {onRemove && (
            <button type="button" className="icon-btn" onClick={() => onRemove(idx)}>
              ×
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

export interface ProjectPickerProps {
  workspaces: Workspace[];
  selectedWorkspaceId: string | null;
  onSelectWorkspace: (workspaceId: string | null) => void;
  onPickNewProject: () => Promise<void>;
}

function ProjectDropdown({
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  onPickNewProject,
}: ProjectPickerProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDocClick);
    return () => window.removeEventListener("mousedown", onDocClick);
  }, [open]);

  const projectWorkspaces = workspaces.filter((w) => w.name !== "General");
  const current = selectedWorkspaceId
    ? projectWorkspaces.find((w) => w.id === selectedWorkspaceId) ?? null
    : null;

  return (
    <div className="config-dropdown" ref={wrapRef}>
      <button
        type="button"
        className={`config-trigger${open ? " open" : ""}`}
        onClick={() => setOpen((o) => !o)}
        title={current ? current.path : "No project (General)"}
      >
        <span>{current ? current.name : "No project"}</span>
        <span className="config-caret">▾</span>
      </button>

      {open && (
        <div className="config-menu">
          {projectWorkspaces.map((ws) => {
            const active = ws.id === selectedWorkspaceId;
            return (
              <button
                key={ws.id}
                type="button"
                className={`config-menu-item${active ? " active" : ""}`}
                title={ws.path}
                onClick={() => {
                  onSelectWorkspace(ws.id);
                  setOpen(false);
                }}
              >
                <span>{ws.name}</span>
              </button>
            );
          })}
          {projectWorkspaces.length > 0 && <div className="context-menu-sep" />}
          <button
            type="button"
            className={`config-menu-item${selectedWorkspaceId === null ? " active" : ""}`}
            onClick={() => {
              onSelectWorkspace(null);
              setOpen(false);
            }}
          >
            <span>No project</span>
          </button>
          <div className="context-menu-sep" />
          <button
            type="button"
            className="config-menu-item"
            onClick={() => {
              setOpen(false);
              void onPickNewProject();
            }}
          >
            <span>+ New project...</span>
          </button>
        </div>
      )}
    </div>
  );
}

export type DraftWorktreeSelection =
  | { mode: "main" }
  | { mode: "new" }
  | { mode: "existing"; path: string; label: string };

export interface WorktreePickerProps {
  worktrees: WorkspaceWorktree[];
  selection: DraftWorktreeSelection;
  onSelect: (next: DraftWorktreeSelection) => void;
}

function WorktreeDropdown({ worktrees, selection, onSelect }: WorktreePickerProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDocClick);
    return () => window.removeEventListener("mousedown", onDocClick);
  }, [open]);

  const mainWt = worktrees.find((w) => w.isMain) ?? worktrees[0] ?? null;
  const extraWorktrees = worktrees.filter((w) => !w.isMain);

  const label =
    selection.mode === "new"
      ? "New worktree"
      : selection.mode === "existing"
        ? selection.label
        : "Main tree";

  const title =
    selection.mode === "new"
      ? "Create a new worktree named from your first prompt"
      : selection.mode === "existing"
        ? selection.path
        : mainWt?.path ?? "Main repository tree";

  return (
    <div className="config-dropdown" ref={wrapRef}>
      <button
        type="button"
        className={`config-trigger${open ? " open" : ""}`}
        onClick={() => setOpen((o) => !o)}
        title={title}
      >
        <span>{label}</span>
        <span className="config-caret">▾</span>
      </button>

      {open && (
        <div className="config-menu">
          <button
            type="button"
            className={`config-menu-item${selection.mode === "main" ? " active" : ""}`}
            title={mainWt?.path}
            onClick={() => {
              onSelect({ mode: "main" });
              setOpen(false);
            }}
          >
            <span>Main tree</span>
          </button>
          <button
            type="button"
            className={`config-menu-item${selection.mode === "new" ? " active" : ""}`}
            title="Create a new worktree named from your first prompt"
            onClick={() => {
              onSelect({ mode: "new" });
              setOpen(false);
            }}
          >
            <span>+ New worktree</span>
          </button>
          {extraWorktrees.length > 0 && <div className="context-menu-sep" />}
          {extraWorktrees.map((wt) => {
            const active = selection.mode === "existing" && selection.path === wt.path;
            return (
              <button
                key={wt.path}
                type="button"
                className={`config-menu-item${active ? " active" : ""}`}
                title={wt.path}
                onClick={() => {
                  onSelect({ mode: "existing", path: wt.path, label: wt.name });
                  setOpen(false);
                }}
              >
                <span>{wt.name}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface ChatViewProps {
  hidden?: boolean;
  session: SessionSummary;
  events: SessionEvent[];
  hasMore?: boolean;
  loadingOlder?: boolean;
  composerRef: React.RefObject<HTMLTextAreaElement | null>;
  scrollKeysEnabled?: boolean;
  projectPicker?: ProjectPickerProps;
  worktreePicker?: WorktreePickerProps;
  reviewComments?: ReviewComment[];
  onRemoveReviewComment?: (id: string) => void;
  onClearReviewComments?: () => void;
  onLoadOlder?: () => Promise<void>;
  onSendPrompt: (payload: PromptPayload) => Promise<void>;
  onCancel: () => Promise<void>;
  onSetConfig: (configId: string, value: string) => Promise<void>;
  onResolvePermission: (requestId: string, optionId: string) => Promise<void>;
  onToggleArchive: () => Promise<void>;
  onOpenArtifact?: (artifactName: string) => void;
}

function isOtherTypingTarget(
  target: EventTarget | null,
  composer: HTMLTextAreaElement | null,
): boolean {
  if (!(target instanceof HTMLElement) || target === composer) {
    return false;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

type TimelineItem =
  | { kind: "user"; key: number; text: string; attachments?: PromptAttachment[] }
  | { kind: "assistant"; key: number; text: string }
  | { kind: "question"; key: number; questions: AgentQuestionItem[] }
  | { kind: "error"; key: number; message: string };

function buildTimeline(events: SessionEvent[]): TimelineItem[] {
  const items: TimelineItem[] = [];

  for (const ev of events) {
    if (ev.type === "user_message") {
      items.push({ kind: "user", key: ev.seq, text: ev.text, attachments: ev.attachments });
    } else if (ev.type === "agent_message_chunk") {
      const prev = items[items.length - 1];
      if (prev && prev.kind === "assistant") {
        prev.text += ev.text;
      } else {
        items.push({ kind: "assistant", key: ev.seq, text: ev.text });
      }
    } else if (ev.type === "agent_question") {
      items.push({ kind: "question", key: ev.seq, questions: ev.questions });
    } else if (ev.type === "error") {
      items.push({ kind: "error", key: ev.seq, message: ev.message });
    }
  }
  return items;
}

function QuestionCard({
  questions,
  interactive,
  hidden,
  composerRef,
  onSubmitAnswer,
}: {
  questions: AgentQuestionItem[];
  interactive: boolean;
  hidden: boolean;
  composerRef: React.RefObject<HTMLTextAreaElement | null>;
  onSubmitAnswer: (text: string) => Promise<void>;
}) {
  const [pageIdx, setPageIdx] = useState(0);
  const [selectedByQ, setSelectedByQ] = useState<Record<number, string[]>>({});
  const [submitting, setSubmitting] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  const isActive = interactive && !dismissed;
  const hasMultiple = questions.length > 1;
  const safePageIdx = Math.min(pageIdx, Math.max(0, questions.length - 1));
  const currentQ = questions[safePageIdx]!;
  const isSingleQuickSelect = !hasMultiple && !currentQ.isMultiSelect;

  const handleOptionClick = async (qIdx: number, opt: string, isMulti: boolean) => {
    if (!isActive || submitting) {
      return;
    }
    if (isSingleQuickSelect) {
      setSubmitting(true);
      try {
        await onSubmitAnswer(opt);
      } finally {
        setSubmitting(false);
      }
      return;
    }
    setSelectedByQ((prev) => {
      const cur = prev[qIdx] ?? [];
      if (isMulti) {
        const exists = cur.includes(opt);
        return { ...prev, [qIdx]: exists ? cur.filter((x) => x !== opt) : [...cur, opt] };
      }
      return { ...prev, [qIdx]: [opt] };
    });
    if (!isMulti && hasMultiple && qIdx < questions.length - 1) {
      setPageIdx(qIdx + 1);
    }
  };

  const hasAnySelection = questions.some((_, idx) => (selectedByQ[idx]?.length ?? 0) > 0);

  const handleSubmitMulti = async () => {
    if (!isActive || submitting || !hasAnySelection) {
      return;
    }
    const lines = questions
      .map((q, idx) => {
        const picks = selectedByQ[idx] ?? [];
        if (picks.length === 0) {
          return null;
        }
        return questions.length === 1 ? picks.join(", ") : `${q.question}\n${picks.join(", ")}`;
      })
      .filter((line): line is string => Boolean(line));
    if (lines.length === 0) {
      return;
    }
    setSubmitting(true);
    try {
      await onSubmitAnswer(lines.join("\n\n"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDismiss = () => {
    if (!isActive || submitting) {
      return;
    }
    setDismissed(true);
    composerRef.current?.focus();
  };

  useEffect(() => {
    if (!isActive || hidden) {
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      const composer = composerRef.current;
      if (isOtherTypingTarget(e.target, composer)) {
        return;
      }
      if (e.target === composer && composer && composer.value.length > 0) {
        return;
      }

      if (e.key === "Escape") {
        e.preventDefault();
        handleDismiss();
        return;
      }

      if (e.key === "Enter" && !e.shiftKey && !isSingleQuickSelect && hasAnySelection) {
        e.preventDefault();
        e.stopPropagation();
        void handleSubmitMulti();
        return;
      }

      if (hasMultiple && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        setPageIdx((prev) =>
          Math.max(0, Math.min(questions.length - 1, prev + (e.key === "ArrowRight" ? 1 : -1))),
        );
        return;
      }

      if (/^[1-9]$/.test(e.key)) {
        const optIdx = Number(e.key) - 1;
        const opt = currentQ.options[optIdx];
        if (opt) {
          e.preventDefault();
          void handleOptionClick(safePageIdx, opt, Boolean(currentQ.isMultiSelect));
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    isActive,
    hidden,
    hasMultiple,
    isSingleQuickSelect,
    hasAnySelection,
    questions.length,
    safePageIdx,
    currentQ,
    selectedByQ,
    submitting,
    composerRef,
  ]);

  const picked = selectedByQ[safePageIdx] ?? [];

  return (
    <div className={`msg-card question-card${dismissed ? " dismissed" : ""}`}>
      <div className="question-block">
        <div className="question-header">
          <div className="question-title">
            {currentQ.question}
            {currentQ.isMultiSelect && (
              <span className="question-hint"> (select all that apply)</span>
            )}
          </div>
          {hasMultiple && (
            <div className="question-pager">
              <button
                type="button"
                className="icon-btn"
                title="Previous question (←)"
                disabled={safePageIdx === 0}
                onClick={() => setPageIdx((p) => Math.max(0, p - 1))}
              >
                ‹
              </button>
              <span className="question-page-count">
                {safePageIdx + 1} / {questions.length}
              </span>
              <button
                type="button"
                className="icon-btn"
                title="Next question (→)"
                disabled={safePageIdx >= questions.length - 1}
                onClick={() => setPageIdx((p) => Math.min(questions.length - 1, p + 1))}
              >
                ›
              </button>
            </div>
          )}
        </div>
        <div className="question-options">
          {currentQ.options.map((opt, optIdx) => {
            const isSelected = picked.includes(opt);
            return (
              <button
                key={optIdx}
                type="button"
                className={`question-option${isSelected ? " selected" : ""}`}
                disabled={!isActive || submitting}
                onClick={() => void handleOptionClick(safePageIdx, opt, Boolean(currentQ.isMultiSelect))}
              >
                <span className="question-option-num">{optIdx + 1}.</span>
                <span>{opt}</span>
              </button>
            );
          })}
        </div>
      </div>
      {isActive && (
        <div className="question-actions">
          <button
            type="button"
            className="secondary-btn"
            disabled={submitting}
            onClick={handleDismiss}
          >
            Dismiss <span className="kbd">Esc</span>
          </button>
          {!isSingleQuickSelect && (
            <button
              type="button"
              className="primary-btn"
              disabled={!hasAnySelection || submitting}
              onClick={() => void handleSubmitMulti()}
            >
              {submitting ? "Sending..." : "Submit Answer"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function ChatView({
  hidden = false,
  session,
  events,
  hasMore = false,
  loadingOlder = false,
  composerRef,
  scrollKeysEnabled = true,
  projectPicker,
  worktreePicker,
  reviewComments = [],
  onRemoveReviewComment,
  onClearReviewComments,
  onLoadOlder,
  onSendPrompt,
  onCancel,
  onSetConfig,
  onResolvePermission,
  onToggleArchive,
  onOpenArtifact,
}: ChatViewProps) {
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<PromptAttachment[]>([]);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const prevSessionIdRef = useRef<string | null>(null);
  const prevFirstSeqRef = useRef<number>(0);
  const prevLastSeqRef = useRef<number>(0);
  const prevScrollHeightRef = useRef<number>(0);
  const savedScrollTopRef = useRef<number>(0);
  const wasHiddenRef = useRef<boolean>(hidden);
  const stickToBottomRef = useRef<boolean>(true);
  const timeline = useMemo(() => buildTimeline(events), [events]);
  const firstSeq = events[0]?.seq ?? 0;
  const lastSeq = events[events.length - 1]?.seq ?? 0;

  useLayoutEffect(() => {
    const el = streamRef.current;
    if (!el || hidden) {
      wasHiddenRef.current = hidden;
      return;
    }

    const justUnhid = wasHiddenRef.current;
    wasHiddenRef.current = false;

    if (prevSessionIdRef.current !== session.id) {
      el.scrollTop = el.scrollHeight;
      stickToBottomRef.current = true;
    } else if (
      prevFirstSeqRef.current > 0 &&
      firstSeq > 0 &&
      firstSeq < prevFirstSeqRef.current
    ) {
      const delta = el.scrollHeight - prevScrollHeightRef.current;
      if (delta > 0) {
        el.scrollTop += delta;
      }
    } else if (lastSeq !== prevLastSeqRef.current) {
      if (prevLastSeqRef.current === 0 || stickToBottomRef.current) {
        el.scrollTop = el.scrollHeight;
      } else if (justUnhid) {
        el.scrollTop = savedScrollTopRef.current;
      }
    } else if (justUnhid) {
      el.scrollTop = stickToBottomRef.current ? el.scrollHeight : savedScrollTopRef.current;
    }

    prevSessionIdRef.current = session.id;
    prevFirstSeqRef.current = firstSeq;
    prevLastSeqRef.current = lastSeq;
    prevScrollHeightRef.current = el.scrollHeight;
    savedScrollTopRef.current = el.scrollTop;
  }, [session.id, firstSeq, lastSeq, hidden]);

  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el || hidden) {
      return;
    }
    const resizeComposer = () => {
      el.style.height = "auto";
      const maxHeight = Math.min(240, Math.max(88, Math.floor(window.innerHeight * 0.35)));
      const nextHeight = Math.min(el.scrollHeight, maxHeight);
      el.style.height = `${nextHeight}px`;
      el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
    };
    resizeComposer();
    window.addEventListener("resize", resizeComposer);
    return () => window.removeEventListener("resize", resizeComposer);
  }, [text, hidden, composerRef]);

  useEffect(() => {
    const el = streamRef.current;
    if (!el || hidden || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) {
        el.scrollTop = el.scrollHeight;
        savedScrollTopRef.current = el.scrollTop;
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hidden]);

  const handleStreamScroll = () => {
    const el = streamRef.current;
    if (!el || hidden || el.clientHeight === 0) {
      return;
    }
    savedScrollTopRef.current = el.scrollTop;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    if (hasMore && !loadingOlder && el.scrollTop < 160) {
      prevScrollHeightRef.current = el.scrollHeight;
      void onLoadOlder?.();
    }
  };

  useEffect(() => {
    if (!scrollKeysEnabled || hidden) {
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) {
        return;
      }

      const el = streamRef.current;
      if (!el) {
        return;
      }

      const composer = composerRef.current;
      if (isOtherTypingTarget(e.target, composer)) {
        return;
      }

      if (e.key === "PageDown" || e.key === "PageUp") {
        e.preventDefault();
        const step = Math.max(120, Math.floor(el.clientHeight * 0.85));
        el.scrollBy({ top: e.key === "PageDown" ? step : -step });
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (e.target === composer && composer && composer.value.length > 0) {
          return;
        }
        e.preventDefault();
        el.scrollBy({ top: e.key === "ArrowDown" ? 80 : -80 });
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [scrollKeysEnabled, hidden, composerRef]);

  const submit = async () => {
    const trimmed = text.trim();
    if (sending || (!trimmed && attachments.length === 0 && reviewComments.length === 0)) {
      return;
    }
    const prevText = text;
    const prevAttachments = attachments;
    const reviewBlock = reviewComments.length > 0 ? formatReviewPrompt(reviewComments) : "";
    const combinedText =
      trimmed && reviewBlock ? `${trimmed}\n\n${reviewBlock}` : trimmed || reviewBlock;
    const payload: PromptPayload = {
      text: combinedText,
      attachments: attachments.length > 0 ? attachments : undefined,
    };
    setSendError(null);
    setSending(true);
    setText("");
    setAttachments([]);
    try {
      await onSendPrompt(payload);
      if (reviewComments.length > 0) {
        onClearReviewComments?.();
      }
    } catch (err) {
      setText(prevText);
      setAttachments(prevAttachments);
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (!item.type.startsWith("image/")) continue;
      const file = item.getAsFile();
      if (!file) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result ?? "");
        const comma = result.indexOf(",");
        if (comma === -1) return;
        setAttachments((prev) => [
          ...prev,
          {
            type: "image",
            mimeType: file.type,
            data: result.slice(comma + 1),
            name: file.name || "pasted-image.png",
          },
        ]);
      };
      reader.readAsDataURL(file);
    }
  };

  return (
    <div className="chat-view" style={hidden ? { display: "none" } : undefined}>
      {session.pendingApproval && (
        <div className="approval-banner">
          <div>
            <strong>Approval requested:</strong> {session.pendingApproval.title}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            {session.pendingApproval.options.map((opt) => (
              <button
                key={opt.optionId}
                type="button"
                className="secondary-btn"
                onClick={() =>
                  void onResolvePermission(session.pendingApproval!.requestId, opt.optionId)
                }
              >
                {opt.name}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="chat-stream" ref={streamRef} onScroll={handleStreamScroll}>
        {hasMore && (
          <div className="load-older-bar">
            <button
              type="button"
              className="secondary-btn"
              disabled={loadingOlder}
              onClick={() => {
                if (streamRef.current) {
                  prevScrollHeightRef.current = streamRef.current.scrollHeight;
                }
                void onLoadOlder?.();
              }}
            >
              {loadingOlder ? "Loading older messages..." : "Load older messages"}
            </button>
          </div>
        )}
        {timeline.length === 0 && (
          <div className="empty-state">
            <div style={{ color: "var(--text-heading)", fontWeight: 600 }}>{session.title}</div>
            <div style={{ fontSize: 12.5 }}>
              Press <span className="kbd">Ctrl+L</span> to prompt, <span className="kbd">Ctrl+G</span>{" "}
              for multi-repo diffs, or <span className="kbd">Ctrl+K</span> to switch sessions.
            </div>
          </div>
        )}

        {timeline.map((item, idx) => {
          if (item.kind === "user") {
            return (
              <div key={item.key} className="msg-card user">
                <div style={{ whiteSpace: "pre-wrap" }}>{item.text}</div>
                {item.attachments && (
                  <AttachmentRow attachments={item.attachments} style={{ marginTop: 8 }} />
                )}
              </div>
            );
          }

          if (item.kind === "assistant") {
            return (
              <div key={item.key} className="msg-card">
                <Markdown text={item.text} onOpenArtifact={onOpenArtifact} />
              </div>
            );
          }

          if (item.kind === "question") {
            const hasLaterUserReply = timeline
              .slice(idx + 1)
              .some((later) => later.kind === "user");
            return (
              <QuestionCard
                key={item.key}
                questions={item.questions}
                interactive={!hasLaterUserReply && !session.archived && session.status !== "running"}
                hidden={hidden || !scrollKeysEnabled}
                composerRef={composerRef}
                onSubmitAnswer={(answerText) => onSendPrompt({ text: answerText })}
              />
            );
          }

          return (
            <div key={item.key} className="msg-card error">
              <div>{item.message}</div>
            </div>
          );
        })}

        {session.status === "running" && (
          <div style={{ color: "var(--green-neon)", fontFamily: "var(--font-mono)", fontSize: 12 }}>
            ● Agent is working... (<span className="kbd">Ctrl+.</span> to cancel)
          </div>
        )}
      </div>

      <div className="composer-wrap">
        {!session.archived && reviewComments.length > 0 && (
          <div className="chat-review-queue">
            <div className="chat-review-queue-head">
              <span className="chat-review-queue-title">
                Queued review comments ({reviewComments.length})
              </span>
              {onClearReviewComments && (
                <button
                  type="button"
                  className="diff-comment-action"
                  onClick={onClearReviewComments}
                >
                  Clear all
                </button>
              )}
            </div>
            <div className="chat-review-queue-list">
              {reviewComments.map((c) => (
                <div key={c.id} className="chat-review-queue-item">
                  <span className="diff-comment-tag">
                    {formatReviewLineTag(c.displayPath, c.side, c.startLine, c.endLine)}
                  </span>
                  <span className="chat-review-queue-text">{c.text}</span>
                  {onRemoveReviewComment && (
                    <button
                      type="button"
                      className="diff-comment-action"
                      title="Remove comment"
                      onClick={() => onRemoveReviewComment(c.id)}
                    >
                      ×
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
        {session.archived ? (
          <div className="composer-inner archived-composer">
            <button
              type="button"
              className="secondary-btn"
              onClick={() => void onToggleArchive()}
            >
              Unarchive <span className="kbd">Ctrl+Alt+A</span>
            </button>
          </div>
        ) : (
          <div className="composer-inner">
            {sendError && (
              <div style={{ color: "#ff8a80", fontSize: 12, fontFamily: "var(--font-mono)" }}>
                {sendError}
              </div>
            )}
            <AttachmentRow
              attachments={attachments}
              onRemove={(idx) => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
            />

            <textarea
              ref={composerRef}
              rows={1}
              className="composer-textarea"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />

            <div className="composer-bar">
              <div className="composer-controls">
                {projectPicker && <ProjectDropdown {...projectPicker} />}
                {worktreePicker && <WorktreeDropdown {...worktreePicker} />}
                {session.configOptions
                  .filter((opt) => opt.id !== "mode")
                  .map((opt) => (
                    <ConfigDropdown
                      key={opt.id}
                      option={opt}
                      onSelect={(val) => void onSetConfig(opt.id, val)}
                    />
                  ))}
                {session.queuedCount > 0 && (
                  <span className="pill green">{session.queuedCount} queued</span>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {session.contextUsage && session.contextUsage.size > 0 && (
                  <ContextUsageRing usage={session.contextUsage} />
                )}
                {session.status === "running" && (
                  <button type="button" className="secondary-btn" onClick={() => void onCancel()}>
                    Stop <span className="kbd">Ctrl+.</span>
                  </button>
                )}
                <button
                  type="button"
                  className="primary-btn"
                  disabled={sending}
                  onClick={() => void submit()}
                >
                  {sending && worktreePicker?.selection.mode === "new"
                    ? "Creating..."
                    : session.status === "running"
                      ? "Queue"
                      : "Send"}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
