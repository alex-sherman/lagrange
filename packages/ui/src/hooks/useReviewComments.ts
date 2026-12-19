import { useCallback, useState } from "react";
import type { ReviewComment } from "../components/ReviewView";

const EMPTY_REVIEW_COMMENTS: ReviewComment[] = [];

export function useReviewComments(
  activeWorkspaceId: string | null,
  draftWorkspaceId: string | null,
) {
  const [byWs, setByWs] = useState<Record<string, ReviewComment[]>>({});

  const removeComment = useCallback((workspaceId: string | null, id: string) => {
    if (!workspaceId) {
      return;
    }
    setByWs((prev) => ({
      ...prev,
      [workspaceId]: (prev[workspaceId] ?? []).filter((c) => c.id !== id),
    }));
  }, []);

  const clearComments = useCallback((workspaceId: string | null) => {
    if (!workspaceId) {
      return;
    }
    setByWs((prev) => ({ ...prev, [workspaceId]: [] }));
  }, []);

  const handleActiveCommentsChange = useCallback(
    (updater: (prev: ReviewComment[]) => ReviewComment[]) => {
      if (!activeWorkspaceId) {
        return;
      }
      setByWs((prev) => ({
        ...prev,
        [activeWorkspaceId]: updater(prev[activeWorkspaceId] ?? []),
      }));
    },
    [activeWorkspaceId],
  );

  const removeActiveComment = useCallback(
    (id: string) => removeComment(activeWorkspaceId, id),
    [removeComment, activeWorkspaceId],
  );
  const clearActiveComments = useCallback(
    () => clearComments(activeWorkspaceId),
    [clearComments, activeWorkspaceId],
  );
  const removeDraftComment = useCallback(
    (id: string) => removeComment(draftWorkspaceId, id),
    [removeComment, draftWorkspaceId],
  );
  const clearDraftComments = useCallback(
    () => clearComments(draftWorkspaceId),
    [clearComments, draftWorkspaceId],
  );

  return {
    activeComments: activeWorkspaceId
      ? (byWs[activeWorkspaceId] ?? EMPTY_REVIEW_COMMENTS)
      : EMPTY_REVIEW_COMMENTS,
    draftComments: draftWorkspaceId
      ? (byWs[draftWorkspaceId] ?? EMPTY_REVIEW_COMMENTS)
      : EMPTY_REVIEW_COMMENTS,
    handleActiveCommentsChange,
    removeActiveComment,
    clearActiveComments,
    removeDraftComment,
    clearDraftComments,
  };
}
