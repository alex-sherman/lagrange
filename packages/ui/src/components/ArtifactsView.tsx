import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorMessage, type SessionArtifact } from "@lagrange/shared";
import type { LagrangeClient } from "../api";
import { usePlatform } from "../platform";
import { handleScrollKey, isTypingTarget, resolveSessionAssetSrc } from "../utils";
import { Dropdown } from "./Dropdown";
import { HtmlPreviewBlock } from "./HtmlPreviewBlock";
import { Markdown } from "./Markdown";

interface ArtifactsViewProps {
  client: LagrangeClient;
  sessionId: string;
  initialArtifactName?: string | null;
  open?: boolean;
  onClose: () => void;
}

function formatArtifactTitle(name: string): string {
  return name.replace(/\.(?:md|html?)$/i, "").replace(/[_-]+/g, " ");
}

export const ArtifactsView = memo(function ArtifactsView({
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
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const reqIdRef = useRef(0);
  const etagRef = useRef<string | null>(null);

  useEffect(() => {
    etagRef.current = null;
    setArtifacts([]);
  }, [sessionId]);

  const loadArtifacts = useCallback(
    async (force = false) => {
      const reqId = ++reqIdRef.current;
      const hasCached = etagRef.current !== null;
      if (!hasCached) {
        setLoading(true);
      }
      setErrorMsg(null);
      try {
        const res = await client.listSessionArtifacts(
          sessionId,
          force ? null : etagRef.current,
        );
        if (reqId === reqIdRef.current) {
          if (res.etag) {
            etagRef.current = res.etag;
          }
          if (!res.unchanged && res.artifacts) {
            setArtifacts(res.artifacts);
          }
        }
      } catch (err) {
        if (reqId === reqIdRef.current) {
          setErrorMsg(errorMessage(err));
        }
      } finally {
        if (reqId === reqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [client, sessionId],
  );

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
        void loadArtifacts();
        scrollRef.current?.focus({ preventScroll: true });
      }
    }
  }, [initialArtifactName, open, loadArtifacts]);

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
    (src: string): string =>
      resolveSessionAssetSrc(
        (sid, name) => client.getArtifactFileUrl(sid, name, activeArtifact?.updatedAt),
        sessionId,
        src,
      ),
    [client, sessionId, activeArtifact?.updatedAt],
  );

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      if (isTypingTarget(e.target)) {
        return;
      }
      if (e.target instanceof HTMLElement && e.target.closest(".config-menu")) {
        return;
      }

      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "r") {
        e.preventDefault();
        void loadArtifacts(true);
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
      } else {
        handleScrollKey(e, scrollRef.current, { homeEnd: true });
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
            <Dropdown
              label={
                <span className="artifact-dropdown-label">
                  {formatArtifactTitle(activeArtifact.name)}
                </span>
              }
              title={activeArtifact.name}
              triggerClassName="artifact-dropdown-trigger"
              dropdownId="panel-top"
              menuDown
              resetOn={open}
            >
              {(close) =>
                artifacts.map((art) => (
                  <button
                    key={art.name}
                    type="button"
                    className={`config-menu-item${activeArtifact.name === art.name ? " active" : ""}`}
                    title={art.name}
                    onClick={() => {
                      setSelectedName(art.name);
                      close();
                      if (scrollRef.current) {
                        scrollRef.current.scrollTop = 0;
                        scrollRef.current.focus({ preventScroll: true });
                      }
                    }}
                  >
                    <span>{formatArtifactTitle(art.name)}</span>
                  </button>
                ))
              }
            </Dropdown>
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

        {activeArtifact &&
          (/\.html?$/i.test(activeArtifact.name) ? (
            <HtmlPreviewBlock
              html={activeArtifact.content}
              label={activeArtifact.name}
              fullHeight
            />
          ) : (
            <article className="artifact-article">
              <Markdown
                text={activeArtifact.content}
                resolveImageSrc={resolveImageSrc}
                onOpenArtifact={handleOpenArtifact}
              />
            </article>
          ))}
      </div>
    </div>
  );
});
