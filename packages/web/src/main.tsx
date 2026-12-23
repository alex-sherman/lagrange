import { createRoot } from "react-dom/client";
import {
  App,
  daemonInfoToConnection,
  type DaemonConnection,
  type PlatformAdapter,
} from "@lagrange/ui";

const STORAGE_KEY = "lagrange.web.connection.v1";

interface OptionalNativeBridge {
  getDaemonInfo?: () => Promise<{ host: string; port: number; token: string }>;
  restartDaemon?: () => Promise<boolean>;
  pickWorkspaceFolder?: () => Promise<string | null>;
  openFolder?: (absPath: string) => Promise<boolean>;
  openInEditor?: (absPath: string, line?: number) => Promise<boolean>;
  openExternal?: (url: string) => Promise<boolean>;
  copyText?: (text: string) => Promise<boolean>;
  windowMinimize?: () => Promise<void>;
  windowToggleMaximize?: () => Promise<void>;
  windowClose?: () => Promise<void>;
}

function getNativeBridge(): OptionalNativeBridge | undefined {
  return (window as Window & { lagrange?: OptionalNativeBridge }).lagrange;
}

function loadConnectionFromUrl(): DaemonConnection | null {
  if (!/^https?:$/i.test(window.location.protocol)) {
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
  window.history.replaceState(null, "", window.location.pathname);
  return conn;
}

function loadSavedConnection(): DaemonConnection | null {
  const fromUrl = loadConnectionFromUrl();
  if (fromUrl) {
    return fromUrl;
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return null;
    }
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

const native = getNativeBridge();

const webPlatform: PlatformAdapter = {
  kind: "desktop",
  async getConnection() {
    if (native?.getDaemonInfo) {
      const info = await native.getDaemonInfo();
      return daemonInfoToConnection(info);
    }
    return loadSavedConnection();
  },
  ...(!native?.getDaemonInfo
    ? {
        async saveConnection(conn: DaemonConnection) {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(conn));
        },
        async clearConnection() {
          localStorage.removeItem(STORAGE_KEY);
        },
      }
    : {}),
  ...(native?.restartDaemon ? { restartDaemon: () => native.restartDaemon!() } : {}),
  ...(native?.pickWorkspaceFolder
    ? { pickWorkspaceFolder: () => native.pickWorkspaceFolder!() }
    : {}),
  ...(native?.openFolder ? { openFolder: (absPath: string) => native.openFolder!(absPath) } : {}),
  ...(native?.openInEditor
    ? { openInEditor: (absPath: string, line?: number) => native.openInEditor!(absPath, line) }
    : {}),
  async openExternal(url: string) {
    if (native?.openExternal) {
      return native.openExternal(url);
    }
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  },
  async copyText(text: string) {
    if (native?.copyText) {
      return native.copyText(text);
    }
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  },
  ...(native?.windowMinimize && native?.windowToggleMaximize && native?.windowClose
    ? {
        windowControls: {
          minimize: () => native.windowMinimize!(),
          toggleMaximize: () => native.windowToggleMaximize!(),
          close: () => native.windowClose!(),
        },
      }
    : {}),
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<App platform={webPlatform} />);
}
