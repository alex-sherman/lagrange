import { memo, useEffect, useState } from "react";
import type {
  ProjectAction,
  ProjectActionRun,
  VcsStatusFlags,
  Workspace,
} from "@lagrange/shared";
import type { LagrangeClient } from "../api";
import type { SidePanelTab } from "../hooks/useArtifactsPanel";
import { isTypingTarget } from "../utils";
import { ArtifactsView } from "./ArtifactsView";
import { ReviewView, type ReviewComment } from "./ReviewView";
import { VcsIndicators } from "./VcsIndicators";

interface SidePanelProps {
  client: LagrangeClient;
  activeTab: SidePanelTab;
  onSelectTab: (tab: SidePanelTab) => void;
  open: boolean;
  compact: boolean;
  sessionId: string | null;
  selectedArtifactName: string | null;
  workspace: Workspace | null;
  activeVcsStatus: VcsStatusFlags | undefined;
  reviewComments: ReviewComment[];
  onReviewCommentsChange: (updater: (prev: ReviewComment[]) => ReviewComment[]) => void;
  projectActions: ProjectAction[];
  projectActionRuns: Record<string, ProjectActionRun>;
  onRunProjectAction: (action: ProjectAction) => void;
  onSelectSessionId?: (sessionId: string) => void;
  onReviewTreeOpenChange?: (open: boolean) => void;
  onClose: () => void;
}

export function resolveSidePanelTab(
  requested: SidePanelTab,
  hasSession: boolean,
  hasWorkspace: boolean,
  hasActions: boolean,
): SidePanelTab | null {
  if (requested === "artifacts" && hasSession) {
    return "artifacts";
  }
  if (requested === "diff" && hasWorkspace) {
    return "diff";
  }
  if (requested === "actions" && hasActions) {
    return "actions";
  }
  if (hasSession) {
    return "artifacts";
  }
  if (hasWorkspace) {
    return "diff";
  }
  if (hasActions) {
    return "actions";
  }
  return null;
}

export const SidePanel = memo(function SidePanel({
  client,
  activeTab,
  onSelectTab,
  open,
  compact,
  sessionId,
  selectedArtifactName,
  workspace,
  activeVcsStatus,
  reviewComments,
  onReviewCommentsChange,
  projectActions,
  projectActionRuns,
  onRunProjectAction,
  onSelectSessionId,
  onReviewTreeOpenChange,
  onClose,
}: SidePanelProps) {
  const hasSession = Boolean(sessionId);
  const hasWorkspace = Boolean(workspace);
  const hasActions = projectActions.length > 0;
  const effectiveTab = resolveSidePanelTab(activeTab, hasSession, hasWorkspace, hasActions);
  const [confirmingActionId, setConfirmingActionId] = useState<string | null>(null);

  useEffect(() => {
    if (!open || effectiveTab !== "actions") {
      setConfirmingActionId(null);
    }
  }, [open, effectiveTab]);

  const runningActions = projectActions.filter(
    (a) => projectActionRuns[a.id]?.status === "running",
  );
  const hasRunningAction = runningActions.length > 0;
  const hasFailedAction =
    !hasRunningAction &&
    projectActions.some((a) => projectActionRuns[a.id]?.status === "failed");
  const actionsTabLabel =
    runningActions.length === 1
      ? runningActions[0]!.label
      : runningActions.length > 1
        ? `${runningActions.length} running`
        : "Actions";

  useEffect(() => {
    if (!open || effectiveTab !== "actions") {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      if (isTypingTarget(e.target)) {
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        if (confirmingActionId) {
          setConfirmingActionId(null);
          return;
        }
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, effectiveTab, onClose, confirmingActionId]);

  if (!effectiveTab) {
    return null;
  }

  return (
    <div className="side-panel">
      <div className="side-panel-tabs" role="tablist" aria-label="Side panel">
        <div className="side-panel-tab-list">
          {hasSession && (
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "artifacts"}
              className={`side-panel-tab${effectiveTab === "artifacts" ? " active" : ""}`}
              title="Artifacts (Ctrl+T)"
              onClick={() => onSelectTab("artifacts")}
            >
              <span>Artifacts</span>
            </button>
          )}
          {hasWorkspace && (
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "diff"}
              className={`side-panel-tab${effectiveTab === "diff" ? " active" : ""}`}
              title="Diff (Ctrl+G)"
              onClick={() => onSelectTab("diff")}
            >
              <span>Diff</span>
              <VcsIndicators status={activeVcsStatus} />
            </button>
          )}
          {hasActions && (
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "actions"}
              className={`side-panel-tab${effectiveTab === "actions" ? " active" : ""}${hasRunningAction ? " running" : hasFailedAction ? " failed" : ""}`}
              title={
                hasRunningAction
                  ? `Running: ${runningActions.map((a) => a.label).join(", ")}`
                  : "Project actions (.lagrange.json)"
              }
              onClick={() => onSelectTab("actions")}
            >
              {hasRunningAction ? (
                <span className="side-panel-action-dot running" aria-hidden="true" />
              ) : hasFailedAction ? (
                <span className="side-panel-action-dot failed" aria-hidden="true" />
              ) : null}
              <span>{actionsTabLabel}</span>
            </button>
          )}
        </div>
        <button
          type="button"
          className="icon-btn side-panel-close-btn"
          aria-label="Close panel"
          title="Close panel (Esc)"
          onClick={onClose}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path
              d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>

      <div className="side-panel-content">
        {effectiveTab === "artifacts" && sessionId && (
          <ArtifactsView
            client={client}
            sessionId={sessionId}
            initialArtifactName={selectedArtifactName}
            open={open && effectiveTab === "artifacts"}
            onClose={onClose}
          />
        )}

        {effectiveTab === "diff" && workspace && open && (
          <ReviewView
            client={client}
            workspace={workspace}
            activeSessionId={sessionId}
            compact={compact}
            comments={reviewComments}
            onCommentsChange={onReviewCommentsChange}
            onSelectSessionId={onSelectSessionId}
            onTreeOpenChange={onReviewTreeOpenChange}
            onClose={onClose}
          />
        )}

        {effectiveTab === "actions" && (
          <div className="project-actions-view" tabIndex={-1}>
            <div className="project-actions-list">
              {projectActions.map((action) => {
                const run = projectActionRuns[action.id];
                const isRunning = run?.status === "running";
                const statusLabel =
                  run?.status === "running"
                    ? "running"
                    : run?.status === "succeeded"
                      ? "done"
                      : run?.status === "failed"
                        ? `exit ${run.exitCode ?? "?"}`
                        : null;
                return (
                  <div key={action.id} className="project-action-card">
                    <div className="project-action-head">
                      <div className="project-action-meta">
                        <div className="project-action-title">
                          <span>{action.label}</span>
                          {statusLabel && (
                            <span
                              className={`pill ${
                                run?.status === "succeeded"
                                  ? "green"
                                  : run?.status === "failed"
                                    ? "danger"
                                    : ""
                              }`}
                            >
                              {statusLabel}
                            </span>
                          )}
                        </div>
                        <code className="project-action-cmd" title={action.command}>
                          {action.cwd ? `${action.cwd} $ ` : ""}
                          {action.command}
                        </code>
                      </div>
                      <button
                        type="button"
                        className="secondary-btn"
                        style={
                          confirmingActionId === action.id
                            ? { borderColor: "var(--danger-text)", color: "var(--danger-text)" }
                            : undefined
                        }
                        disabled={isRunning}
                        onBlur={() => {
                          setConfirmingActionId((prev) => (prev === action.id ? null : prev));
                        }}
                        onClick={() => {
                          if (action.confirm && confirmingActionId !== action.id) {
                            setConfirmingActionId(action.id);
                            return;
                          }
                          setConfirmingActionId(null);
                          onRunProjectAction(action);
                        }}
                      >
                        {isRunning
                          ? "Running..."
                          : confirmingActionId === action.id
                            ? "Confirm?"
                            : "Run"}
                      </button>
                    </div>
                    {run?.output && (
                      <pre className="project-action-output">{run.output.trim()}</pre>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
});
