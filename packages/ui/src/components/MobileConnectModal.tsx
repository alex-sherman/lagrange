import { useEffect, useState } from "react";
import type { LanInfo } from "@lagrange/shared";
import type { LagrangeClient } from "../api";
import { usePlatform } from "../platform";

interface MobileConnectModalProps {
  client: LagrangeClient;
  onClose: () => void;
}

export function MobileConnectModal({ client, onClose }: MobileConnectModalProps) {
  const platform = usePlatform();
  const [info, setInfo] = useState<LanInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await client.getLanInfo();
        if (!cancelled) {
          setInfo(res);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  const copy = async (key: string, value: string) => {
    await platform.copyText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-panel mobile-info-modal" onClick={(e) => e.stopPropagation()}>
        <div className="mobile-info-head">
          <div className="mobile-info-title">Mobile LAN Connection Info</div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div className="mobile-info-body">
          {error && <div className="connect-error">{error}</div>}
          {!info && !error && <div style={{ color: "var(--text-muted)" }}>Loading daemon network info...</div>}

          {info && (
            <>
              {!info.lanEnabled && (
                <div className="connect-warn">
                  Daemon is currently bound to <code>{info.bindHost}</code> (local only). To connect
                  from your phone over Wi-Fi, restart the daemon with{" "}
                  <code>bun run daemon:lan</code> or set <code>&quot;host&quot;: &quot;0.0.0.0&quot;</code>{" "}
                  in <code>~/.lagrange/config.json</code>.
                </div>
              )}

              <div className="mobile-info-section">
                <div className="mobile-info-label">
                  {info.lanEnabled ? "LAN URLs" : "Current Bind URL"}
                </div>
                {info.urls.map((url) => (
                  <div key={url} className="mobile-info-row">
                    <code>{url}</code>
                    <button
                      type="button"
                      className="secondary-btn"
                      onClick={() => void copy(url, url)}
                    >
                      {copiedKey === url ? "Copied" : "Copy"}
                    </button>
                  </div>
                ))}
              </div>

              <div className="mobile-info-section">
                <div className="mobile-info-label">Bearer Token</div>
                <div className="mobile-info-row">
                  <code className="mobile-info-token">{info.token}</code>
                  <button
                    type="button"
                    className="secondary-btn"
                    onClick={() => void copy("token", info.token)}
                  >
                    {copiedKey === "token" ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
