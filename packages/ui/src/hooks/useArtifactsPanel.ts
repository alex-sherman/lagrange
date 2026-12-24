import type React from "react";
import { useCallback, useState } from "react";
import { readStorage, writeStorage } from "../utils";

const ARTIFACTS_WIDTH_KEY = "lagrange.artifactsPanelWidth.v1";

export function clampArtifactsWidth(width: number, viewportWidth?: number): number {
  const vw = viewportWidth ?? (typeof window !== "undefined" ? window.innerWidth : undefined);
  const maxWidth = vw !== undefined ? Math.max(360, vw - 320) : width;
  return Math.max(280, Math.min(maxWidth, Math.round(width)));
}

interface UseArtifactsPanelOptions {
  isCompact: boolean;
  onCloseSidebar: () => void;
  runWithComposerFocus: (update: () => void) => void;
}

export type RightPanelMode = "closed" | "artifacts" | "fork";

export function useArtifactsPanel({
  isCompact,
  onCloseSidebar,
  runWithComposerFocus,
}: UseArtifactsPanelOptions) {
  const [panelMode, setPanelMode] = useState<RightPanelMode>("closed");
  const [selectedArtifactName, setSelectedArtifactName] = useState<string | null>(null);
  const [artifactsPanelWidth, setArtifactsPanelWidth] = useState<number>(() => {
    const fallback = typeof window !== "undefined" ? Math.round(window.innerWidth * 0.5) : 640;
    const saved = Number(readStorage(localStorage, ARTIFACTS_WIDTH_KEY));
    return Number.isFinite(saved) && saved >= 280 ? saved : fallback;
  });
  const [resizingArtifacts, setResizingArtifacts] = useState(false);

  const artifactsOpen = panelMode === "artifacts";
  const forkOpen = panelMode === "fork";
  const panelOpen = panelMode !== "closed";

  const setArtifactsOpen = useCallback((open: boolean) => {
    setPanelMode(open ? "artifacts" : "closed");
  }, []);

  const openFork = useCallback(() => {
    setPanelMode("fork");
    if (isCompact) {
      onCloseSidebar();
    }
  }, [isCompact, onCloseSidebar]);

  const openArtifact = useCallback(
    (name: string) => {
      setSelectedArtifactName(name);
      setPanelMode("artifacts");
      if (isCompact) {
        onCloseSidebar();
      }
    },
    [isCompact, onCloseSidebar],
  );

  const closeArtifacts = useCallback(() => {
    runWithComposerFocus(() => setPanelMode("closed"));
  }, [runWithComposerFocus]);

  const handleResizeStart = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = artifactsPanelWidth;
      setResizingArtifacts(true);
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";

      const onMove = (ev: MouseEvent) => {
        setArtifactsPanelWidth(clampArtifactsWidth(startWidth + (startX - ev.clientX)));
      };
      const onUp = (ev: MouseEvent) => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        setResizingArtifacts(false);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        const finalWidth = clampArtifactsWidth(startWidth + (startX - ev.clientX));
        writeStorage(localStorage, ARTIFACTS_WIDTH_KEY, String(finalWidth));
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [artifactsPanelWidth],
  );

  const resetWidth = useCallback(() => {
    const half = Math.round(window.innerWidth * 0.5);
    setArtifactsPanelWidth(half);
    writeStorage(localStorage, ARTIFACTS_WIDTH_KEY, String(half));
  }, []);

  return {
    panelMode,
    panelOpen,
    artifactsOpen,
    forkOpen,
    setArtifactsOpen,
    openFork,
    selectedArtifactName,
    clampedWidth: clampArtifactsWidth(artifactsPanelWidth),
    resizingArtifacts,
    openArtifact,
    closeArtifacts,
    handleResizeStart,
    resetWidth,
  };
}
