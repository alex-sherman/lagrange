import { createRoot } from "react-dom/client";
import { App, daemonInfoToConnection, type PlatformAdapter } from "@lagrange/ui";

const desktopPlatform: PlatformAdapter = {
  kind: "desktop",
  async getConnection() {
    const info = await window.lagrange.getDaemonInfo();
    return daemonInfoToConnection(info);
  },
  restartDaemon: () => window.lagrange.restartDaemon(),
  pickWorkspaceFolder: () => window.lagrange.pickWorkspaceFolder(),
  openFolder: (absPath) => window.lagrange.openFolder(absPath),
  openInEditor: (absPath, line) => window.lagrange.openInEditor(absPath, line),
  openExternal: (url) => window.lagrange.openExternal(url),
  copyText: (text) => window.lagrange.copyText(text),
  consumePendingOpenUrl: () => window.lagrange.consumePendingOpenUrl(),
  onOpenUrl: (listener) => window.lagrange.onOpenUrl(listener),
  windowControls: {
    minimize: () => window.lagrange.windowMinimize(),
    toggleMaximize: () => window.lagrange.windowToggleMaximize(),
    close: () => window.lagrange.windowClose(),
  },
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<App platform={desktopPlatform} />);
}
