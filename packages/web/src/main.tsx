import { createRoot } from "react-dom/client";
import {
  App,
  SharedArtifactView,
  loadStoredConnection,
  type DaemonConnection,
  type PlatformAdapter,
} from "@lagrange/ui";

const STORAGE_KEY = "lagrange.web.connection.v1";

const webPlatform: PlatformAdapter = {
  kind: "desktop",
  async getConnection() {
    return loadStoredConnection(STORAGE_KEY);
  },
  async saveConnection(conn: DaemonConnection) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(conn));
  },
  async openExternal(url: string) {
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  },
  async copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  },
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
