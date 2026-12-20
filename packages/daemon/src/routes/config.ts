import type {
  EditableDaemonConfig,
  EditableDiscordConfig,
  EditableSlackConfig,
  ProjectSettingsSummary,
  ProjectsSettingsResponse,
} from "@lagrange/shared";
import { getAntigravityProjectForPath, readAntigravityProjects } from "../antigravity-index";
import {
  DEFAULT_DISCORD_CHAT_MODEL,
  DEFAULT_DISCORD_THREAD_MODEL,
  DEFAULT_SLACK_MODEL,
  saveConfigPatch,
  type DaemonConfig,
} from "../config";
import { json } from "../http-helpers";
import { inspectGlobalMcpServers, inspectWorkspaceMcpServers } from "../workspace-mcp";
import type { RouteContext } from "./types";

function toEditableConfig(config: DaemonConfig): EditableDaemonConfig {
  return {
    ...(config.publicHost ? { publicHost: config.publicHost } : {}),
    autoApprove: config.autoApprove,
    scanDepth: config.scanDepth,
    ...(config.slack ? { slack: { ...config.slack, allowedUserIds: [...config.slack.allowedUserIds] } } : {}),
    ...(config.discord
      ? { discord: { ...config.discord, allowedUserIds: [...config.discord.allowedUserIds] } }
      : {}),
  };
}

function normalizeUserIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter((id): id is string => typeof id === "string")
    .map((id) => id.trim())
    .filter(Boolean);
}

export async function handleConfigRoutes(
  req: Request,
  _url: URL,
  parts: string[],
  ctx: RouteContext,
): Promise<Response | null> {
  if (parts[0] !== "config") {
    return null;
  }

  // /config/projects
  if (parts.length === 2 && parts[1] === "projects" && req.method === "GET") {
    const agyProjects = ctx.config.mock ? new Map() : readAntigravityProjects();
    const globalMcpServers = ctx.config.mock
      ? [
          {
            name: "lagrange",
            command: "bun",
            args: ["run", "mcp-server.ts"],
            scope: "builtin" as const,
            source: "built-in",
            enabled: true,
          },
        ]
      : inspectGlobalMcpServers(ctx.config.appDataDir);

    const workspaces = ctx.sortWorkspaces(ctx.store.listWorkspaces());
    const projects: ProjectSettingsSummary[] = workspaces.map((ws) => {
      const folders = ctx.resolveWorkspaceScanRoots(ws.path);
      const agyMeta = ctx.config.mock ? null : getAntigravityProjectForPath(ws.path, agyProjects);
      return {
        workspaceId: ws.id,
        name: ws.name,
        path: ws.path,
        folders,
        antigravityProjectId: agyMeta?.id ?? null,
        antigravitySettings: agyMeta?.settings ?? {},
        mcpServers: inspectWorkspaceMcpServers(folders),
      };
    });

    const payload: ProjectsSettingsResponse = { globalMcpServers, projects };
    return json(payload);
  }

  if (parts.length !== 1) {
    return null;
  }

  if (req.method === "GET") {
    return json({ config: toEditableConfig(ctx.config) });
  }

  if (req.method === "POST") {
    const body = (await req.json().catch(() => null)) as Partial<EditableDaemonConfig> | null;
    if (!body || typeof body !== "object") {
      return json({ error: "Invalid config payload" }, 400);
    }

    const patch: Partial<DaemonConfig> = {};
    let restartRequired = false;

    if ("publicHost" in body) {
      const trimmed = typeof body.publicHost === "string" ? body.publicHost.trim() : "";
      const nextPublicHost = trimmed || undefined;
      ctx.config.publicHost = nextPublicHost;
      patch.publicHost = nextPublicHost;
    }

    if (typeof body.autoApprove === "boolean") {
      ctx.config.autoApprove = body.autoApprove;
      patch.autoApprove = body.autoApprove;
    }

    if (typeof body.scanDepth === "number") {
      const depth = Math.round(body.scanDepth);
      if (!Number.isFinite(depth) || depth < 1 || depth > 8) {
        return json({ error: "scanDepth must be between 1 and 8" }, 400);
      }
      ctx.config.scanDepth = depth;
      patch.scanDepth = depth;
    }

    if ("slack" in body && body.slack && typeof body.slack === "object") {
      const s = body.slack as Partial<EditableSlackConfig>;
      const nextSlack: EditableSlackConfig = {
        enabled: Boolean(s.enabled),
        appToken: typeof s.appToken === "string" ? s.appToken.trim() : "",
        botToken: typeof s.botToken === "string" ? s.botToken.trim() : "",
        workspacePath:
          typeof s.workspacePath === "string" && s.workspacePath.trim()
            ? s.workspacePath.trim()
            : undefined,
        allowedUserIds: normalizeUserIds(s.allowedUserIds),
        model:
          typeof s.model === "string" && s.model.trim()
            ? s.model.trim()
            : DEFAULT_SLACK_MODEL,
      };
      ctx.config.slack = nextSlack;
      patch.slack = nextSlack;
      restartRequired = true;
    }

    if ("discord" in body && body.discord && typeof body.discord === "object") {
      const d = body.discord as Partial<EditableDiscordConfig>;
      const nextDiscord: EditableDiscordConfig = {
        enabled: Boolean(d.enabled),
        botToken: typeof d.botToken === "string" ? d.botToken.trim() : "",
        allowedUserIds: normalizeUserIds(d.allowedUserIds),
        chatModel:
          typeof d.chatModel === "string" && d.chatModel.trim()
            ? d.chatModel.trim()
            : DEFAULT_DISCORD_CHAT_MODEL,
        threadModel:
          typeof d.threadModel === "string" && d.threadModel.trim()
            ? d.threadModel.trim()
            : DEFAULT_DISCORD_THREAD_MODEL,
      };
      ctx.config.discord = nextDiscord;
      patch.discord = nextDiscord;
      restartRequired = true;
    }

    saveConfigPatch(ctx.dataDir, patch);
    return json({ config: toEditableConfig(ctx.config), restartRequired });
  }

  return null;
}
