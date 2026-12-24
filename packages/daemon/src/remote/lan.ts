import os from "node:os";
import path from "node:path";
import { isWildcardHost, type LanInfo } from "@lagrange/shared";
import type { DaemonConfig } from "../config";
import { json } from "../http-helpers";
import type { RemoteServerContext } from "../remote-types";
import { readJsonFile } from "../utils";

interface RemoteFileNetworkConfig {
  host?: string;
  publicHost?: string;
}

export function formatPublicEndpoint(publicHost: string, port: number): string {
  const trimmed = publicHost.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const hasPort = /:\d+$/.test(trimmed);
  return hasPort ? `http://${trimmed}` : `http://${trimmed}:${port}`;
}

export function getLanAddresses(): string[] {
  const nets = os.networkInterfaces();
  const addrs: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) {
      continue;
    }
    for (const info of entries) {
      if (info.family === "IPv4" && !info.internal && !info.address.startsWith("169.254.")) {
        addrs.push(info.address);
      }
    }
  }
  const rank = (ip: string): number => {
    if (ip.startsWith("192.168.")) return 0;
    if (ip.startsWith("10.")) return 1;
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return 2;
    return 3;
  };
  return [...new Set(addrs)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export function resolveNetworkConfig(
  dataDir: string,
  config: DaemonConfig,
  options?: { lan?: boolean; host?: string },
): DaemonConfig {
  const fileCfg = readJsonFile<RemoteFileNetworkConfig>(path.join(dataDir, "config.json")) ?? {};
  const lanMode = Boolean(options?.lan || process.env.LAGRANGE_LAN === "1");
  const defaultHost = lanMode ? "0.0.0.0" : "127.0.0.1";
  const host = options?.host ?? process.env.LAGRANGE_HOST ?? fileCfg.host ?? defaultHost;
  return { ...config, host };
}

export function loadPublicHost(dataDir: string, override?: string): string | undefined {
  const fileCfg = readJsonFile<RemoteFileNetworkConfig>(path.join(dataDir, "config.json")) ?? {};
  return (override ?? process.env.LAGRANGE_PUBLIC_HOST ?? fileCfg.publicHost)?.trim() || undefined;
}

export function logLanStartupInfo(
  host: string,
  port: number,
  log: (level: "INFO" | "WARN" | "ERROR", msg: string) => void,
): void {
  if (isWildcardHost(host)) {
    const lanIps = getLanAddresses();
    if (lanIps.length > 0) {
      log("INFO", `LAN endpoints for mobile: ${lanIps.map((ip) => `http://${ip}:${port}`).join(", ")}`);
    }
  }
}

export function handleLanInfoRoute(
  req: Request,
  url: URL,
  ctx: RemoteServerContext,
  publicHost?: string,
): Response | null {
  if (url.pathname !== "/lan-info" || req.method !== "GET") {
    return null;
  }
  const port = ctx.getPort();
  const bindHost = ctx.config.host;
  const lanEnabled = bindHost !== "127.0.0.1" && bindHost !== "localhost";
  const detected = isWildcardHost(bindHost)
    ? getLanAddresses().map((ip) => `http://${ip}:${port}`)
    : [`http://${bindHost}:${port}`];
  const publicUrl = publicHost ? formatPublicEndpoint(publicHost, port) : null;
  const urls = publicUrl
    ? [publicUrl, ...detected.filter((u) => u !== publicUrl)]
    : detected;
  const lanInfo: LanInfo = {
    bindHost,
    port,
    lanEnabled: lanEnabled || Boolean(publicUrl),
    urls,
    token: ctx.token,
  };
  return json(lanInfo);
}
