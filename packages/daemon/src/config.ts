import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AutoCompactConfig, DaemonInfo } from "@lagrange/shared";
import { readJsonFile } from "./utils";

export const DEFAULT_SLACK_MODEL = "gemini-4-hydrogen";
export const DEFAULT_DISCORD_CHAT_MODEL = "gemini-4-hydrogen";
export const DEFAULT_DISCORD_THREAD_MODEL = "gemini-4-neon";
export const DEFAULT_AUTO_COMPACT_TOKENS = 160_000;
export const DEFAULT_POST_PUSH_COMPACT_TOKENS = 80_000;

export interface SlackBridgeConfig {
  enabled: boolean;
  appToken: string;
  botToken: string;
  workspacePath?: string;
  allowedUserIds: string[];
  model?: string;
}

export interface DiscordBridgeConfig {
  enabled: boolean;
  botToken: string;
  allowedUserIds: string[];
  chatModel?: string;
  threadModel?: string;
}

export interface DaemonConfig {
  host: string;
  port: number;
  publicHost?: string;
  agyPath: string;
  appDataDir: string;
  autoApprove: boolean;
  scanDepth: number;
  autoCompact: AutoCompactConfig;
  mock: boolean;
  workspaceOrder: string[];
  slack?: SlackBridgeConfig;
  discord?: DiscordBridgeConfig;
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

export function loadConfig(
  dataDir: string,
  overrides?: Partial<DaemonConfig> & { lan?: boolean },
): DaemonConfig {
  const fileCfg = readJsonFile<Partial<DaemonConfig>>(path.join(dataDir, "config.json")) ?? {};
  const lanMode = Boolean(overrides?.lan || process.env.LAGRANGE_LAN === "1");
  const defaultHost = lanMode ? "0.0.0.0" : "127.0.0.1";

  const rawSlack = overrides?.slack ?? fileCfg.slack;
  const slackAppToken = process.env.LAGRANGE_SLACK_APP_TOKEN ?? rawSlack?.appToken ?? "";
  const slackBotToken = process.env.LAGRANGE_SLACK_BOT_TOKEN ?? rawSlack?.botToken ?? "";
  const slack: SlackBridgeConfig | undefined =
    rawSlack || slackAppToken || slackBotToken
      ? {
          enabled: Boolean(rawSlack?.enabled),
          appToken: slackAppToken,
          botToken: slackBotToken,
          workspacePath: rawSlack?.workspacePath?.trim() || undefined,
          allowedUserIds: Array.isArray(rawSlack?.allowedUserIds)
            ? rawSlack.allowedUserIds
                .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
                .map((id) => id.trim())
            : [],
          model: (process.env.LAGRANGE_SLACK_MODEL ?? rawSlack?.model)?.trim() || DEFAULT_SLACK_MODEL,
        }
      : undefined;

  const rawDiscord = overrides?.discord ?? fileCfg.discord;
  const discordBotToken = process.env.LAGRANGE_DISCORD_BOT_TOKEN ?? rawDiscord?.botToken ?? "";
  const discord: DiscordBridgeConfig | undefined =
    rawDiscord || discordBotToken
      ? {
          enabled: Boolean(rawDiscord?.enabled),
          botToken: discordBotToken,
          allowedUserIds: Array.isArray(rawDiscord?.allowedUserIds)
            ? rawDiscord.allowedUserIds
                .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
                .map((id) => id.trim())
            : [],
          chatModel:
            (process.env.LAGRANGE_DISCORD_CHAT_MODEL ?? rawDiscord?.chatModel)?.trim() ||
            DEFAULT_DISCORD_CHAT_MODEL,
          threadModel:
            (process.env.LAGRANGE_DISCORD_THREAD_MODEL ?? rawDiscord?.threadModel)?.trim() ||
            DEFAULT_DISCORD_THREAD_MODEL,
        }
      : undefined;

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
    host: overrides?.host ?? process.env.LAGRANGE_HOST ?? fileCfg.host ?? defaultHost,
    port: overrides?.port ?? (process.env.LAGRANGE_PORT ? Number(process.env.LAGRANGE_PORT) : fileCfg.port ?? 4555),
    publicHost:
      (overrides?.publicHost ?? process.env.LAGRANGE_PUBLIC_HOST ?? fileCfg.publicHost)?.trim() ||
      undefined,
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
    slack,
    discord,
  };
}

export function saveConfigPatch(dataDir: string, patch: Partial<DaemonConfig>): void {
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
