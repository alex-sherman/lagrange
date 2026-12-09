import React, { useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { usePlatform } from "../platform";

const REMARK_PLUGINS = [remarkGfm];

function allowSafeUrl(url: string): string {
  const trimmed = url.trim();
  if (/^(https?:|mailto:|file:|vscode:|obsidian:)/i.test(trimmed)) {
    return trimmed;
  }
  return "";
}

interface MarkdownProps {
  text: string;
}

export const Markdown = React.memo(function Markdown({ text }: MarkdownProps) {
  const platform = usePlatform();

  const components = useMemo<Components>(
    () => ({
      a({ href, children }) {
        if (href && /^file:\/\//i.test(href)) {
          const decoded = decodeURIComponent(href.replace(/^file:\/\//i, ""));
          const [withoutHash, hash] = decoded.split("#");
          let filePath = (withoutHash ?? "").replace(/^\/+([A-Za-z]:\/)/, "$1");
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
                if (filePath && platform.openInEditor) {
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
            <pre>
              <code>{code}</code>
            </pre>
          </div>
        );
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
