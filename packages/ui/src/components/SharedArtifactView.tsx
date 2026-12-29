import { useCallback, useEffect, useState } from "react";
import { errorMessage } from "@lagrange/shared";
import { PlatformProvider, type PlatformAdapter } from "../platform";
import { applyTheme } from "../theme";
import { resolveSessionAssetSrc } from "../utils";
import { HtmlPreviewBlock } from "./HtmlPreviewBlock";
import { Markdown } from "./Markdown";

const SHAREABLE_ASSET_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|stl|3mf)$/i;

interface SharedArtifactData {
  name: string;
  title: string;
  content: string;
  updatedAt: number;
}

function SharedArtifactInner({ shareId }: { shareId: string }) {
  useEffect(() => {
    const syncSystemTheme = (prefersLight: boolean) => {
      if (prefersLight) {
        document.documentElement.dataset.font = "literata";
        applyTheme("minimal-warm");
      } else {
        delete document.documentElement.dataset.font;
        applyTheme("default");
      }
    };
    if (typeof window.matchMedia !== "function") {
      syncSystemTheme(false);
      return;
    }
    const mql = window.matchMedia("(prefers-color-scheme: light)");
    syncSystemTheme(mql.matches);
    const onChange = (e: MediaQueryListEvent) => syncSystemTheme(e.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  const [data, setData] = useState<SharedArtifactData | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setErrorMsg(null);
    fetch(`/s/${encodeURIComponent(shareId)}/data`, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(res.status === 404 ? "Shared artifact not found." : `HTTP ${res.status}`);
        }
        return (await res.json()) as SharedArtifactData;
      })
      .then((payload) => {
        if (!cancelled) {
          setData(payload);
          document.title = payload.title;
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMsg(errorMessage(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [shareId]);

  const buildAssetUrl = useCallback(
    (name: string): string =>
      `/s/${encodeURIComponent(shareId)}/asset?name=${encodeURIComponent(name)}${
        data?.updatedAt ? `&v=${data.updatedAt}` : ""
      }`,
    [shareId, data?.updatedAt],
  );

  const resolveImageSrc = useCallback(
    (src: string): string =>
      resolveSessionAssetSrc((_sid, name) => buildAssetUrl(name), shareId, src),
    [buildAssetUrl, shareId],
  );

  const resolveLinkHref = useCallback(
    (href: string): string | null => {
      const normalized = href
        .trim()
        .replace(/^file:\/\//i, "")
        .replace(/\\/g, "/")
        .replace(/^\/+([A-Za-z]:\/)/, "$1");
      const brainMatch = /\/brain\/[^/]+\/([^?#]+)/i.exec(normalized);
      if (!brainMatch) {
        return null;
      }
      let rel = brainMatch[1]!;
      try {
        rel = decodeURIComponent(rel);
      } catch {
        // Keep raw path when not percent-encoded
      }
      return SHAREABLE_ASSET_EXT_RE.test(rel) ? buildAssetUrl(rel) : null;
    },
    [buildAssetUrl],
  );

  if (errorMsg) {
    return (
      <div className="empty-state" style={{ minHeight: "100vh" }}>
        <div>{errorMsg}</div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="empty-state" style={{ minHeight: "100vh" }}>
        <div>Loading...</div>
      </div>
    );
  }

  if (/\.html?$/i.test(data.name)) {
    return <HtmlPreviewBlock html={data.content} label={data.name} fullHeight />;
  }

  return (
    <div
      style={{
        height: "100vh",
        overflowY: "auto",
        background: "var(--bg-main)",
        padding: "36px 24px 72px",
      }}
    >
      <article className="artifact-article" style={{ maxWidth: 860, margin: "0 auto" }}>
        <Markdown
          text={data.content}
          resolveImageSrc={resolveImageSrc}
          resolveLinkHref={resolveLinkHref}
        />
      </article>
    </div>
  );
}

export function SharedArtifactView({
  shareId,
  platform,
}: {
  shareId: string;
  platform: PlatformAdapter;
}) {
  return (
    <PlatformProvider value={platform}>
      <SharedArtifactInner shareId={shareId} />
    </PlatformProvider>
  );
}
