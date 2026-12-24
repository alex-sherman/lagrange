import { memo, useEffect, useId, useMemo, useRef, useState } from "react";

const HEIGHT_MSG_TYPE = "lagrange-html-preview-height";
const MIN_INLINE_HEIGHT = 40;
const MAX_INLINE_HEIGHT = 720;
const DEFAULT_INLINE_HEIGHT = 220;

export function buildHtmlPreviewSrcDoc(html: string, instanceId?: string): string {
  const resizeScript = instanceId
    ? `<script>(function(){var id=${JSON.stringify(instanceId)};var last=0;function send(){try{var b=document.body,d=document.documentElement;var h=0;if(b){var r=b.getBoundingClientRect();var cs=getComputedStyle(b);var mt=parseFloat(cs.marginTop)||0;var mb=parseFloat(cs.marginBottom)||0;var top=Math.max(0,r.top-mt);h=Math.max(Math.ceil(r.bottom+mb),Math.ceil(top+b.scrollHeight+mb));}if(!(h>0)&&d){h=d.scrollHeight;}if(h>0&&h!==last){last=h;window.parent.postMessage({type:${JSON.stringify(HEIGHT_MSG_TYPE)},id:id,height:h},"*");}}catch(e){}}window.addEventListener("load",send);if(document.fonts&&document.fonts.ready){document.fonts.ready.then(send);}if(typeof ResizeObserver!=="undefined"){var ro=new ResizeObserver(send);if(document.body){ro.observe(document.body);}}setTimeout(send,0);setTimeout(send,120);})();</script>`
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
    "<style>html,body{margin:0;padding:0;box-sizing:border-box;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color-scheme:light dark;}body{display:flow-root;}*,*::before,*::after{box-sizing:inherit;}</style>",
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
  const instanceId = useId();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState(DEFAULT_INLINE_HEIGHT);

  const srcDoc = useMemo(
    () => buildHtmlPreviewSrcDoc(html, fullHeight ? undefined : instanceId),
    [html, fullHeight, instanceId],
  );

  useEffect(() => {
    if (fullHeight) {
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
  }, [fullHeight, instanceId]);

  return (
    <div className={`md-code-block html-preview-block${fullHeight ? " full-height" : ""}`}>
      <iframe
        ref={iframeRef}
        className="html-preview-frame"
        title={label}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        style={fullHeight ? undefined : { height }}
      />
    </div>
  );
});
