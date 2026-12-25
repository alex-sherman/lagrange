import type {
  AccountQuota,
  AutoCompactConfig,
  EditableDaemonConfig,
  ProjectSettingsSummary,
  ProjectsSettingsResponse,
  QuotaBucket,
  QuotaGroup,
} from "@lagrange/shared";
import { getAntigravityProjectForPath, readAntigravityProjects } from "../antigravity-index";
import {
  normalizeAcpEnv,
  normalizeAutoCompactConfig,
  saveConfigPatch,
  type DaemonConfig,
} from "../config";
import { json } from "../http-helpers";
import { runProcess } from "../proc";
import type { RemoteRuntime } from "../remote-types";
import {
  BUILTIN_LAGRANGE_MCP_SERVER,
  inspectGlobalMcpServers,
  inspectWorkspaceMcpServers,
} from "../workspace-mcp";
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

function toEditableConfig(config: DaemonConfig, remote: RemoteRuntime | null): EditableDaemonConfig {
  return {
    autoApprove: config.autoApprove,
    scanDepth: config.scanDepth,
    autoCompact: { ...config.autoCompact },
    acpEnv: { ...config.acpEnv },
    ...(remote ? remote.getEditableConfig() : {}),
  };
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
      ? [BUILTIN_LAGRANGE_MCP_SERVER]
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
    return json({ config: toEditableConfig(ctx.config, ctx.remote) });
  }

  if (req.method === "POST") {
    const body = (await req.json().catch(() => null)) as Partial<EditableDaemonConfig> | null;
    if (!body || typeof body !== "object") {
      return json({ error: "Invalid config payload" }, 400);
    }

    const patch: Record<string, unknown> = {};
    let restartRequired = false;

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
      const nextAutoCompact = normalizeAutoCompactConfig(
        body.autoCompact as Partial<AutoCompactConfig>,
        ctx.config.autoCompact,
        true,
      );
      ctx.config.autoCompact = nextAutoCompact;
      patch.autoCompact = nextAutoCompact;
    }

    if ("acpEnv" in body) {
      if (!body.acpEnv || typeof body.acpEnv !== "object" || Array.isArray(body.acpEnv)) {
        return json({ error: "acpEnv must be an object of string key-value pairs" }, 400);
      }
      const nextAcpEnv = normalizeAcpEnv(body.acpEnv);
      ctx.config.acpEnv = nextAcpEnv;
      patch.acpEnv = nextAcpEnv;
    }

    if (ctx.remote) {
      const remoteResult = ctx.remote.applyConfigPatch(body);
      Object.assign(patch, remoteResult.patch);
      if (remoteResult.restartRequired) {
        restartRequired = true;
      }
    }

    saveConfigPatch(ctx.dataDir, patch);
    return json({ config: toEditableConfig(ctx.config, ctx.remote), restartRequired });
  }

  return null;
}
