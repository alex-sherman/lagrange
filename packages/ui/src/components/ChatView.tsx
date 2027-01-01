import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  errorMessage,
  type AccountQuota,
  type ConfigOption,
  type ContextUsage,
  type PromptAttachment,
  type PromptPayload,
  type QuotaGroup,
  type SessionEvent,
  type SessionSummary,
  type Workspace,
  type WorkspaceWorktree,
} from "@lagrange/shared";
import { usePlatform } from "../platform";
import { handleScrollKey, isTypingTarget } from "../utils";
import { buildTimeline } from "./chat-timeline";
import {
  clearComposerDraft,
  getComposerDraftKey,
  loadComposerDraft,
  saveComposerDraft,
} from "./composer-drafts";
import { Dropdown } from "./Dropdown";
import { Markdown } from "./Markdown";
import { QuestionCard } from "./QuestionCard";
import {
  formatReviewLineTag,
  formatReviewPrompt,
  type ReviewComment,
} from "./ReviewView";
import { ToolActivityBar } from "./ToolActivityBar";

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(n));
}

function UsageRing({
  ratio,
  level = "",
  tooltip,
  size = 18,
}: {
  ratio: number;
  level?: "" | "warn" | "high";
  tooltip?: string;
  size?: number;
}) {
  const clamped = Math.max(0, Math.min(1, ratio));
  const visualRatio = clamped > 0 ? Math.max(clamped, 0.03) : 0;
  const r = 7.5;
  const circumference = 2 * Math.PI * r;
  const dashOffset = circumference * (1 - visualRatio);

  return (
    <span
      className={`context-ring${level ? ` ${level}` : ""}`}
      data-tooltip={tooltip}
      aria-label={tooltip}
      aria-hidden={tooltip ? undefined : true}
    >
      <svg width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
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

function ContextUsageRing({
  usage,
  softLimit,
}: {
  usage: ContextUsage;
  softLimit?: number | null;
}) {
  const effectiveMax =
    softLimit && softLimit > 0 ? Math.min(usage.size, softLimit) : usage.size;
  const usingSoftLimit = effectiveMax < usage.size;
  const ratio = Math.max(0, Math.min(1, usage.used / effectiveMax));
  const pctLabel =
    usage.used > 0 && ratio < 0.005 ? "<1%" : `${Math.round(ratio * 100)}%`;
  const level = ratio >= 0.85 ? "high" : ratio >= 0.6 ? "warn" : "";
  const tooltip = usingSoftLimit
    ? `Context: ${formatTokenCount(usage.used)} / ${formatTokenCount(effectiveMax)} (${pctLabel}, model max ${formatTokenCount(usage.size)})`
    : `Context: ${formatTokenCount(usage.used)} / ${formatTokenCount(usage.size)} (${pctLabel})`;
  return <UsageRing ratio={ratio} level={level} tooltip={tooltip} />;
}

function formatResetCountdown(resetTime?: string): string {
  if (!resetTime) {
    return "";
  }
  const ms = Date.parse(resetTime) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) {
    return "";
  }
  const totalMins = Math.floor(ms / 60_000);
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return `${Math.max(1, mins)}m`;
}

function isGroupForModel(group: QuotaGroup, modelValue: string, modelName: string): boolean {
  if (group.description && modelName && group.description.toLowerCase().includes(modelName.toLowerCase())) {
    return true;
  }
  const v = modelValue.toLowerCase();
  const g = group.name.toLowerCase();
  if (v.includes("gemini") || v.includes("orchestrator")) {
    return g.includes("gemini");
  }
  if (v.includes("claude") || v.includes("gpt")) {
    return g.includes("claude") || g.includes("gpt");
  }
  return false;
}

function ConfigDropdown({
  option,
  onSelect,
  onFetchQuota,
}: {
  option: ConfigOption;
  onSelect: (value: string) => void;
  onFetchQuota?: () => Promise<AccountQuota>;
}) {
  const current = option.options.find((o) => o.value === option.currentValue) ?? option.options[0];
  const isModel = option.id === "model";
  const [hovered, setHovered] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [quota, setQuota] = useState<AccountQuota | null>(null);
  const [loadingQuota, setLoadingQuota] = useState(false);

  useEffect(() => {
    if (!isModel || !onFetchQuota) {
      return;
    }
    let active = true;
    void onFetchQuota()
      .then((data) => {
        if (active) {
          setQuota(data);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [isModel, onFetchQuota]);

  const handleMouseEnter = () => {
    if (!isModel || !onFetchQuota) {
      return;
    }
    setHovered(true);
    setLoadingQuota(true);
    void onFetchQuota()
      .then((data) => setQuota(data))
      .catch(() => {})
      .finally(() => setLoadingQuota(false));
  };

  const activeModelMinFraction = useMemo(() => {
    if (!isModel || !quota) {
      return null;
    }
    const group = quota.groups.find((g) =>
      isGroupForModel(g, option.currentValue, current?.name ?? ""),
    );
    if (!group || group.buckets.length === 0) {
      return null;
    }
    return Math.min(...group.buckets.map((b) => b.remainingFraction));
  }, [isModel, quota, option.currentValue, current?.name]);

  const quotaLevel =
    activeModelMinFraction !== null
      ? activeModelMinFraction < 0.15
        ? "high"
        : activeModelMinFraction < 0.4
          ? "warn"
          : ""
      : "";

  const label = (
    <span className="model-trigger-label">
      <span>{current?.name ?? option.currentValue}</span>
      {activeModelMinFraction !== null && (
        <UsageRing ratio={activeModelMinFraction} level={quotaLevel} />
      )}
    </span>
  );

  const handleOpenChange = useCallback((open: boolean) => {
    setMenuOpen(open);
    if (!open) {
      setHovered(false);
    }
  }, []);

  const dropdown = (
    <Dropdown
      label={label}
      title={isModel ? undefined : option.name}
      dropdownId={option.id}
      onOpenChange={isModel ? handleOpenChange : undefined}
    >
      {(close) =>
        option.options.map((choice) => {
          const active = choice.value === option.currentValue;
          return (
            <button
              key={choice.value}
              type="button"
              className={`config-menu-item${active ? " active" : ""}`}
              onClick={() => {
                onSelect(choice.value);
                close();
              }}
            >
              <span>{choice.name}</span>
            </button>
          );
        })
      }
    </Dropdown>
  );

  if (!isModel || !onFetchQuota) {
    return dropdown;
  }

  return (
    <div
      className="model-quota-wrap"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={() => setHovered(false)}
    >
      {dropdown}
      {hovered && !menuOpen && (quota || loadingQuota) && (
        <div className="model-quota-popover" role="tooltip">
          {!quota ? (
            <div className="model-quota-loading">Loading quota...</div>
          ) : quota.groups.length === 0 ? (
            <div className="model-quota-loading">No quota data</div>
          ) : (
            quota.groups.map((group) => {
              const activeGroup = isGroupForModel(
                group,
                option.currentValue,
                current?.name ?? "",
              );
              const orderedBuckets = [...group.buckets].sort((a, b) => {
                if (a.window === "5h" && b.window !== "5h") return -1;
                if (b.window === "5h" && a.window !== "5h") return 1;
                return 0;
              });
              return (
                <div
                  key={group.name}
                  className={`model-quota-group${activeGroup ? " active" : ""}`}
                >
                  <div className="model-quota-group-name">{group.name}</div>
                  {orderedBuckets.map((b) => {
                    const pct = Math.round(b.remainingFraction * 100);
                    const level = pct < 15 ? "high" : pct < 40 ? "warn" : "";
                    const windowLabel =
                      b.window === "5h" ? "5h" : b.window === "weekly" ? "Weekly" : b.name || b.window;
                    const reset = formatResetCountdown(b.resetTime);
                    return (
                      <div key={b.id || windowLabel} className="model-quota-row">
                        <UsageRing ratio={b.remainingFraction} level={level} size={16} />
                        <span className="model-quota-win">{windowLabel}</span>
                        <span className="model-quota-pct">{pct}%</span>
                        {reset && <span className="model-quota-reset">{reset}</span>}
                      </div>
                    );
                  })}
                </div>
              );
            })
          )}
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
  const projectWorkspaces = workspaces.filter((w) => w.name !== "General" && !w.archived);
  const current = selectedWorkspaceId
    ? projectWorkspaces.find((w) => w.id === selectedWorkspaceId) ?? null
    : null;

  return (
    <Dropdown
      label={<span>{current ? current.name : "No project"}</span>}
      title={current ? current.path : "No project (General)"}
    >
      {(close) => (
        <>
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
                  close();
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
              close();
            }}
          >
            <span>No project</span>
          </button>
          <div className="context-menu-sep" />
          <button
            type="button"
            className="config-menu-item"
            onClick={() => {
              close();
              void onPickNewProject();
            }}
          >
            <span>+ New project...</span>
          </button>
        </>
      )}
    </Dropdown>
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
  const mainWt = worktrees.find((w) => w.isMain) ?? worktrees[0] ?? null;
  const extraWorktrees = worktrees.filter((w) => !w.isMain);
  const isJj = worktrees.some((w) => w.vcs === "jj");
  const newLabel = isJj ? "New workspace" : "New worktree";
  const newTitle = isJj
    ? "Create a new jj workspace named from your first prompt"
    : "Create a new worktree named from your first prompt";

  const label =
    selection.mode === "new"
      ? newLabel
      : selection.mode === "existing"
        ? selection.label
        : "Main tree";

  const title =
    selection.mode === "new"
      ? newTitle
      : selection.mode === "existing"
        ? selection.path
        : mainWt?.path ?? "Main repository tree";

  return (
    <Dropdown label={<span>{label}</span>} title={title}>
      {(close) => (
        <>
          <button
            type="button"
            className={`config-menu-item${selection.mode === "main" ? " active" : ""}`}
            title={mainWt?.path}
            onClick={() => {
              onSelect({ mode: "main" });
              close();
            }}
          >
            <span>Main tree</span>
          </button>
          <button
            type="button"
            className={`config-menu-item${selection.mode === "new" ? " active" : ""}`}
            title={newTitle}
            onClick={() => {
              onSelect({ mode: "new" });
              close();
            }}
          >
            <span>+ {newLabel}</span>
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
                  close();
                }}
              >
                <span>{wt.name}</span>
              </button>
            );
          })}
        </>
      )}
    </Dropdown>
  );
}

export interface ForkPickerProps {
  sessions: SessionSummary[];
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string | null) => void;
  copyArtifacts: boolean;
  onToggleCopyArtifacts: (copy: boolean) => void;
}

function ForkDropdown({ sessions, selectedSessionId, onSelectSession }: ForkPickerProps) {
  const current = selectedSessionId
    ? (sessions.find((s) => s.id === selectedSessionId) ?? null)
    : null;
  const label = current ? `Fork: ${current.title}` : "No fork";
  const title = current
    ? `Fork context from "${current.title}" (press Ctrl+N again to disable)`
    : "Start a fresh conversation without forking";

  return (
    <Dropdown
      label={<span className="fork-dropdown-label">{label}</span>}
      title={title}
    >
      {(close) => (
        <>
          <button
            type="button"
            className={`config-menu-item${selectedSessionId === null ? " active" : ""}`}
            onClick={() => {
              onSelectSession(null);
              close();
            }}
          >
            <span>No fork</span>
          </button>
          {sessions.length > 0 && <div className="context-menu-sep" />}
          {sessions.map((s) => {
            const active = s.id === selectedSessionId;
            return (
              <button
                key={s.id}
                type="button"
                className={`config-menu-item${active ? " active" : ""}`}
                title={s.title}
                onClick={() => {
                  onSelectSession(s.id);
                  close();
                }}
              >
                <span className="fork-dropdown-item-label">{s.title}</span>
              </button>
            );
          })}
        </>
      )}
    </Dropdown>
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
  forkPicker?: ForkPickerProps;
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
  onFetchQuota?: () => Promise<AccountQuota>;
  contextSoftLimit?: number | null;
  resolveImageSrc?: (src: string) => string;
}

const IMAGE_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function resolveImageMime(file: File): string | null {
  if (file.type.startsWith("image/")) {
    return file.type;
  }
  const dot = file.name.lastIndexOf(".");
  if (dot === -1) {
    return null;
  }
  return IMAGE_EXT_MIME[file.name.slice(dot).toLowerCase()] ?? null;
}

function isFileDrag(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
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
  forkPicker,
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
  onFetchQuota,
  contextSoftLimit,
  resolveImageSrc,
}: ChatViewProps) {
  const platform = usePlatform();
  const isMobile = platform.kind === "mobile";
  const draftKey = getComposerDraftKey(session);
  const [text, setText] = useState(() => loadComposerDraft(draftKey).text);
  const [attachments, setAttachments] = useState<PromptAttachment[]>(
    () => loadComposerDraft(draftKey).attachments,
  );
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const dragDepthRef = useRef(0);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const prevSessionIdRef = useRef<string | null>(null);
  const prevDraftKeyRef = useRef<string>(draftKey);
  const draftKeyRef = useRef<string>(draftKey);
  draftKeyRef.current = draftKey;
  const textRef = useRef<string>(text);
  textRef.current = text;
  const attachmentsRef = useRef<PromptAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const savedScrollTopRef = useRef<number>(0);
  const wasHiddenRef = useRef<boolean>(hidden);
  const timeline = useMemo(() => buildTimeline(events), [events]);

  useEffect(() => {
    if (prevDraftKeyRef.current === draftKey) {
      return;
    }
    prevDraftKeyRef.current = draftKey;
    const loaded = loadComposerDraft(draftKey);
    setText(loaded.text);
    setAttachments(loaded.attachments);
    setSendError(null);
  }, [draftKey]);

  const updateText = (next: string) => {
    setText(next);
    saveComposerDraft(draftKeyRef.current, { text: next, attachments: attachmentsRef.current });
  };

  const updateAttachments = useCallback((updater: (prev: PromptAttachment[]) => PromptAttachment[]) => {
    setAttachments((prev) => {
      const next = updater(prev);
      saveComposerDraft(draftKeyRef.current, { text: textRef.current, attachments: next });
      return next;
    });
  }, []);

  const attachImageFiles = useCallback(
    (files: Iterable<File>, fallbackName: string) => {
      for (const file of files) {
        const mimeType = resolveImageMime(file);
        if (!mimeType) continue;
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result ?? "");
          const comma = result.indexOf(",");
          if (comma === -1) return;
          updateAttachments((prev) => [
            ...prev,
            {
              type: "image",
              mimeType,
              data: result.slice(comma + 1),
              name: file.name || fallbackName,
            },
          ]);
        };
        reader.readAsDataURL(file);
      }
    },
    [updateAttachments],
  );

  useEffect(() => {
    const canAttach = !hidden && !session.archived;
    if (!canAttach) {
      setIsDraggingFile(false);
      dragDepthRef.current = 0;
    }

    const onDragEnter = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      if (canAttach) {
        setIsDraggingFile(true);
      }
    };

    const onDragOver = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = canAttach ? "copy" : "none";
      }
    };

    const onDragLeave = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsDraggingFile(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsDraggingFile(false);
      if (canAttach && e.dataTransfer?.files?.length) {
        attachImageFiles(e.dataTransfer.files, "dropped-image.png");
      }
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      dragDepthRef.current = 0;
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [hidden, session.archived, attachImageFiles]);

  useLayoutEffect(() => {
    const el = streamRef.current;
    if (!el || hidden) {
      wasHiddenRef.current = hidden;
      return;
    }

    const justUnhid = wasHiddenRef.current;
    wasHiddenRef.current = false;

    if (prevSessionIdRef.current !== session.id) {
      el.scrollTop = 0;
      savedScrollTopRef.current = 0;
    } else if (justUnhid) {
      el.scrollTop = savedScrollTopRef.current;
    }

    prevSessionIdRef.current = session.id;
  }, [session.id, hidden]);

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

  const handleStreamScroll = () => {
    const el = streamRef.current;
    if (!el || hidden || el.clientHeight === 0) {
      return;
    }
    savedScrollTopRef.current = el.scrollTop;
    const distFromTop = el.scrollHeight - el.clientHeight + el.scrollTop;
    if (hasMore && !loadingOlder && distFromTop < 160) {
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
      if (isTypingTarget(e.target, composer)) {
        return;
      }

      const allowArrows = !(e.target === composer && composer && composer.value.length > 0);
      handleScrollKey(e, el, { allowArrows });
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [scrollKeysEnabled, hidden, composerRef]);

  const submit = async () => {
    const trimmed = text.trim();
    if (sending || (!trimmed && attachments.length === 0 && reviewComments.length === 0)) {
      return;
    }
    const submitKey = draftKeyRef.current;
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
    clearComposerDraft(submitKey);
    if (streamRef.current) {
      streamRef.current.scrollTop = 0;
      savedScrollTopRef.current = 0;
    }
    try {
      await onSendPrompt(payload);
      if (reviewComments.length > 0) {
        onClearReviewComments?.();
      }
    } catch (err) {
      saveComposerDraft(submitKey, { text: prevText, attachments: prevAttachments });
      if (draftKeyRef.current === submitKey) {
        setText(prevText);
        setAttachments(prevAttachments);
        setSendError(errorMessage(err));
      }
    } finally {
      setSending(false);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of items) {
      if (!item.type.startsWith("image/")) continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (files.length > 0) {
      attachImageFiles(files, "pasted-image.png");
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
        <div className="chat-stream-content">
          {hasMore && (
            <div className="load-older-bar">
              <button
                type="button"
                className="secondary-btn"
                disabled={loadingOlder}
                onClick={() => void onLoadOlder?.()}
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
                <Markdown
                  text={item.text}
                  onOpenArtifact={onOpenArtifact}
                  resolveImageSrc={resolveImageSrc}
                />
                {item.attachments && (
                  <AttachmentRow attachments={item.attachments} style={{ marginTop: 8 }} />
                )}
              </div>
            );
          }

          if (item.kind === "assistant") {
            return (
              <div key={item.key} className="msg-card">
                <Markdown
                  text={item.text}
                  onOpenArtifact={onOpenArtifact}
                  resolveImageSrc={resolveImageSrc}
                />
              </div>
            );
          }

          if (item.kind === "tools") {
            const isLive = session.status === "running" && idx === timeline.length - 1;
            return (
              <ToolActivityBar
                key={item.key}
                calls={item.calls}
                active={isLive}
                onStop={isLive ? onCancel : undefined}
              />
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

          if (item.kind === "notice") {
            return (
              <div key={item.key} className="turn-notice">
                {item.label}
              </div>
            );
          }

          return (
            <div key={item.key} className="msg-card error">
              <div>{item.message}</div>
            </div>
          );
        })}

        {(session.status === "running" || Boolean(session.statusText)) &&
          (timeline.length === 0 || timeline[timeline.length - 1]!.kind !== "tools") && (
            <ToolActivityBar
              calls={[]}
              active={true}
              fallbackLabel={session.statusText ?? undefined}
              onStop={session.status === "running" ? onCancel : undefined}
            />
          )}
        </div>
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
          <div className={`composer-inner${isDraggingFile ? " drop-target" : ""}`}>
            {sendError && (
              <div style={{ color: "var(--danger-text)", fontSize: 12, fontFamily: "var(--font-mono)" }}>
                {sendError}
              </div>
            )}
            <AttachmentRow
              attachments={attachments}
              onRemove={(idx) => updateAttachments((prev) => prev.filter((_, i) => i !== idx))}
            />

            <textarea
              ref={composerRef}
              rows={1}
              className="composer-textarea"
              enterKeyHint={isMobile ? "enter" : "send"}
              value={text}
              onChange={(e) => updateText(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (!isMobile && e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />

            <div className="composer-bar">
              <div className="composer-controls">
                {projectPicker && <ProjectDropdown {...projectPicker} />}
                {worktreePicker && <WorktreeDropdown {...worktreePicker} />}
                {forkPicker && <ForkDropdown {...forkPicker} />}
                {forkPicker?.selectedSessionId && (
                  <label
                    className="fork-copy-artifacts-toggle"
                    title="Copy artifacts (and custom titles) from the forked conversation"
                  >
                    <input
                      type="checkbox"
                      checked={forkPicker.copyArtifacts}
                      onChange={(e) => forkPicker.onToggleCopyArtifacts(e.target.checked)}
                    />
                    <span>Copy artifacts</span>
                  </label>
                )}
                {session.configOptions
                  .filter((opt) => opt.id !== "mode")
                  .map((opt) => (
                    <ConfigDropdown
                      key={opt.id}
                      option={opt}
                      onSelect={(val) => void onSetConfig(opt.id, val)}
                      onFetchQuota={onFetchQuota}
                    />
                  ))}
                {session.queuedCount > 0 && (
                  <span className="pill green">{session.queuedCount} queued</span>
                )}
              </div>

              {(isMobile || (session.contextUsage && session.contextUsage.size > 0)) && (
                <div className="composer-right">
                  {session.contextUsage && session.contextUsage.size > 0 && (
                    <ContextUsageRing
                      usage={session.contextUsage}
                      softLimit={contextSoftLimit}
                    />
                  )}
                  {isMobile && (
                    <button
                      type="button"
                      className="composer-send-btn"
                      aria-label="Send message"
                      disabled={
                        sending ||
                        (!text.trim() && attachments.length === 0 && reviewComments.length === 0)
                      }
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void submit()}
                    >
                      <svg
                        width="15"
                        height="15"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.9"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M3 8h10" />
                        <path d="M9 4l4 4-4 4" />
                      </svg>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
