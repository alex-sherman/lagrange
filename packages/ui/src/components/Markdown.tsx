import React, { useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { usePlatform } from "../platform";

const REMARK_PLUGINS = [remarkGfm];

interface MarkdownProps {
  text: string;
}

export const Markdown = React.memo(function Markdown({ text }: MarkdownProps) {
  const platform = usePlatform();

  const components = useMemo<Components>(
    () => ({
      a({ href, children }) {
        if (href?.startsWith("file:///")) {
          const rawPath = decodeURIComponent(href.slice("file:///".length));
          const [filePath, hash] = rawPath.split("#");
          const lineNum = hash?.startsWith("L")
            ? Number(hash.slice(1).split("-")[0])
            : undefined;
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
          <a href={href} className="md-link" target="_blank" rel="noreferrer">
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
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
