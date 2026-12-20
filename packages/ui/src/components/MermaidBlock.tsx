import { memo, useEffect, useRef, useState } from "react";
import type { Mounted } from "pele";
import { usePlatform } from "../platform";

type PeleModule = typeof import("pele");

let pelePromise: Promise<PeleModule> | null = null;

function loadPele(): Promise<PeleModule> {
  if (!pelePromise) {
    pelePromise = import("pele");
  }
  return pelePromise;
}

export const MermaidBlock = memo(function MermaidBlock({ code }: { code: string }) {
  const platform = usePlatform();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef<Mounted | null>(null);
  const [rendered, setRendered] = useState(false);
  const [showCode, setShowCode] = useState(false);

  useEffect(() => {
    const trimmed = code.trim();
    const el = stageRef.current;
    if (!trimmed || !el || showCode) {
      mountedRef.current?.destroy();
      mountedRef.current = null;
      if (!trimmed) {
        setRendered(false);
      }
      return;
    }

    let cancelled = false;
    void loadPele().then(({ mount }) => {
      if (cancelled || !stageRef.current) {
        return;
      }
      if (mountedRef.current) {
        mountedRef.current.update(trimmed, {
          onRender: () => {
            if (!cancelled) {
              setRendered(true);
            }
          },
          onError: () => {
            if (!cancelled) {
              setRendered(false);
            }
          },
        });
      } else {
        mountedRef.current = mount(stageRef.current, trimmed, {
          onRender: () => {
            if (!cancelled) {
              setRendered(true);
            }
          },
          onError: () => {
            if (!cancelled) {
              setRendered(false);
            }
          },
        });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [code, showCode]);

  useEffect(() => {
    return () => {
      mountedRef.current?.destroy();
      mountedRef.current = null;
    };
  }, []);

  const showRawFallback = showCode || !rendered;

  return (
    <div className="md-code-block mermaid-block">
      <div className="md-code-head">
        <span>mermaid</span>
        <div style={{ display: "flex", gap: 6 }}>
          {rendered && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setShowCode((v) => !v)}
            >
              {showCode ? "Diagram" : "Code"}
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            onClick={() => void platform.copyText(code)}
          >
            Copy
          </button>
        </div>
      </div>
      {!showCode && (
        <div
          ref={stageRef}
          className="mermaid-stage pele"
          style={rendered ? undefined : { height: 0, overflow: "hidden", padding: 0 }}
        />
      )}
      {showRawFallback && (
        <pre>
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
});
