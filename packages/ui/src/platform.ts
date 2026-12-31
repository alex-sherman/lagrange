import { createContext, useContext } from "react";

export interface DaemonConnection {
  /** Primary HTTP(S) URL, e.g. "https://lagrange.asherman.io" or "http://192.168.1.42:4555" */
  baseUrl: string;
  /** Optional local/fallback HTTP(S) URL raced against baseUrl (e.g. LAN IP when router lacks NAT hairpinning) */
  fallbackUrl?: string;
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
  restartDaemon?: () => Promise<boolean>;
  pickWorkspaceFolder?: () => Promise<string | null>;
  openFolder?: (absPath: string) => Promise<boolean>;
  openInEditor?: (absPath: string, line?: number) => Promise<boolean>;
  openExternal?: (url: string) => Promise<boolean>;
  copyText: (text: string) => Promise<boolean>;
  consumePendingOpenUrl?: () => Promise<string | null>;
  onOpenUrl?: (listener: (url: string) => void) => () => void;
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

export function parseLagrangeConvUrl(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^lagrange:\/\/conv\/([^/?#\s]+)/i.exec(trimmed);
  if (!match?.[1]) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]).trim() || null;
  } catch {
    return match[1].trim() || null;
  }
}

export function encodePairingPayload(conn: DaemonConnection): string {
  const baseUrl = normalizeBaseUrl(conn.baseUrl);
  const fallbackUrl = conn.fallbackUrl ? normalizeBaseUrl(conn.fallbackUrl) : "";
  const token = conn.token.trim();
  const params = new URLSearchParams({ t: token });
  if (fallbackUrl && fallbackUrl !== baseUrl) {
    params.set("f", fallbackUrl);
  }
  return `${baseUrl}/app/?${params.toString()}`;
}

export function parsePairingPayload(raw: string): DaemonConnection | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  const cleanFallback = (baseUrl: string, rawFallback: string | null | undefined): string | undefined => {
    const normalized = rawFallback ? normalizeBaseUrl(rawFallback) : "";
    return normalized && normalized !== baseUrl ? normalized : undefined;
  };

  // 1. lagrange://pair?u=<baseUrl>&t=<token>[&f=<fallbackUrl>]
  if (/^lagrange:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const u = parsed.searchParams.get("u") ?? parsed.searchParams.get("url") ?? "";
      const t = parsed.searchParams.get("t") ?? parsed.searchParams.get("token") ?? "";
      const f = parsed.searchParams.get("f") ?? parsed.searchParams.get("fallback");
      const baseUrl = normalizeBaseUrl(u);
      const token = t.trim();
      if (baseUrl && token) {
        const fallbackUrl = cleanFallback(baseUrl, f);
        return fallbackUrl ? { baseUrl, fallbackUrl, token } : { baseUrl, token };
      }
    } catch {
      return null;
    }
  }

  // 2. JSON payload { baseUrl/url, fallbackUrl/localUrl, token }
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as {
        baseUrl?: string;
        url?: string;
        fallbackUrl?: string;
        localUrl?: string;
        token?: string;
      };
      const baseUrl = normalizeBaseUrl(obj.baseUrl ?? obj.url ?? "");
      const token = (obj.token ?? "").trim();
      if (baseUrl && token) {
        const fallbackUrl = cleanFallback(baseUrl, obj.fallbackUrl ?? obj.localUrl);
        return fallbackUrl ? { baseUrl, fallbackUrl, token } : { baseUrl, token };
      }
    } catch {
      return null;
    }
  }

  // 3. Direct http(s)://host:port?t=...[&f=...]
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const token = (parsed.searchParams.get("token") ?? parsed.searchParams.get("t") ?? "").trim();
      if (token) {
        const baseUrl = `${parsed.protocol}//${parsed.host}`;
        const fallbackUrl = cleanFallback(
          baseUrl,
          parsed.searchParams.get("f") ?? parsed.searchParams.get("fallback"),
        );
        return fallbackUrl ? { baseUrl, fallbackUrl, token } : { baseUrl, token };
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Race GET /health across candidate daemon URLs and return the first one that responds 200 OK.
 * Falls back to the first URL if none respond within timeoutMs.
 */
export async function resolveReachableBaseUrl(
  candidates: string[],
  timeoutMs = 3500,
): Promise<string> {
  const unique = [...new Set(candidates.map(normalizeBaseUrl).filter(Boolean))];
  if (unique.length <= 1) {
    return unique[0] ?? "";
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await Promise.any(
      unique.map(async (url) => {
        const res = await fetch(`${url}/health`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return url;
      }),
    );
  } catch {
    return unique[0]!;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function loadStoredConnection(
  storageKey: string,
  options?: { allowUrl?: boolean; stripUrlParam?: boolean },
): DaemonConnection | null {
  const allowUrl = options?.allowUrl ?? true;
  if (allowUrl && /^https?:$/i.test(window.location.protocol)) {
    const params = new URLSearchParams(window.location.search);
    const token = (params.get("t") ?? params.get("token") ?? "").trim();
    if (token) {
      const fallbackParam = (params.get("f") ?? params.get("fallback") ?? "").trim();
      const conn: DaemonConnection = {
        baseUrl: window.location.origin,
        ...(fallbackParam && fallbackParam !== window.location.origin
          ? { fallbackUrl: fallbackParam }
          : {}),
        token,
      };
      try {
        localStorage.setItem(storageKey, JSON.stringify(conn));
      } catch {
        // Ignore storage quota / private mode failures.
      }
      if (options?.stripUrlParam ?? true) {
        window.history.replaceState(null, "", window.location.pathname);
      }
      return conn;
    }
  }
  try {
    const raw = localStorage.getItem(storageKey);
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
