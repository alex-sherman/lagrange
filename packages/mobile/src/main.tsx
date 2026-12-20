import {
  CapacitorBarcodeScanner,
  CapacitorBarcodeScannerTypeHint,
} from "@capacitor/barcode-scanner";
import { Capacitor } from "@capacitor/core";
import { createRoot } from "react-dom/client";
import { App, type DaemonConnection, type PlatformAdapter } from "@lagrange/ui";

const STORAGE_KEY = "lagrange.mobile.connection.v1";
const isNative = Capacitor.isNativePlatform();

function loadConnectionFromUrl(): DaemonConnection | null {
  if (isNative || !/^https?:$/i.test(window.location.protocol)) {
    return null;
  }
  const params = new URLSearchParams(window.location.search);
  const token = (params.get("t") ?? params.get("token") ?? "").trim();
  if (!token) {
    return null;
  }
  const fallbackParam = (params.get("f") ?? params.get("fallback") ?? "").trim();
  const conn: DaemonConnection = {
    baseUrl: window.location.origin,
    ...(fallbackParam && fallbackParam !== window.location.origin
      ? { fallbackUrl: fallbackParam }
      : {}),
    token,
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(conn));
  } catch {
    // Ignore storage quota / private mode failures.
  }
  // Keep ?t=<token> in Safari's address bar so "Add to Home Screen" preserves auto-login,
  // but clean it up once launched as a standalone Home Screen web app.
  const isStandalone =
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  if (isStandalone) {
    window.history.replaceState(null, "", window.location.pathname);
  }
  return conn;
}

function loadSavedConnection(): DaemonConnection | null {
  const fromUrl = loadConnectionFromUrl();
  if (fromUrl) {
    return fromUrl;
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DaemonConnection>;
    if (typeof parsed.baseUrl === "string" && typeof parsed.token === "string") {
      return {
        baseUrl: parsed.baseUrl,
        ...(typeof parsed.fallbackUrl === "string" && parsed.fallbackUrl.trim()
          ? { fallbackUrl: parsed.fallbackUrl.trim() }
          : {}),
        token: parsed.token,
      };
    }
  } catch {
    // Ignore malformed storage entries.
  }
  return null;
}

// On iOS (both Safari/PWA and native Capacitor WKWebView) and mobile browsers, the virtual
// keyboard shrinks visualViewport without resizing 100%/100dvh, so mirror visualViewport.height
// into --app-height. (Android native handles IME resizing via MainActivity window insets.)
if (Capacitor.getPlatform() !== "android" && window.visualViewport) {
  const vv = window.visualViewport;
  const syncViewportHeight = () => {
    document.documentElement.style.setProperty("--app-height", `${Math.round(vv.height)}px`);
    if (window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
  };
  syncViewportHeight();
  vv.addEventListener("resize", syncViewportHeight);
  vv.addEventListener("scroll", syncViewportHeight);
}

const mobilePlatform: PlatformAdapter = {
  kind: "mobile",
  async getConnection() {
    return loadSavedConnection();
  },
  async saveConnection(conn) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(conn));
  },
  async clearConnection() {
    localStorage.removeItem(STORAGE_KEY);
  },
  async copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  },
  ...(isNative
    ? {
        async scanPairingQr() {
          try {
            const result = await CapacitorBarcodeScanner.scanBarcode({
              hint: CapacitorBarcodeScannerTypeHint.QR_CODE,
              scanInstructions: "Point camera at the Lagrange desktop QR code",
            });
            return result.ScanResult || null;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            // Treat user cancellation as a normal no-op.
            if (/cancel/i.test(msg)) {
              return null;
            }
            throw err;
          }
        },
      }
    : {}),
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<App platform={mobilePlatform} />);
}
