import { useCallback, useState } from "react";
import { errorMessage } from "@lagrange/shared";
import {
  normalizeBaseUrl,
  parsePairingPayload,
  resolveReachableBaseUrl,
  usePlatform,
  type DaemonConnection,
} from "../platform";

interface ConnectionScreenProps {
  initialConnection?: DaemonConnection | null;
  initialError?: string | null;
  canCancel?: boolean;
  onConnected: (conn: DaemonConnection) => void;
  onCancel?: () => void;
}

export function ConnectionScreen({
  initialConnection,
  initialError,
  canCancel,
  onConnected,
  onCancel,
}: ConnectionScreenProps) {
  const platform = usePlatform();
  const [urlInput, setUrlInput] = useState(
    initialConnection?.baseUrl.replace(/^http:\/\//i, "") ?? "",
  );
  const [fallbackUrlInput, setFallbackUrlInput] = useState(
    initialConnection?.fallbackUrl?.replace(/^http:\/\//i, "") ?? "",
  );
  const [tokenInput, setTokenInput] = useState(initialConnection?.token ?? "");
  const [testing, setTesting] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);

  const testAndConnect = useCallback(
    async (rawUrl: string, rawToken: string, rawFallbackUrl = "") => {
      const baseUrl = normalizeBaseUrl(rawUrl);
      const normalizedFallback = normalizeBaseUrl(rawFallbackUrl);
      const fallbackUrl =
        normalizedFallback && normalizedFallback !== baseUrl ? normalizedFallback : undefined;
      const token = rawToken.trim();
      if (!baseUrl) {
        setError("Enter your desktop's URL or LAN IP and port (e.g. 192.168.1.42:4555).");
        return;
      }
      if (!token) {
        setError("Enter the daemon bearer token.");
        return;
      }

      setTesting(true);
      setError(null);
      let activeUrl = baseUrl;
      try {
        if (fallbackUrl) {
          activeUrl = await resolveReachableBaseUrl([baseUrl, fallbackUrl]);
        }
        const res = await fetch(`${activeUrl}/workspaces`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(6000),
        });
        if (res.status === 401) {
          setError("Unauthorized — double-check the bearer token.");
          return;
        }
        if (!res.ok) {
          setError(`Daemon responded with HTTP ${res.status}.`);
          return;
        }
        onConnected(fallbackUrl ? { baseUrl, fallbackUrl, token } : { baseUrl, token });
      } catch (err) {
        const detail = errorMessage(err);
        setError(
          `Could not reach ${activeUrl}. Make sure the daemon is running with LAN enabled (bun run daemon:lan) and your phone is on the same Wi-Fi. (${detail})`,
        );
      } finally {
        setTesting(false);
      }
    },
    [onConnected],
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await testAndConnect(urlInput, tokenInput, fallbackUrlInput);
  };

  const handleScanQr = async () => {
    if (!platform.scanPairingQr || scanning || testing) {
      return;
    }
    setScanning(true);
    setError(null);
    try {
      const raw = await platform.scanPairingQr();
      if (!raw) {
        return;
      }
      const parsed = parsePairingPayload(raw);
      if (!parsed) {
        setError("Scanned QR code is not a valid Lagrange pairing code.");
        return;
      }
      setUrlInput(parsed.baseUrl.replace(/^http:\/\//i, ""));
      setFallbackUrlInput(parsed.fallbackUrl?.replace(/^http:\/\//i, "") ?? "");
      setTokenInput(parsed.token);
      await testAndConnect(parsed.baseUrl, parsed.token, parsed.fallbackUrl ?? "");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      setError(`QR scan failed: ${detail}`);
    } finally {
      setScanning(false);
    }
  };

  return (
    <div className="connect-screen">
      <div className="connect-card">
        <div className="connect-header">
          <span className="brand-badge">Lagrange</span>
          <span className="connect-subtitle">Connect to Desktop Daemon (LAN)</span>
        </div>

        {platform.scanPairingQr && (
          <>
            <button
              type="button"
              className="primary-btn scan-qr-btn"
              onClick={() => void handleScanQr()}
              disabled={testing || scanning}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M2 5.5V3a1 1 0 0 1 1-1h2.5M10.5 2H13a1 1 0 0 1 1 1v2.5M14 10.5V13a1 1 0 0 1-1 1h-2.5M5.5 14H3a1 1 0 0 1-1-1v-2.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
                <rect x="4.75" y="4.75" width="2.5" height="2.5" rx="0.4" fill="currentColor" />
                <rect x="8.75" y="4.75" width="2.5" height="2.5" rx="0.4" fill="currentColor" />
                <rect x="4.75" y="8.75" width="2.5" height="2.5" rx="0.4" fill="currentColor" />
                <rect x="9.5" y="9.5" width="1.75" height="1.75" rx="0.3" fill="currentColor" />
              </svg>
              <span>{scanning ? "Opening Camera..." : "Scan Desktop QR Code"}</span>
            </button>

            <div className="connect-divider">
              <span>or enter manually</span>
            </div>
          </>
        )}

        <form className="connect-form" onSubmit={(e) => void handleSubmit(e)}>
          <label className="connect-field">
            <span>Host &amp; Port</span>
            <input
              type="text"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="https://lagrange.example.com or 192.168.1.42:4555"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
            />
          </label>

          <label className="connect-field">
            <span>Local / Fallback URL (optional)</span>
            <input
              type="text"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="192.168.1.42:4555"
              value={fallbackUrlInput}
              onChange={(e) => setFallbackUrlInput(e.target.value)}
            />
          </label>

          <label className="connect-field">
            <span>Bearer Token</span>
            <input
              type="password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="Paste token from desktop"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
            />
          </label>

          {error && <div className="connect-error">{error}</div>}

          <div className="connect-actions">
            {canCancel && onCancel && (
              <button
                type="button"
                className="secondary-btn"
                onClick={onCancel}
                disabled={testing || scanning}
              >
                Cancel
              </button>
            )}
            <button type="submit" className="primary-btn" disabled={testing || scanning}>
              {testing ? "Connecting..." : "Connect"}
            </button>
          </div>
        </form>

        <div className="connect-hint">
          On your desktop, run <code>bun run daemon:lan</code> and open{" "}
          <strong>Pair Mobile App (LAN)</strong> from the top bar or command palette (
          <span className="kbd">Ctrl+Shift+P</span>).
        </div>
      </div>
    </div>
  );
}
