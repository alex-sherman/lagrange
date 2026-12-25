import {
  CapacitorBarcodeScanner,
  CapacitorBarcodeScannerTypeHint,
} from "@capacitor/barcode-scanner";
import { Capacitor } from "@capacitor/core";
import { createRoot } from "react-dom/client";
import { App, loadStoredConnection, type PlatformAdapter } from "@lagrange/ui";

const STORAGE_KEY = "lagrange.mobile.connection.v1";
const isNative = Capacitor.isNativePlatform();

// Keep ?t=<token> in Safari's address bar so "Add to Home Screen" preserves auto-login,
// but clean it up once launched as a standalone Home Screen web app.
const isStandalonePwa = () =>
  window.matchMedia?.("(display-mode: standalone)").matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;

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
    return loadStoredConnection(STORAGE_KEY, {
      allowUrl: !isNative,
      stripUrlParam: isStandalonePwa(),
    });
  },
  async saveConnection(conn) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(conn));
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
