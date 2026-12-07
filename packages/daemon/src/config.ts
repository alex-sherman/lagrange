import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DaemonInfo } from "@lagrange/shared";

export interface DaemonConfig {
  host: string;
  port: number;
  agyPath: string;
  appDataDir: string;
  autoApprove: boolean;
  scanDepth: number;
  mock: boolean;
  workspaceOrder: string[];
}

export function getDataDir(): string {
  const dir = process.env.LAGRANGE_DATA_DIR || path.join(os.homedir(), ".lagrange");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolveAgyPath(override?: string): string {
  if (override && existsSync(override)) return override;
  const onPath = Bun.which("agy");
  if (onPath) return onPath;
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const candidate = path.join(localAppData, "agy", "bin", "agy.exe");
    if (existsSync(candidate)) return candidate;
  }
  return override || "agy";
}

function readJsonFile<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export function loadConfig(dataDir: string, overrides?: Partial<DaemonConfig>): DaemonConfig {
  const fileCfg = readJsonFile<Partial<DaemonConfig>>(path.join(dataDir, "config.json")) ?? {};

  return {
    host: overrides?.host ?? process.env.LAGRANGE_HOST ?? fileCfg.host ?? "127.0.0.1",
    port: overrides?.port ?? (process.env.LAGRANGE_PORT ? Number(process.env.LAGRANGE_PORT) : fileCfg.port ?? 4555),
    agyPath: resolveAgyPath(overrides?.agyPath ?? process.env.LAGRANGE_AGY_PATH ?? fileCfg.agyPath),
    appDataDir: overrides?.appDataDir ?? process.env.LAGRANGE_APP_DATA_DIR ?? fileCfg.appDataDir ?? "antigravity",
    autoApprove: overrides?.autoApprove ?? fileCfg.autoApprove ?? true,
    scanDepth: overrides?.scanDepth ?? fileCfg.scanDepth ?? 3,
    mock: overrides?.mock ?? process.env.LAGRANGE_MOCK === "1",
    workspaceOrder: Array.isArray(overrides?.workspaceOrder)
      ? overrides.workspaceOrder
      : Array.isArray(fileCfg.workspaceOrder)
        ? fileCfg.workspaceOrder
        : [],
  };
}

export function saveConfigPatch(dataDir: string, patch: Partial<DaemonConfig>): void {
  const cfgPath = path.join(dataDir, "config.json");
  const existing = readJsonFile<Record<string, unknown>>(cfgPath) ?? {};
  const merged = { ...existing, ...patch };
  writeFileSync(cfgPath, JSON.stringify(merged, null, 2), "utf8");
}

export function daemonInfoPath(dataDir: string): string {
  return path.join(dataDir, "daemon.json");
}

export function readDaemonInfo(dataDir: string): DaemonInfo | null {
  return readJsonFile<DaemonInfo>(daemonInfoPath(dataDir));
}

export function writeDaemonInfo(dataDir: string, info: DaemonInfo): void {
  writeFileSync(daemonInfoPath(dataDir), JSON.stringify(info, null, 2), "utf8");
}

export function clearDaemonInfo(dataDir: string): void {
  rmSync(daemonInfoPath(dataDir), { force: true });
}
