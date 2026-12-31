import { useEffect, useMemo, useState } from "react";
import {
  formatToolDuration,
  isTerminalToolStatus,
  type ToolCallEntry,
} from "./chat-timeline";

export function ToolActivityBar({
  calls,
  active,
  fallbackLabel,
  onStop,
}: {
  calls: ToolCallEntry[];
  active: boolean;
  fallbackLabel?: string;
  onStop?: () => Promise<void> | void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const canExpand = calls.length > 0;
  const hasRunningCall =
    active &&
    calls.some(
      (c) =>
        c.startedAt !== undefined &&
        c.finishedAt === undefined &&
        !isTerminalToolStatus(c.status),
    );

  useEffect(() => {
    if (!hasRunningCall) {
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, [hasRunningCall]);

  const currentCall = useMemo(() => {
    for (let i = calls.length - 1; i >= 0; i--) {
      if (calls[i]!.status === "in_progress" || calls[i]!.status === "pending") {
        return calls[i]!;
      }
    }
    return calls[calls.length - 1] ?? null;
  }, [calls]);

  const getCallDurationMs = (call: ToolCallEntry): number | null => {
    if (call.startedAt === undefined) {
      return null;
    }
    if (call.finishedAt !== undefined) {
      return call.finishedAt - call.startedAt;
    }
    if (active && !isTerminalToolStatus(call.status)) {
      return Math.max(0, now - call.startedAt);
    }
    return null;
  };

  const summaryDurationMs = useMemo(() => {
    if (active && currentCall) {
      return getCallDurationMs(currentCall);
    }
    let minStart = Infinity;
    let maxEnd = -Infinity;
    for (const call of calls) {
      if (call.startedAt !== undefined && call.finishedAt !== undefined) {
        if (call.startedAt < minStart) {
          minStart = call.startedAt;
        }
        if (call.finishedAt > maxEnd) {
          maxEnd = call.finishedAt;
        }
      }
    }
    return Number.isFinite(minStart) && maxEnd >= minStart ? maxEnd - minStart : null;
  }, [active, currentCall, calls, now]);

  const label = currentCall ? currentCall.title : (fallbackLabel || "Working...");

  return (
    <div className={`tool-activity${active ? " active" : ""}${expanded ? " expanded" : ""}`}>
      {expanded && canExpand && (
        <div className="tool-activity-list">
          {calls.map((call) => {
            const isRunning =
              active && (call.status === "in_progress" || call.status === "pending");
            const dotClass =
              call.status === "failed" || call.status === "error"
                ? "failed"
                : isRunning
                  ? "running"
                  : "completed";
            const durationMs = getCallDurationMs(call);
            return (
              <div key={call.toolCallId} className="tool-activity-item" title={call.title}>
                <span className={`tool-activity-dot ${dotClass}`} />
                <span className="tool-activity-item-title">{call.title}</span>
                {durationMs !== null && (
                  <span className="tool-activity-duration">{formatToolDuration(durationMs)}</span>
                )}
              </div>
            );
          })}
        </div>
      )}
      <div className="tool-activity-row">
        <button
          type="button"
          className="tool-activity-bar"
          disabled={!canExpand}
          aria-expanded={canExpand ? expanded : undefined}
          onClick={() => {
            if (canExpand) {
              setExpanded((v) => !v);
            }
          }}
          title={canExpand ? (expanded ? "Collapse tool calls" : "Expand tool calls") : undefined}
        >
          {!active &&
            currentCall &&
            (currentCall.status === "failed" || currentCall.status === "error") && (
              <span className="tool-activity-dot failed" />
            )}
          <span className={`tool-activity-text${active ? " shimmer" : ""}`}>{label}</span>
          {summaryDurationMs !== null && (
            <span className="tool-activity-duration">{formatToolDuration(summaryDurationMs)}</span>
          )}
          {calls.length > 1 && <span className="tool-activity-count">{calls.length}</span>}
        </button>
        {active && onStop && (
          <button
            type="button"
            className="tool-activity-stop"
            title="Stop (Ctrl+.)"
            aria-label="Stop"
            onClick={() => void onStop()}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
              <rect x="2" y="2" width="8" height="8" rx="1.5" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}
