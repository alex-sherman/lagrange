import { useState } from "react";
import { normalizeBaseUrl, type DaemonConnection } from "../platform";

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
  const [urlInput, setUrlInput] = useState(
    initialConnection?.baseUrl.replace(/^http:\/\//i, "") ?? "",
  );
  const [tokenInput, setTokenInput] = useState(initialConnection?.token ?? "");
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const baseUrl = normalizeBaseUrl(urlInput);
    const token = tokenInput.trim();
    if (!baseUrl) {
      setError("Enter your desktop's LAN IP and port (e.g. 192.168.1.42:4555).");
      return;
    }
    if (!token) {
      setError("Enter the daemon bearer token.");
      return;
    }

    setTesting(true);
    setError(null);
    try {
      const res = await fetch(`${baseUrl}/workspaces`, {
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
      onConnected({ baseUrl, token });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      setError(
        `Could not reach ${baseUrl}. Make sure the daemon is running with LAN enabled (bun run daemon:lan) and your phone is on the same Wi-Fi. (${detail})`,
      );
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="connect-screen">
      <div className="connect-card">
        <div className="connect-header">
          <span className="brand-badge">Lagrange</span>
          <span className="connect-subtitle">Connect to Desktop Daemon (LAN)</span>
        </div>

        <form className="connect-form" onSubmit={(e) => void handleSubmit(e)}>
          <label className="connect-field">
            <span>Host &amp; Port</span>
            <input
              type="text"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder="192.168.1.42:4555"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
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
              <button type="button" className="secondary-btn" onClick={onCancel} disabled={testing}>
                Cancel
              </button>
            )}
            <button type="submit" className="primary-btn" disabled={testing}>
              {testing ? "Connecting..." : "Connect"}
            </button>
          </div>
        </form>

        <div className="connect-hint">
          On your desktop, run <code>bun run daemon:lan</code> and open{" "}
          <strong>Mobile LAN Connection Info</strong> from the command palette (
          <span className="kbd">Ctrl+Shift+P</span>) to view your IP and token.
        </div>
      </div>
    </div>
  );
}
