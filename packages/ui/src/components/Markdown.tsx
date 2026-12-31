import React, { useMemo, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { usePlatform } from "../platform";
import { HtmlPreviewBlock } from "./HtmlPreviewBlock";
import { MermaidBlock } from "./MermaidBlock";
import { StlViewer } from "./StlViewer";

const REMARK_PLUGINS = [remarkGfm];

function allowSafeUrl(url: string, key?: string): string {
  const trimmed = url.trim();
  if (/^(https?:|mailto:|file:|vscode:|obsidian:|flint:)/i.test(trimmed)) {
    return trimmed;
  }
  if (key === "src" && trimmed && !/^javascript:/i.test(trimmed)) {
    return trimmed;
  }
  return "";
}

function extractArtifactNameFromPath(filePath: string): string | null {
  const match =
    /[\\/]\.gemini[\\/][^\\/]+[\\/]brain[\\/][^\\/]+[\\/]([^\\/]+\.(?:md|html?))$/i.exec(
      filePath,
    );
  return match?.[1] ?? null;
}

interface MarkdownProps {
  text: string;
  onOpenArtifact?: (artifactName: string) => void;
  resolveImageSrc?: (src: string) => string;
  resolveLinkHref?: (href: string) => string | null;
}

function MarkdownCarousel({
  slides,
  onOpenArtifact,
  resolveImageSrc,
  resolveLinkHref,
}: {
  slides: string[];
  onOpenArtifact?: (artifactName: string) => void;
  resolveImageSrc?: (src: string) => string;
  resolveLinkHref?: (href: string) => string | null;
}) {
  const [idx, setIdx] = useState(0);
  const safeIdx = Math.min(idx, Math.max(0, slides.length - 1));
  const current = slides[safeIdx] ?? "";
  const imgCaptionMatch = /^!\[([^\]]+)\]\([^)]+\)$/.exec(current.trim());

  return (
    <div className="md-carousel">
      <div className="md-carousel-stage">
        <Markdown
          text={current}
          onOpenArtifact={onOpenArtifact}
          resolveImageSrc={resolveImageSrc}
          resolveLinkHref={resolveLinkHref}
        />
        {imgCaptionMatch?.[1] && (
          <div className="md-carousel-caption">{imgCaptionMatch[1]}</div>
        )}
      </div>
      {slides.length > 1 && (
        <div className="md-carousel-bar">
          <button
            type="button"
            className="icon-btn md-carousel-nav"
            disabled={safeIdx <= 0}
            aria-label="Previous slide"
            title="Previous slide"
            onClick={() => setIdx((i) => Math.max(0, i - 1))}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M10 3.5L5.5 8L10 12.5"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <div className="md-carousel-dots">
            {slides.map((_, sIdx) => (
              <button
                key={sIdx}
                type="button"
                className={`md-carousel-dot${sIdx === safeIdx ? " active" : ""}`}
                aria-label={`Slide ${sIdx + 1}`}
                onClick={() => setIdx(sIdx)}
              />
            ))}
          </div>
          <span className="md-carousel-count">
            {safeIdx + 1} / {slides.length}
          </span>
          <button
            type="button"
            className="icon-btn md-carousel-nav"
            disabled={safeIdx >= slides.length - 1}
            aria-label="Next slide"
            title="Next slide"
            onClick={() => setIdx((i) => Math.min(slides.length - 1, i + 1))}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M6 3.5L10.5 8L6 12.5"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
}

export const Markdown = React.memo(function Markdown({
  text,
  onOpenArtifact,
  resolveImageSrc,
  resolveLinkHref,
}: MarkdownProps) {
  const platform = usePlatform();
  const onOpenArtifactRef = useRef(onOpenArtifact);
  onOpenArtifactRef.current = onOpenArtifact;
  const resolveImageSrcRef = useRef(resolveImageSrc);
  resolveImageSrcRef.current = resolveImageSrc;
  const resolveLinkHrefRef = useRef(resolveLinkHref);
  resolveLinkHrefRef.current = resolveLinkHref;

  const components = useMemo<Components>(
    () => ({
      a({ href, children }) {
        if (href && /^file:\/\//i.test(href)) {
          const decoded = decodeURIComponent(href.replace(/^file:\/\//i, ""));
          const [withoutHash, hash] = decoded.split("#");
          let filePath = (withoutHash ?? "").replace(/^\/+([A-Za-z]:\/)/, "$1");
          const resolvedHref = resolveLinkHrefRef.current
            ? resolveLinkHrefRef.current(href)
            : null;
          if (resolvedHref) {
            const fileName = filePath.split(/[\\/]/).pop();
            const isDownload = /\.(?:stl|3mf)$/i.test(filePath);
            return (
              <a
                href={resolvedHref}
                className="md-link"
                target="_blank"
                rel="noreferrer"
                download={isDownload && fileName ? fileName : undefined}
              >
                {children}
              </a>
            );
          }
          let lineNum: number | undefined;
          if (hash) {
            const hashMatch = /^L?(\d+)/i.exec(hash);
            if (hashMatch) {
              lineNum = Number(hashMatch[1]);
            }
          }
          if (!lineNum) {
            const colonMatch = /:(\d+)(?::\d+)?$/.exec(filePath);
            if (colonMatch) {
              lineNum = Number(colonMatch[1]);
              filePath = filePath.slice(0, colonMatch.index);
            }
          }
          return (
            <a
              href={href}
              className="md-link"
              onClick={(e) => {
                e.preventDefault();
                const artifactName = filePath ? extractArtifactNameFromPath(filePath) : null;
                if (artifactName && onOpenArtifactRef.current) {
                  onOpenArtifactRef.current(artifactName);
                } else if (filePath && platform.openInEditor) {
                  void platform.openInEditor(filePath, lineNum);
                } else if (filePath) {
                  void platform.copyText(filePath);
                }
              }}
            >
              {children}
            </a>
          );
        }
        return (
          <a
            href={href || undefined}
            className="md-link"
            target="_blank"
            rel="noreferrer"
            onClick={(e) => {
              if (!href) {
                e.preventDefault();
                return;
              }
              if (platform.openExternal) {
                e.preventDefault();
                void platform.openExternal(href);
              }
            }}
          >
            {children}
          </a>
        );
      },
      pre({ children }) {
        const child = React.isValidElement<{ className?: string; children?: React.ReactNode }>(
          children,
        )
          ? children
          : null;
        const className = child?.props?.className ?? "";
        const lang = /language-([\w-]+)/.exec(className)?.[1] ?? "text";
        const code = String(child?.props?.children ?? "").replace(/\n$/, "");
        if (lang.toLowerCase() === "mermaid") {
          return <MermaidBlock code={code} />;
        }
        if (lang.toLowerCase() === "html-preview") {
          return <HtmlPreviewBlock html={code} />;
        }
        if (lang.toLowerCase() === "stl" || lang.toLowerCase() === "3mf") {
          const lines = code
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          const rawPath = lines[0] ?? "";
          const caption = lines[1];
          if (rawPath) {
            const resolvedSrc = resolveImageSrcRef.current
              ? resolveImageSrcRef.current(rawPath)
              : rawPath;
            return <StlViewer src={resolvedSrc} label={caption || rawPath} />;
          }
        }
        if (lang.toLowerCase() === "carousel") {
          const slides = code
            .split(/<!--\s*slide\s*-->/i)
            .map((s) => s.trim())
            .filter(Boolean);
          if (slides.length > 0) {
            return (
              <MarkdownCarousel
                slides={slides}
                onOpenArtifact={(name) => onOpenArtifactRef.current?.(name)}
                resolveImageSrc={(src) =>
                  resolveImageSrcRef.current ? resolveImageSrcRef.current(src) : src
                }
                resolveLinkHref={(href) =>
                  resolveLinkHrefRef.current ? resolveLinkHrefRef.current(href) : null
                }
              />
            );
          }
        }
        const hasBoxDrawing = /[\u2500-\u257F]/.test(code);
        return (
          <div className="md-code-block">
            <div className="md-code-head">
              <span>{lang}</span>
              <button
                type="button"
                className="icon-btn"
                onClick={() => void platform.copyText(code)}
              >
                Copy
              </button>
            </div>
            <pre className={hasBoxDrawing ? "box-drawing" : undefined}>
              <code>{code}</code>
            </pre>
          </div>
        );
      },
      img({ src, alt }) {
        const resolvedSrc =
          src && resolveImageSrcRef.current ? resolveImageSrcRef.current(src) : src;
        if (!resolvedSrc) {
          return null;
        }
        if (src && /\.(?:stl|3mf)(?:[?#].*)?$/i.test(src.trim())) {
          return <StlViewer src={resolvedSrc} label={alt || src} />;
        }
        return <img src={resolvedSrc} alt={alt ?? ""} className="md-image" />;
      },
      code({ className, children }) {
        // Fenced code blocks are rendered by the custom `pre` wrapper above.
        if (className) {
          return <code className={className}>{children}</code>;
        }
        return <code className="md-inline-code">{children}</code>;
      },
    }),
    [platform],
  );

  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        urlTransform={allowSafeUrl}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
