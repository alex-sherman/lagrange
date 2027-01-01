import type React from "react";
import { useCallback, useRef, useState } from "react";

interface UseMobileDrawersOptions {
  isCompact: boolean;
  disabled: boolean;
  sidebarOpen?: boolean;
  artifactsOpen?: boolean;
  hasActiveSession?: boolean;
  rightDrawerWidth?: number;
  onSetSidebarOpen?: (open: boolean) => void;
  onSetArtifactsOpen?: (open: boolean) => void;
}

export function useMobileDrawers({
  isCompact,
  disabled,
  sidebarOpen = false,
  artifactsOpen = false,
  hasActiveSession = false,
  rightDrawerWidth,
  onSetSidebarOpen,
  onSetArtifactsOpen,
}: UseMobileDrawersOptions) {
  const [sidebarDragPx, setSidebarDragPx] = useState<number | null>(null);
  const [artifactsDragPx, setArtifactsDragPx] = useState<number | null>(null);
  const swipeRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastTime: number;
    velocity: number;
    sidebarWidth: number;
    artifactsWidth: number;
    action:
      | "pending"
      | "open-sidebar"
      | "close-sidebar"
      | "open-artifacts"
      | "close-artifacts"
      | "vertical";
  } | null>(null);

  const cancelSwipe = useCallback(() => {
    swipeRef.current = null;
    setSidebarDragPx(null);
    setArtifactsDragPx(null);
  }, []);

  const handleTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (!isCompact || disabled || e.defaultPrevented || e.touches.length !== 1) {
        cancelSwipe();
        return;
      }
      const touch = e.touches[0]!;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(
          'input, textarea, select, canvas, iframe, [contenteditable], [draggable="true"], [data-no-drawer-swipe]',
        )
      ) {
        swipeRef.current = null;
        return;
      }
      if (target) {
        let cur: HTMLElement | null = target;
        while (cur && cur !== e.currentTarget) {
          const style = window.getComputedStyle(cur);
          if (style.touchAction === "none") {
            swipeRef.current = null;
            return;
          }
          // Don't hijack horizontal scrolling inside code blocks or diff tables when drawers are closed.
          if (
            !sidebarOpen &&
            !artifactsOpen &&
            cur.scrollWidth > cur.clientWidth + 1 &&
            (style.overflowX === "auto" || style.overflowX === "scroll")
          ) {
            swipeRef.current = null;
            return;
          }
          cur = cur.parentElement;
        }
      }
      swipeRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        lastX: touch.clientX,
        lastTime: performance.now(),
        velocity: 0,
        sidebarWidth: Math.min(window.innerWidth * 0.84, 310),
        artifactsWidth: rightDrawerWidth ?? window.innerWidth,
        action: "pending",
      };
    },
    [isCompact, disabled, sidebarOpen, artifactsOpen, rightDrawerWidth, cancelSwipe],
  );

  const handleTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const s = swipeRef.current;
      if (!s) {
        return;
      }
      if (e.defaultPrevented || e.touches.length !== 1) {
        cancelSwipe();
        return;
      }
      const touch = e.touches[0]!;
      const dx = touch.clientX - s.startX;
      const dy = touch.clientY - s.startY;

      if (s.action === "pending") {
        if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
          s.action = "vertical";
          return;
        }
        if (Math.abs(dx) <= 14 || Math.abs(dx) <= Math.abs(dy) * 1.4) {
          return;
        }
        if (sidebarOpen) {
          if (dx < 0 && onSetSidebarOpen) {
            s.action = "close-sidebar";
          } else {
            return;
          }
        } else if (artifactsOpen) {
          if (dx > 0 && onSetArtifactsOpen) {
            s.action = "close-artifacts";
          } else {
            return;
          }
        } else if (dx > 0 && onSetSidebarOpen) {
          s.action = "open-sidebar";
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
        } else if (dx < 0 && hasActiveSession && onSetArtifactsOpen) {
          s.action = "open-artifacts";
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
        } else {
          return;
        }
      }
      if (s.action === "vertical") {
        return;
      }

      const now = performance.now();
      const dt = now - s.lastTime;
      if (dt > 0) {
        s.velocity = (touch.clientX - s.lastX) / dt;
      }
      s.lastX = touch.clientX;
      s.lastTime = now;

      if (s.action === "open-sidebar" || s.action === "close-sidebar") {
        const base = s.action === "open-sidebar" ? 0 : s.sidebarWidth;
        setSidebarDragPx(Math.max(0, Math.min(s.sidebarWidth, base + dx)));
      } else if (s.action === "open-artifacts" || s.action === "close-artifacts") {
        const base = s.action === "open-artifacts" ? 0 : s.artifactsWidth;
        setArtifactsDragPx(Math.max(0, Math.min(s.artifactsWidth, base - dx)));
      }
    },
    [sidebarOpen, artifactsOpen, hasActiveSession, onSetArtifactsOpen, cancelSwipe],
  );

  const handleTouchEnd = useCallback(() => {
    const s = swipeRef.current;
    swipeRef.current = null;
    if (!s || s.action === "pending" || s.action === "vertical") {
      setSidebarDragPx(null);
      setArtifactsDragPx(null);
      return;
    }
    const dx = s.lastX - s.startX;
    if (s.action === "open-sidebar" || s.action === "close-sidebar") {
      const base = s.action === "open-sidebar" ? 0 : s.sidebarWidth;
      const finalOffset = Math.max(0, Math.min(s.sidebarWidth, base + dx));
      const shouldOpen =
        s.action === "open-sidebar"
          ? finalOffset > s.sidebarWidth * 0.28 || s.velocity > 0.35
          : !(finalOffset < s.sidebarWidth * 0.72 || s.velocity < -0.35);
      onSetSidebarOpen?.(shouldOpen);
      setSidebarDragPx(null);
    } else if (s.action === "open-artifacts" || s.action === "close-artifacts") {
      const base = s.action === "open-artifacts" ? 0 : s.artifactsWidth;
      const finalOffset = Math.max(0, Math.min(s.artifactsWidth, base - dx));
      const shouldOpen =
        s.action === "open-artifacts"
          ? finalOffset > s.artifactsWidth * 0.28 || s.velocity < -0.35
          : !(finalOffset < s.artifactsWidth * 0.72 || s.velocity > 0.35);
      onSetArtifactsOpen?.(shouldOpen);
      setArtifactsDragPx(null);
    }
  }, [onSetSidebarOpen, onSetArtifactsOpen]);

  const drawerWidth =
    typeof window !== "undefined" ? Math.min(window.innerWidth * 0.84, 310) : 310;
  const artifactsDrawerWidth =
    rightDrawerWidth ?? (typeof window !== "undefined" ? window.innerWidth : 440);
  const sidebarProgress =
    sidebarDragPx !== null ? sidebarDragPx / drawerWidth : sidebarOpen ? 1 : 0;
  const artifactsProgress =
    artifactsDragPx !== null ? artifactsDragPx / artifactsDrawerWidth : artifactsOpen ? 1 : 0;

  return {
    sidebarDragPx,
    artifactsDragPx,
    drawerWidth,
    artifactsDrawerWidth,
    backdropOpacity: Math.max(sidebarProgress, artifactsProgress),
    anyDrawerDragging: sidebarDragPx !== null || artifactsDragPx !== null,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
  };
}
