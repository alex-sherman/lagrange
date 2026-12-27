import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorMessage, type ArtifactShare, type SessionArtifact } from "@lagrange/shared";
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
  const [sharesByName, setSharesByName] = useState<Record<string, ArtifactShare>>({});
  const [shareCopied, setShareCopied] = useState(false);
  const shareTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const reqIdRef = useRef(0);
  const etagRef = useRef<string | null>(null);

  useEffect(() => {
    etagRef.current = null;
    setArtifacts([]);
    setSharesByName({});
  }, [sessionId]);

  const loadShares = useCallback(async () => {
    try {
      const shares = await client.listArtifactShares(sessionId);
      setSharesByName(Object.fromEntries(shares.map((s) => [s.artifactName, s])));
    } catch {
      // Ignore share list errors
    }
  }, [client, sessionId]);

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
      void loadShares();
      scrollRef.current?.focus({ preventScroll: true });
    }
  }, [open, loadArtifacts, loadShares]);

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
    setShareCopied(false);
    return () => {
      if (shareTimerRef.current) {
        clearTimeout(shareTimerRef.current);
        shareTimerRef.current = null;
      }
    };
  }, [sessionId, activeArtifact?.name]);

  const activeShare = activeArtifact ? sharesByName[activeArtifact.name] ?? null : null;

  const handleShareOrCopy = useCallback(async () => {
    if (!activeArtifact) {
      return;
    }
    try {
      const res = await client.shareArtifact(sessionId, activeArtifact.name);
      setSharesByName((prev) => ({ ...prev, [activeArtifact.name]: res.share }));
      if (platform.copyText) {
        await platform.copyText(res.url);
      } else {
        await navigator.clipboard.writeText(res.url);
      }
      setShareCopied(true);
      if (shareTimerRef.current) {
        clearTimeout(shareTimerRef.current);
      }
      shareTimerRef.current = setTimeout(() => {
        setShareCopied(false);
        shareTimerRef.current = null;
      }, 2000);
    } catch (err) {
      setErrorMsg(errorMessage(err));
    }
  }, [client, sessionId, activeArtifact, platform]);

  const handleUnshare = useCallback(async () => {
    if (!activeArtifact || !activeShare) {
      return;
    }
    try {
      await client.revokeArtifactShare(sessionId, activeShare.id);
      setSharesByName((prev) => {
        const next = { ...prev };
        delete next[activeArtifact.name];
        return next;
      });
      setShareCopied(false);
    } catch (err) {
      setErrorMsg(errorMessage(err));
    }
  }, [client, sessionId, activeArtifact, activeShare]);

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
        {activeArtifact && (
          <div className="review-toolbar-actions">
            {activeShare ? (
              <>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={shareCopied ? "Copied share link" : "Copy share link"}
                  title={shareCopied ? "Copied share link" : "Copy share link"}
                  onClick={() => void handleShareOrCopy()}
                >
                  {shareCopied ? (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path
                        d="M3.5 8.5L6.5 11.5L12.5 4.5"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ) : (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <rect
                        x="5"
                        y="2.5"
                        width="8"
                        height="10"
                        rx="1.5"
                        stroke="currentColor"
                        strokeWidth="1.4"
                      />
                      <path
                        d="M3.5 5.5H3A1.5 1.5 0 0 0 1.5 7v5.5A1.5 1.5 0 0 0 3 14h6.5A1.5 1.5 0 0 0 11 12.5V12"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                      />
                    </svg>
                  )}
                </button>
                <button
                  type="button"
                  className="secondary-btn"
                  title="Revoke share link"
                  onClick={() => void handleUnshare()}
                >
                  Unshare
                </button>
              </>
            ) : (
              <button
                type="button"
                className="secondary-btn"
                title="Create and copy read-only share link"
                onClick={() => void handleShareOrCopy()}
              >
                Share
              </button>
            )}
            {platform.openInEditor && (
              <button
                type="button"
                className="secondary-btn"
                onClick={() => void platform.openInEditor?.(activeArtifact.absPath)}
              >
                Open in Editor
              </button>
            )}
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
