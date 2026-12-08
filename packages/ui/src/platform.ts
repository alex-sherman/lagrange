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
  copyText: (text: string) => Promise<boolean>;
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
