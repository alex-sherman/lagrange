import { useEffect, type RefObject } from "react";

export function useClickOutside(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  onOutside: () => void,
): void {
  useEffect(() => {
    if (!active) {
      return;
    }
    const onMouseDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onOutside();
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => window.removeEventListener("mousedown", onMouseDown);
  }, [ref, active, onOutside]);
}

export function isTypingTarget(target: EventTarget | null, exclude?: HTMLElement | null): boolean {
  if (!(target instanceof HTMLElement) || (exclude && target === exclude)) {
    return false;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function handleScrollKey(
  e: KeyboardEvent,
  el: HTMLElement | null,
  opts: { homeEnd?: boolean; allowArrows?: boolean } = {},
): boolean {
  if (!el) {
    return false;
  }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    if (opts.allowArrows === false) {
      return false;
    }
    e.preventDefault();
    el.scrollBy({ top: e.key === "ArrowDown" ? 80 : -80 });
    return true;
  }
  if (e.key === "PageDown" || e.key === "PageUp") {
    e.preventDefault();
    const step = Math.max(120, Math.floor(el.clientHeight * 0.85));
    el.scrollBy({ top: e.key === "PageDown" ? step : -step });
    return true;
  }
  if (opts.homeEnd && (e.key === "Home" || e.key === "End")) {
    e.preventDefault();
    el.scrollTop = e.key === "Home" ? 0 : el.scrollHeight;
    return true;
  }
  return false;
}

export function readStorage(storage: Storage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorage(storage: Storage, key: string, value: string | null): void {
  try {
    if (value === null) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, value);
    }
  } catch {
    // Ignore storage errors (private mode / quota).
  }
}

export function resolveSessionAssetSrc(
  getArtifactFileUrl: (sessionId: string, fileName: string) => string,
  sessionId: string,
  src: string,
): string {
  const trimmed = src.trim();
  if (!trimmed || /^https?:|^data:/i.test(trimmed)) {
    return trimmed;
  }
  const normalized = trimmed
    .replace(/^file:\/\//i, "")
    .replace(/\\/g, "/")
    .replace(/^\/+([A-Za-z]:\/)/, "$1");
  const brainMatch = /\/brain\/[^/]+\/(.+)$/i.exec(normalized);
  const rawName = brainMatch ? brainMatch[1]! : normalized.replace(/^\.\//, "");
  let decoded = rawName;
  try {
    decoded = decodeURIComponent(rawName);
  } catch {
    // Keep raw path when not percent-encoded
  }
  return getArtifactFileUrl(sessionId, decoded);
}
