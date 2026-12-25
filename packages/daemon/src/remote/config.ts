import path from "node:path";
import type {
  ChatBinding,
  ChatPlatform,
  EditableDiscordConfig,
  EditableSlackConfig,
} from "@lagrange/shared";
import { readJsonFile } from "../utils";

export const DEFAULT_SLACK_MODEL = "gemini-4-hydrogen";
export const DEFAULT_DISCORD_CHAT_MODEL = "gemini-4-hydrogen";
export const DEFAULT_DISCORD_THREAD_MODEL = "gemini-4-neon";

export type SlackBridgeConfig = EditableSlackConfig;
export type DiscordBridgeConfig = EditableDiscordConfig;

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

export interface RemoteBridgeFileConfig {
  publicHost?: string;
  slack?: Partial<SlackBridgeConfig>;
  discord?: Partial<DiscordBridgeConfig>;
}

export function normalizeSlackConfig(raw: Partial<SlackBridgeConfig>): SlackBridgeConfig {
  return {
    enabled: Boolean(raw.enabled),
    appToken: typeof raw.appToken === "string" ? raw.appToken.trim() : "",
    botToken: typeof raw.botToken === "string" ? raw.botToken.trim() : "",
    workspacePath:
      typeof raw.workspacePath === "string" && raw.workspacePath.trim()
        ? raw.workspacePath.trim()
        : undefined,
    allowedUserIds: normalizeUserIds(raw.allowedUserIds),
    model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : DEFAULT_SLACK_MODEL,
  };
}

export function normalizeDiscordConfig(raw: Partial<DiscordBridgeConfig>): DiscordBridgeConfig {
  return {
    enabled: Boolean(raw.enabled),
    botToken: typeof raw.botToken === "string" ? raw.botToken.trim() : "",
    allowedUserIds: normalizeUserIds(raw.allowedUserIds),
    chatModel:
      typeof raw.chatModel === "string" && raw.chatModel.trim()
        ? raw.chatModel.trim()
        : DEFAULT_DISCORD_CHAT_MODEL,
    threadModel:
      typeof raw.threadModel === "string" && raw.threadModel.trim()
        ? raw.threadModel.trim()
        : DEFAULT_DISCORD_THREAD_MODEL,
  };
}

export function loadSlackConfig(
  dataDir: string,
  override?: Partial<SlackBridgeConfig>,
  fileCfg?: RemoteBridgeFileConfig,
): SlackBridgeConfig | undefined {
  const cfg = fileCfg ?? readJsonFile<RemoteBridgeFileConfig>(path.join(dataDir, "config.json")) ?? {};
  const rawSlack = override ?? cfg.slack;
  const appToken = process.env.LAGRANGE_SLACK_APP_TOKEN ?? rawSlack?.appToken ?? "";
  const botToken = process.env.LAGRANGE_SLACK_BOT_TOKEN ?? rawSlack?.botToken ?? "";
  if (!rawSlack && !appToken && !botToken) {
    return undefined;
  }
  return normalizeSlackConfig({
    ...rawSlack,
    appToken,
    botToken,
    model: process.env.LAGRANGE_SLACK_MODEL ?? rawSlack?.model,
  });
}

export function loadDiscordConfig(
  dataDir: string,
  override?: Partial<DiscordBridgeConfig>,
  fileCfg?: RemoteBridgeFileConfig,
): DiscordBridgeConfig | undefined {
  const cfg = fileCfg ?? readJsonFile<RemoteBridgeFileConfig>(path.join(dataDir, "config.json")) ?? {};
  const rawDiscord = override ?? cfg.discord;
  const botToken = process.env.LAGRANGE_DISCORD_BOT_TOKEN ?? rawDiscord?.botToken ?? "";
  if (!rawDiscord && !botToken) {
    return undefined;
  }
  return normalizeDiscordConfig({
    ...rawDiscord,
    botToken,
    chatModel: process.env.LAGRANGE_DISCORD_CHAT_MODEL ?? rawDiscord?.chatModel,
    threadModel: process.env.LAGRANGE_DISCORD_THREAD_MODEL ?? rawDiscord?.threadModel,
  });
}
