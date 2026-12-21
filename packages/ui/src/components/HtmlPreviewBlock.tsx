import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { usePlatform } from "../platform";

const HEIGHT_MSG_TYPE = "lagrange-html-preview-height";
const MIN_INLINE_HEIGHT = 80;
const MAX_INLINE_HEIGHT = 720;
const DEFAULT_INLINE_HEIGHT = 220;

export function buildHtmlPreviewSrcDoc(html: string, instanceId?: string): string {
  const resizeScript = instanceId
    ? `<script>(function(){var id=${JSON.stringify(instanceId)};function send(){try{var b=document.body,d=document.documentElement;var h=Math.max(b?b.scrollHeight:0,d?d.scrollHeight:0,b?Math.ceil(b.getBoundingClientRect().height):0);if(h>0){window.parent.postMessage({type:${JSON.stringify(HEIGHT_MSG_TYPE)},id:id,height:h},"*");}}catch(e){}}window.addEventListener("load",send);if(typeof ResizeObserver!=="undefined"){var ro=new ResizeObserver(send);if(document.documentElement){ro.observe(document.documentElement);}if(document.body){ro.observe(document.body);}}setTimeout(send,0);setTimeout(send,120);})();</script>`
    : "";

  const isFullDocument = /<!doctype\s+html|<html[\s>]/i.test(html);
  if (isFullDocument) {
    if (!resizeScript) {
      return html;
    }
    if (/<\/body>/i.test(html)) {
      return html.replace(/<\/body>/i, `${resizeScript}</body>`);
    }
    if (/<\/html>/i.test(html)) {
      return html.replace(/<\/html>/i, `${resizeScript}</html>`);
    }
    return `${html}${resizeScript}`;
  }

  return [
    "<!DOCTYPE html>",
    "<html>",
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<style>html,body{margin:0;padding:0;box-sizing:border-box;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color-scheme:light dark;}*,*::before,*::after{box-sizing:inherit;}</style>",
    "</head>",
    "<body>",
    html,
    resizeScript,
    "</body>",
    "</html>",
  ].join("\n");
}

interface HtmlPreviewBlockProps {
  html: string;
  label?: string;
  fullHeight?: boolean;
}

export const HtmlPreviewBlock = memo(function HtmlPreviewBlock({
  html,
  label = "html-preview",
  fullHeight = false,
}: HtmlPreviewBlockProps) {
  const platform = usePlatform();
  const instanceId = useId();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [showCode, setShowCode] = useState(false);
  const [height, setHeight] = useState(DEFAULT_INLINE_HEIGHT);

  const srcDoc = useMemo(
    () => buildHtmlPreviewSrcDoc(html, fullHeight ? undefined : instanceId),
    [html, fullHeight, instanceId],
  );

  useEffect(() => {
    if (fullHeight || showCode) {
      return;
    }
    const onMessage = (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow) {
        return;
      }
      const data = e.data as { type?: string; id?: string; height?: number } | null;
      if (
        data &&
        data.type === HEIGHT_MSG_TYPE &&
        data.id === instanceId &&
        typeof data.height === "number" &&
        Number.isFinite(data.height)
      ) {
        const clamped = Math.max(
          MIN_INLINE_HEIGHT,
          Math.min(MAX_INLINE_HEIGHT, Math.ceil(data.height)),
        );
        setHeight(clamped);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [fullHeight, showCode, instanceId]);

  return (
    <div className={`md-code-block html-preview-block${fullHeight ? " full-height" : ""}`}>
      <div className="md-code-head">
        <span>{label}</span>
        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setShowCode((v) => !v)}
          >
            {showCode ? "Preview" : "Code"}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => void platform.copyText(html)}
          >
            Copy
          </button>
        </div>
      </div>
      {showCode ? (
        <pre>
          <code>{html}</code>
        </pre>
      ) : (
        <iframe
          ref={iframeRef}
          className="html-preview-frame"
          title={label}
          sandbox="allow-scripts"
          srcDoc={srcDoc}
          style={fullHeight ? undefined : { height }}
        />
      )}
    </div>
  );
});
