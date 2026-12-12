import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionArtifact } from "@lagrange/shared";
import type { LagrangeClient } from "../api";
import { usePlatform } from "../platform";
import { Markdown } from "./Markdown";

interface ArtifactsViewProps {
  client: LagrangeClient;
  sessionId: string;
  initialArtifactName?: string | null;
  open?: boolean;
  onClose: () => void;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function formatArtifactTitle(name: string): string {
  return name.replace(/\.md$/i, "").replace(/[_-]+/g, " ");
}

export function ArtifactsView({
  client,
  sessionId,
  initialArtifactName,
  open = true,
  onClose,
}: ArtifactsViewProps) {
  const platform = usePlatform();
  const [artifacts, setArtifacts] = useState<SessionArtifact[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedName, setSelectedName] = useState<string | null>(initialArtifactName ?? null);
  const [menuOpen, setMenuOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const reqIdRef = useRef(0);

  const loadArtifacts = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const list = await client.listSessionArtifacts(sessionId);
      if (reqId === reqIdRef.current) {
        setArtifacts(list);
      }
    } catch (err) {
      if (reqId === reqIdRef.current) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  }, [client, sessionId]);

  const handleOpenArtifact = useCallback((name: string) => {
    setSelectedName(name);
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadArtifacts();
      scrollRef.current?.focus({ preventScroll: true });
    }
  }, [open, loadArtifacts]);

  useEffect(() => {
    if (initialArtifactName) {
      setSelectedName(initialArtifactName);
      if (open) {
        scrollRef.current?.focus({ preventScroll: true });
      }
    }
  }, [initialArtifactName, open]);

  const activeArtifact = useMemo(() => {
    if (artifacts.length === 0) {
      return null;
    }
    if (selectedName) {
      const lower = selectedName.toLowerCase();
      const match = artifacts.find((a) => a.name.toLowerCase() === lower);
      if (match) {
        return match;
      }
    }
    return artifacts[0]!;
  }, [artifacts, selectedName]);

  const activeIdx = useMemo(() => {
    if (!activeArtifact) {
      return -1;
    }
    return artifacts.findIndex((a) => a.name === activeArtifact.name);
  }, [artifacts, activeArtifact]);

  const resolveImageSrc = useCallback(
    (src: string): string => {
      const trimmed = src.trim();
      if (!trimmed || /^https?:|^data:/i.test(trimmed)) {
        return trimmed;
      }
      const normalized = trimmed.replace(/^file:\/\//i, "").replace(/\\/g, "/");
      const brainMatch = /\/brain\/[^/]+\/(.+)$/i.exec(normalized);
      const relName = brainMatch ? brainMatch[1]! : normalized.replace(/^\.?\//, "");
      return client.getArtifactFileUrl(sessionId, decodeURIComponent(relName));
    },
    [client, sessionId],
  );

  useEffect(() => {
    if (!menuOpen) {
      return;
    }
    const onDocClick = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDocClick);
    return () => window.removeEventListener("mousedown", onDocClick);
  }, [menuOpen]);

  useEffect(() => {
    if (!open) {
      setMenuOpen(false);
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
        onClose();
      } else if (e.key === "r") {
        e.preventDefault();
        void loadArtifacts();
      } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && artifacts.length > 1) {
        e.preventDefault();
        const delta = e.key === "ArrowRight" ? 1 : -1;
        const nextIdx = Math.max(0, Math.min(artifacts.length - 1, activeIdx + delta));
        const next = artifacts[nextIdx];
        if (next) {
          setSelectedName(next.name);
          if (scrollRef.current) {
            scrollRef.current.scrollTop = 0;
          }
        }
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const el = scrollRef.current;
        if (!el) {
          return;
        }
        e.preventDefault();
        el.scrollBy({ top: e.key === "ArrowDown" ? 80 : -80 });
      } else if (e.key === "PageDown" || e.key === "PageUp") {
        const el = scrollRef.current;
        if (!el) {
          return;
        }
        e.preventDefault();
        const step = Math.max(120, Math.floor(el.clientHeight * 0.85));
        el.scrollBy({ top: e.key === "PageDown" ? step : -step });
      } else if (e.key === "Home" || e.key === "End") {
        const el = scrollRef.current;
        if (!el) {
          return;
        }
        e.preventDefault();
        el.scrollTop = e.key === "Home" ? 0 : el.scrollHeight;
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, artifacts, activeIdx, loadArtifacts, onClose]);

  return (
    <div className="artifacts-view">
      <div className="review-toolbar">
        <div className="artifacts-selector">
          {artifacts.length > 1 && activeArtifact ? (
            <div className="config-dropdown" ref={dropdownRef}>
              <button
                type="button"
                className={`config-trigger artifact-dropdown-trigger${menuOpen ? " open" : ""}`}
                title={activeArtifact.name}
                onClick={() => setMenuOpen((o) => !o)}
              >
                <span className="artifact-dropdown-label">
                  {formatArtifactTitle(activeArtifact.name)}
                </span>
                <span className="config-caret">▾</span>
              </button>
              {menuOpen && (
                <div className="config-menu down">
                  {artifacts.map((art) => (
                    <button
                      key={art.name}
                      type="button"
                      className={`config-menu-item${activeArtifact.name === art.name ? " active" : ""}`}
                      title={art.name}
                      onClick={() => {
                        setSelectedName(art.name);
                        setMenuOpen(false);
                        if (scrollRef.current) {
                          scrollRef.current.scrollTop = 0;
                          scrollRef.current.focus({ preventScroll: true });
                        }
                      }}
                    >
                      <span>{formatArtifactTitle(art.name)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <span className="review-toolbar-summary">
              {loading
                ? "Loading artifacts..."
                : activeArtifact
                  ? formatArtifactTitle(activeArtifact.name)
                  : "Artifacts"}
            </span>
          )}
        </div>
        {activeArtifact && platform.openInEditor && (
          <div className="review-toolbar-actions">
            <button
              type="button"
              className="secondary-btn"
              onClick={() => void platform.openInEditor?.(activeArtifact.absPath)}
            >
              Open in Editor
            </button>
          </div>
        )}
      </div>

      <div className="artifacts-body" ref={scrollRef} tabIndex={-1}>
        {errorMsg && <div className="connect-error">{errorMsg}</div>}

        {!loading && !errorMsg && !activeArtifact && (
          <div className="empty-state">
            <div>No artifacts for this conversation yet.</div>
            <div style={{ fontSize: 12 }}>
              Press <span className="kbd">Ctrl+T</span> or <span className="kbd">Esc</span> to
              return to Chat.
            </div>
          </div>
        )}

        {activeArtifact && (
          <article className="artifact-article">
            <Markdown
              text={activeArtifact.content}
              resolveImageSrc={resolveImageSrc}
              onOpenArtifact={handleOpenArtifact}
            />
          </article>
        )}
      </div>
    </div>
  );
}
