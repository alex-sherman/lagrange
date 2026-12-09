import { createContext, useContext } from "react";

export interface DaemonConnection {
  /** Base HTTP(S) URL, e.g. "http://127.0.0.1:4555" or "http://192.168.1.42:4555" */
  baseUrl: string;
  token: string;
}

export interface WindowControls {
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  close: () => Promise<void>;
}

export interface PlatformAdapter {
  kind: "desktop" | "mobile";
  getConnection: () => Promise<DaemonConnection | null>;
  saveConnection?: (conn: DaemonConnection) => Promise<void>;
  clearConnection?: () => Promise<void>;
  pickWorkspaceFolder?: () => Promise<string | null>;
  openFolder?: (absPath: string) => Promise<boolean>;
  openInEditor?: (absPath: string, line?: number) => Promise<boolean>;
  openExternal?: (url: string) => Promise<boolean>;
  copyText: (text: string) => Promise<boolean>;
  scanPairingQr?: () => Promise<string | null>;
  windowControls?: WindowControls;
}

const PlatformContext = createContext<PlatformAdapter | null>(null);

export const PlatformProvider = PlatformContext.Provider;

export function usePlatform(): PlatformAdapter {
  const ctx = useContext(PlatformContext);
  if (!ctx) {
    throw new Error("usePlatform must be used inside a PlatformProvider");
  }
  return ctx;
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) {
    return "";
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `http://${trimmed}`;
}

export function daemonInfoToConnection(info: { host: string; port: number; token: string }): DaemonConnection {
  const host = info.host === "0.0.0.0" || info.host === "::" ? "127.0.0.1" : info.host;
  return {
    baseUrl: `http://${host}:${info.port}`,
    token: info.token,
  };
}

export function encodePairingPayload(conn: DaemonConnection): string {
  const baseUrl = normalizeBaseUrl(conn.baseUrl);
  const token = conn.token.trim();
  const params = new URLSearchParams({ u: baseUrl, t: token });
  return `lagrange://pair?${params.toString()}`;
}

export function parsePairingPayload(raw: string): DaemonConnection | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  // 1. lagrange://pair?u=<baseUrl>&t=<token>
  if (/^lagrange:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const u = parsed.searchParams.get("u") ?? parsed.searchParams.get("url") ?? "";
      const t = parsed.searchParams.get("t") ?? parsed.searchParams.get("token") ?? "";
      const baseUrl = normalizeBaseUrl(u);
      const token = t.trim();
      if (baseUrl && token) {
        return { baseUrl, token };
      }
    } catch {
      return null;
    }
  }

  // 2. JSON payload { baseUrl/url, token }
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as { baseUrl?: string; url?: string; token?: string };
      const baseUrl = normalizeBaseUrl(obj.baseUrl ?? obj.url ?? "");
      const token = (obj.token ?? "").trim();
      if (baseUrl && token) {
        return { baseUrl, token };
      }
    } catch {
      return null;
    }
  }

  // 3. Direct http(s)://host:port?token=...
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const token = (parsed.searchParams.get("token") ?? parsed.searchParams.get("t") ?? "").trim();
      if (token) {
        return { baseUrl: `${parsed.protocol}//${parsed.host}`, token };
      }
    } catch {
      return null;
    }
  }

  return null;
}
