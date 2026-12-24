import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AutoCompactConfig, DaemonInfo } from "@lagrange/shared";
import { readJsonFile } from "./utils";

export const DEFAULT_AUTO_COMPACT_TOKENS = 160_000;
export const DEFAULT_POST_PUSH_COMPACT_TOKENS = 80_000;

export interface DaemonConfig {
  host: string;
  port: number;
  agyPath: string;
  appDataDir: string;
  autoApprove: boolean;
  scanDepth: number;
  autoCompact: AutoCompactConfig;
  mock: boolean;
  workspaceOrder: string[];
}

export function getDataDir(): string {
  const dir = process.env.LAGRANGE_DATA_DIR || path.join(os.homedir(), ".lagrange");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveAgyPath(override?: string): string {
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

export function loadConfig(
  dataDir: string,
  overrides?: Partial<DaemonConfig>,
): DaemonConfig {
  const fileCfg = readJsonFile<Partial<DaemonConfig>>(path.join(dataDir, "config.json")) ?? {};

  const rawAutoCompact = overrides?.autoCompact ?? fileCfg.autoCompact;
  const autoCompact: AutoCompactConfig = {
    enabled: rawAutoCompact?.enabled ?? true,
    tokenThreshold:
      typeof rawAutoCompact?.tokenThreshold === "number" &&
      Number.isFinite(rawAutoCompact.tokenThreshold) &&
      rawAutoCompact.tokenThreshold >= 10_000
        ? Math.round(rawAutoCompact.tokenThreshold)
        : DEFAULT_AUTO_COMPACT_TOKENS,
    postPushTokenThreshold:
      typeof rawAutoCompact?.postPushTokenThreshold === "number" &&
      Number.isFinite(rawAutoCompact.postPushTokenThreshold) &&
      rawAutoCompact.postPushTokenThreshold >= 0
        ? Math.round(rawAutoCompact.postPushTokenThreshold)
        : DEFAULT_POST_PUSH_COMPACT_TOKENS,
  };

  return {
    host: overrides?.host ?? "127.0.0.1",
    port: overrides?.port ?? (process.env.LAGRANGE_PORT ? Number(process.env.LAGRANGE_PORT) : fileCfg.port ?? 4555),
    agyPath: resolveAgyPath(overrides?.agyPath ?? process.env.LAGRANGE_AGY_PATH ?? fileCfg.agyPath),
    appDataDir: overrides?.appDataDir ?? process.env.LAGRANGE_APP_DATA_DIR ?? fileCfg.appDataDir ?? "antigravity",
    autoApprove: overrides?.autoApprove ?? fileCfg.autoApprove ?? false,
    scanDepth: overrides?.scanDepth ?? fileCfg.scanDepth ?? 3,
    autoCompact,
    mock: overrides?.mock ?? process.env.LAGRANGE_MOCK === "1",
    workspaceOrder: Array.isArray(overrides?.workspaceOrder)
      ? overrides.workspaceOrder
      : Array.isArray(fileCfg.workspaceOrder)
        ? fileCfg.workspaceOrder
        : [],
  };
}

export function saveConfigPatch(dataDir: string, patch: Record<string, unknown>): void {
  const cfgPath = path.join(dataDir, "config.json");
  const existing = readJsonFile<Record<string, unknown>>(cfgPath) ?? {};
  const merged = { ...existing, ...patch };
  writeFileSync(cfgPath, JSON.stringify(merged, null, 2), { encoding: "utf8", mode: 0o600 });
}

function daemonInfoPath(dataDir: string): string {
  return path.join(dataDir, "daemon.json");
}

export function readDaemonInfo(dataDir: string): DaemonInfo | null {
  return readJsonFile<DaemonInfo>(daemonInfoPath(dataDir));
}

export function writeDaemonInfo(dataDir: string, info: DaemonInfo): void {
  writeFileSync(daemonInfoPath(dataDir), JSON.stringify(info, null, 2), { encoding: "utf8", mode: 0o600 });
}

export function clearDaemonInfo(dataDir: string): void {
  rmSync(daemonInfoPath(dataDir), { force: true });
}

export function loadOrCreateToken(dataDir: string): string {
  const tokenPath = path.join(dataDir, "token");
  if (existsSync(tokenPath)) {
    try {
      const saved = readFileSync(tokenPath, "utf8").trim();
      if (saved) {
        return saved;
      }
    } catch {
      // Fall through to migrate/generate a token.
    }
  }

  const token = readDaemonInfo(dataDir)?.token || crypto.randomBytes(24).toString("hex");
  writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  return token;
}
