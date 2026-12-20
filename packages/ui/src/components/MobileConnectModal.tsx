import { useEffect, useState } from "react";
import { errorMessage, type LanInfo } from "@lagrange/shared";
import QRCode from "qrcode";
import type { LagrangeClient } from "../api";
import { encodePairingPayload, usePlatform } from "../platform";

interface MobileConnectModalProps {
  client: LagrangeClient;
  onClose: () => void;
}

export function MobileConnectModal({ client, onClose }: MobileConnectModalProps) {
  const platform = usePlatform();
  const [info, setInfo] = useState<LanInfo | null>(null);
  const [selectedUrl, setSelectedUrl] = useState<string>("");
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await client.getLanInfo();
        if (!cancelled) {
          setInfo(res);
          setSelectedUrl(res.urls[0] ?? "");
        }
      } catch (err) {
        if (!cancelled) {
          setError(errorMessage(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  const fallbackUrl = info?.urls.find((u) => u !== selectedUrl);

  useEffect(() => {
    if (!info || !selectedUrl) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    const payload = encodePairingPayload({
      baseUrl: selectedUrl,
      ...(fallbackUrl ? { fallbackUrl } : {}),
      token: info.token,
    });
    void QRCode.toDataURL(payload, {
      width: 220,
      margin: 2,
      errorCorrectionLevel: "M",
      color: {
        dark: "#161819",
        light: "#f1f3f5",
      },
    })
      .then((url) => {
        if (!cancelled) {
          setQrDataUrl(url);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setQrDataUrl(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [info, selectedUrl, fallbackUrl]);

  const copy = async (key: string, value: string) => {
    await platform.copyText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="mobile-info-modal" onClick={(e) => e.stopPropagation()}>
        <div className="mobile-info-head">
          <div className="mobile-info-title">Pair Mobile App (LAN)</div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div className="mobile-info-body">
          {error && <div className="connect-error">{error}</div>}
          {!info && !error && (
            <div style={{ color: "var(--text-muted)" }}>Loading daemon network info...</div>
          )}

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

              {qrDataUrl && (
                <div className="qr-box">
                  <img
                    src={qrDataUrl}
                    alt="Lagrange mobile pairing QR code"
                    className="qr-image"
                  />
                  <div className="qr-caption">
                    Scan with the Lagrange Android app or iPhone Camera (Safari → Add to Home Screen)
                    {fallbackUrl && (
                      <>
                        <br />
                        Auto-switches with fallback <code>{fallbackUrl}</code>
                      </>
                    )}
                  </div>
                </div>
              )}

              <div className="mobile-info-section">
                <div className="mobile-info-label">
                  {info.lanEnabled ? "LAN URLs (click to select for QR)" : "Current Bind URL"}
                </div>
                {info.urls.map((url) => {
                  const isSelected = url === selectedUrl;
                  return (
                    <div
                      key={url}
                      className={`mobile-info-row${isSelected ? " selected" : ""}`}
                      onClick={() => setSelectedUrl(url)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedUrl(url);
                        }
                      }}
                    >
                      <code>{url}</code>
                      <button
                        type="button"
                        className="secondary-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          void copy(url, url);
                        }}
                      >
                        {copiedKey === url ? "Copied" : "Copy"}
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="mobile-info-section">
                <div className="mobile-info-label">Bearer Token</div>
                <div className="mobile-info-row">
                  <code>{info.token}</code>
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
