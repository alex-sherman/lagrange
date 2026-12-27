import { createRoot } from "react-dom/client";
import {
  App,
  SharedArtifactView,
  daemonInfoToConnection,
  loadStoredConnection,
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

const native = getNativeBridge();

const webPlatform: PlatformAdapter = {
  kind: "desktop",
  async getConnection() {
    if (native?.getDaemonInfo) {
      const info = await native.getDaemonInfo();
      return daemonInfoToConnection(info);
    }
    return loadStoredConnection(STORAGE_KEY);
  },
  ...(!native?.getDaemonInfo
    ? {
        async saveConnection(conn: DaemonConnection) {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(conn));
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
  const shareMatch = /^\/s\/([^/]+)\/?$/.exec(window.location.pathname);
  if (shareMatch) {
    createRoot(rootEl).render(
      <SharedArtifactView shareId={decodeURIComponent(shareMatch[1]!)} platform={webPlatform} />,
    );
  } else {
    createRoot(rootEl).render(<App platform={webPlatform} />);
  }
}
