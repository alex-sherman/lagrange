import type {
  AccountQuota,
  AutoCompactConfig,
  EditableDaemonConfig,
  EditableDiscordConfig,
  EditableSlackConfig,
  ProjectSettingsSummary,
  ProjectsSettingsResponse,
  QuotaBucket,
  QuotaGroup,
} from "@lagrange/shared";
import { getAntigravityProjectForPath, readAntigravityProjects } from "../antigravity-index";
import {
  DEFAULT_AUTO_COMPACT_TOKENS,
  DEFAULT_DISCORD_CHAT_MODEL,
  DEFAULT_DISCORD_THREAD_MODEL,
  DEFAULT_POST_PUSH_COMPACT_TOKENS,
  DEFAULT_SLACK_MODEL,
  saveConfigPatch,
  type DaemonConfig,
} from "../config";
import { json } from "../http-helpers";
import { runProcess } from "../proc";
import { inspectGlobalMcpServers, inspectWorkspaceMcpServers } from "../workspace-mcp";
import type { RouteContext } from "./types";

const QUOTA_CACHE_TTL_MS = 10_000;
let quotaCache: { data: AccountQuota; expiresAt: number } | null = null;
let quotaInFlight: Promise<AccountQuota> | null = null;

function parseAgyUsageJson(stdout: string): AccountQuota {
  const parsed = JSON.parse(stdout) as {
    command?: {
      data?: {
        groups?: Array<{
          name?: unknown;
          description?: unknown;
          buckets?: Array<{
            id?: unknown;
            name?: unknown;
            window?: unknown;
            remaining_fraction?: unknown;
            reset_time?: unknown;
          }>;
        }>;
      };
    };
  };
  const rawGroups = parsed?.command?.data?.groups ?? [];
  const groups: QuotaGroup[] = [];
  for (const g of rawGroups) {
    if (!g || typeof g.name !== "string") {
      continue;
    }
    const buckets: QuotaBucket[] = [];
    for (const b of g.buckets ?? []) {
      if (!b || typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) {
        continue;
      }
      buckets.push({
        id: typeof b.id === "string" ? b.id : "",
        name: typeof b.name === "string" ? b.name : "",
        window: typeof b.window === "string" ? b.window : "",
        remainingFraction: Math.max(0, Math.min(1, b.remaining_fraction)),
        ...(typeof b.reset_time === "string" && b.reset_time ? { resetTime: b.reset_time } : {}),
      });
    }
    groups.push({
      name: g.name,
      ...(typeof g.description === "string" && g.description ? { description: g.description } : {}),
      buckets,
    });
  }
  return { groups, fetchedAt: Date.now() };
}

async function fetchAccountQuota(
  agyPath: string,
  mock: boolean,
  forceRefresh = false,
): Promise<AccountQuota> {
  if (mock) {
    return {
      fetchedAt: Date.now(),
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remainingFraction: 0.85 },
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.92 },
          ],
        },
      ],
    };
  }
  const now = Date.now();
  if (!forceRefresh && quotaCache && now < quotaCache.expiresAt) {
    return quotaCache.data;
  }
  if (quotaInFlight) {
    return quotaInFlight;
  }
  quotaInFlight = (async () => {
    const res = await runProcess(agyPath, ["usage", "--json"], {
      label: "agy usage",
      timeoutMs: 8_000,
    });
    if (res.code !== 0 || !res.stdout.trim()) {
      throw new Error(res.stderr.trim() || "Failed to fetch account quota");
    }
    const data = parseAgyUsageJson(res.stdout);
    quotaCache = { data, expiresAt: Date.now() + QUOTA_CACHE_TTL_MS };
    return data;
  })().finally(() => {
    quotaInFlight = null;
  });
  return quotaInFlight;
}

function toEditableConfig(config: DaemonConfig): EditableDaemonConfig {
  return {
    ...(config.publicHost ? { publicHost: config.publicHost } : {}),
    autoApprove: config.autoApprove,
    scanDepth: config.scanDepth,
    autoCompact: { ...config.autoCompact },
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
  url: URL,
  parts: string[],
  ctx: RouteContext,
): Promise<Response | null> {
  // /usage
  if (parts[0] === "usage" && parts.length === 1 && req.method === "GET") {
    const forceRefresh = url.searchParams.get("refresh") === "1";
    const quota = await fetchAccountQuota(ctx.config.agyPath, ctx.config.mock, forceRefresh);
    return json(quota);
  }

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

    if ("autoCompact" in body && body.autoCompact && typeof body.autoCompact === "object") {
      const raw = body.autoCompact as Partial<AutoCompactConfig>;
      const tokenThreshold =
        typeof raw.tokenThreshold === "number" && Number.isFinite(raw.tokenThreshold)
          ? Math.max(10_000, Math.round(raw.tokenThreshold))
          : ctx.config.autoCompact.tokenThreshold || DEFAULT_AUTO_COMPACT_TOKENS;
      const postPushTokenThreshold =
        typeof raw.postPushTokenThreshold === "number" && Number.isFinite(raw.postPushTokenThreshold)
          ? Math.max(0, Math.round(raw.postPushTokenThreshold))
          : ctx.config.autoCompact.postPushTokenThreshold ?? DEFAULT_POST_PUSH_COMPACT_TOKENS;
      const nextAutoCompact: AutoCompactConfig = {
        enabled: typeof raw.enabled === "boolean" ? raw.enabled : ctx.config.autoCompact.enabled,
        tokenThreshold,
        postPushTokenThreshold,
      };
      ctx.config.autoCompact = nextAutoCompact;
      patch.autoCompact = nextAutoCompact;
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
