import path from "node:path";
import type { ChatBinding, ChatPlatform } from "@lagrange/shared";
import { readJsonFile } from "../utils";

export const DEFAULT_SLACK_MODEL = "gemini-4-hydrogen";
export const DEFAULT_DISCORD_CHAT_MODEL = "gemini-4-hydrogen";
export const DEFAULT_DISCORD_THREAD_MODEL = "gemini-4-neon";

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

export interface ChatBindingController {
  readonly platform: ChatPlatform;
  listBindings(): ChatBinding[];
  setSessionPaused(sessionId: string, paused: boolean): boolean;
  unbindSession(sessionId: string): boolean;
  onBindingsChanged(listener: (bindings: ChatBinding[]) => void): () => void;
}

export function normalizeUserIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter((id): id is string => typeof id === "string")
    .map((id) => id.trim())
    .filter(Boolean);
}

interface RemoteBridgeFileConfig {
  slack?: Partial<SlackBridgeConfig>;
  discord?: Partial<DiscordBridgeConfig>;
}

export function loadSlackConfig(
  dataDir: string,
  override?: Partial<SlackBridgeConfig>,
): SlackBridgeConfig | undefined {
  const fileCfg = readJsonFile<RemoteBridgeFileConfig>(path.join(dataDir, "config.json")) ?? {};
  const rawSlack = override ?? fileCfg.slack;
  const slackAppToken = process.env.LAGRANGE_SLACK_APP_TOKEN ?? rawSlack?.appToken ?? "";
  const slackBotToken = process.env.LAGRANGE_SLACK_BOT_TOKEN ?? rawSlack?.botToken ?? "";
  if (!rawSlack && !slackAppToken && !slackBotToken) {
    return undefined;
  }
  return {
    enabled: Boolean(rawSlack?.enabled),
    appToken: slackAppToken,
    botToken: slackBotToken,
    workspacePath: rawSlack?.workspacePath?.trim() || undefined,
    allowedUserIds: normalizeUserIds(rawSlack?.allowedUserIds),
    model: (process.env.LAGRANGE_SLACK_MODEL ?? rawSlack?.model)?.trim() || DEFAULT_SLACK_MODEL,
  };
}

export function loadDiscordConfig(
  dataDir: string,
  override?: Partial<DiscordBridgeConfig>,
): DiscordBridgeConfig | undefined {
  const fileCfg = readJsonFile<RemoteBridgeFileConfig>(path.join(dataDir, "config.json")) ?? {};
  const rawDiscord = override ?? fileCfg.discord;
  const discordBotToken = process.env.LAGRANGE_DISCORD_BOT_TOKEN ?? rawDiscord?.botToken ?? "";
  if (!rawDiscord && !discordBotToken) {
    return undefined;
  }
  return {
    enabled: Boolean(rawDiscord?.enabled),
    botToken: discordBotToken,
    allowedUserIds: normalizeUserIds(rawDiscord?.allowedUserIds),
    chatModel:
      (process.env.LAGRANGE_DISCORD_CHAT_MODEL ?? rawDiscord?.chatModel)?.trim() ||
      DEFAULT_DISCORD_CHAT_MODEL,
    threadModel:
      (process.env.LAGRANGE_DISCORD_THREAD_MODEL ?? rawDiscord?.threadModel)?.trim() ||
      DEFAULT_DISCORD_THREAD_MODEL,
  };
}
