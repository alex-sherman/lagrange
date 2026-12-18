import type React from "react";
import { useEffect, useRef, useState } from "react";
import type { AgentQuestionItem } from "@lagrange/shared";
import { isTypingTarget } from "../utils";

export function QuestionCard({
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
  const [customByQ, setCustomByQ] = useState<Record<number, string>>({});
  const [customOpenByQ, setCustomOpenByQ] = useState<Record<number, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const customInputRef = useRef<HTMLInputElement | null>(null);

  const isActive = interactive && !dismissed;
  const hasMultiple = questions.length > 1;
  const safePageIdx = Math.min(pageIdx, Math.max(0, questions.length - 1));
  const currentQ = questions[safePageIdx]!;
  const isSingleQuickSelect = !hasMultiple && !currentQ.isMultiSelect;
  const currentCustom = customByQ[safePageIdx] ?? "";
  const isCustomOpen = Boolean(customOpenByQ[safePageIdx] || currentCustom);

  const openCustomInput = (qIdx: number) => {
    if (!isActive || submitting) {
      return;
    }
    setCustomOpenByQ((prev) => ({ ...prev, [qIdx]: true }));
    if (!questions[qIdx]?.isMultiSelect) {
      setSelectedByQ((prev) => ({ ...prev, [qIdx]: [] }));
    }
    requestAnimationFrame(() => customInputRef.current?.focus());
  };

  const handleOptionClick = async (qIdx: number, opt: string, isMulti: boolean) => {
    if (!isActive || submitting) {
      return;
    }
    if (!isMulti) {
      setCustomByQ((prev) => (prev[qIdx] ? { ...prev, [qIdx]: "" } : prev));
      setCustomOpenByQ((prev) => (prev[qIdx] ? { ...prev, [qIdx]: false } : prev));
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

  const getPicksForQuestion = (idx: number): string[] => {
    const picks = [...(selectedByQ[idx] ?? [])];
    const custom = (customByQ[idx] ?? "").trim();
    if (custom) {
      picks.push(custom);
    }
    return picks;
  };

  const hasAnySelection = questions.some((_, idx) => getPicksForQuestion(idx).length > 0);

  const handleSubmitMulti = async () => {
    if (!isActive || submitting || !hasAnySelection) {
      return;
    }
    const lines = questions
      .map((q, idx) => {
        const picks = getPicksForQuestion(idx);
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
      if (isTypingTarget(e.target, composer)) {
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

      if (e.key === "Enter" && !e.shiftKey && hasAnySelection) {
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
        } else if (optIdx === currentQ.options.length) {
          e.preventDefault();
          openCustomInput(safePageIdx);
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
    customByQ,
    submitting,
    composerRef,
  ]);

  const picked = selectedByQ[safePageIdx] ?? [];
  const otherNum = currentQ.options.length + 1;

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
                onClick={() =>
                  void handleOptionClick(safePageIdx, opt, Boolean(currentQ.isMultiSelect))
                }
              >
                <span className="question-option-num">{optIdx + 1}.</span>
                <span>{opt}</span>
              </button>
            );
          })}
          {isActive &&
            (isCustomOpen ? (
              <div
                className={`question-option question-custom${currentCustom.trim() ? " selected" : ""}`}
                onClick={() => customInputRef.current?.focus()}
              >
                <span className="question-option-num">{otherNum}.</span>
                <input
                  ref={customInputRef}
                  type="text"
                  className="question-custom-input"
                  placeholder="Write in your answer..."
                  value={currentCustom}
                  disabled={submitting}
                  onChange={(e) => {
                    const val = e.target.value;
                    setCustomByQ((prev) => ({ ...prev, [safePageIdx]: val }));
                    if (val && !currentQ.isMultiSelect) {
                      setSelectedByQ((prev) => ({ ...prev, [safePageIdx]: [] }));
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      if (!currentCustom.trim()) {
                        setCustomOpenByQ((prev) => ({ ...prev, [safePageIdx]: false }));
                      }
                      customInputRef.current?.blur();
                    } else if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      e.stopPropagation();
                      if (hasMultiple && safePageIdx < questions.length - 1) {
                        setPageIdx(safePageIdx + 1);
                      } else if (hasAnySelection) {
                        void handleSubmitMulti();
                      }
                    }
                  }}
                />
              </div>
            ) : (
              <button
                type="button"
                className="question-option question-other-btn"
                disabled={submitting}
                onClick={() => openCustomInput(safePageIdx)}
              >
                <span className="question-option-num">{otherNum}.</span>
                <span>Other...</span>
              </button>
            ))}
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
          {(!isSingleQuickSelect || currentCustom.trim().length > 0) && (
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
