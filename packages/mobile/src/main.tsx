import { createRoot } from "react-dom/client";
import { App, type DaemonConnection, type PlatformAdapter } from "@lagrange/ui";

const STORAGE_KEY = "lagrange.mobile.connection.v1";

function loadSavedConnection(): DaemonConnection | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DaemonConnection>;
    if (typeof parsed.baseUrl === "string" && typeof parsed.token === "string") {
      return { baseUrl: parsed.baseUrl, token: parsed.token };
    }
  } catch {
    // Ignore malformed storage entries.
  }
  return null;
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
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<App platform={mobilePlatform} />);
}
