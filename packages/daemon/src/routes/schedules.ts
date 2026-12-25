import { errorMessage } from "@lagrange/shared";
import { json } from "../http-helpers";
import type { RouteContext } from "./types";

function parseConfigOptions(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) {
      out[k] = v.trim();
    }
  }
  return out;
}

export async function handleScheduleRoutes(
  req: Request,
  url: URL,
  parts: string[],
  ctx: RouteContext,
): Promise<Response | null> {
  if (parts[0] !== "schedules") {
    return null;
  }

  const { scheduler } = ctx;

  // /schedules
  if (parts.length === 1) {
    if (req.method === "GET") {
      const workspaceId = url.searchParams.get("workspaceId") || undefined;
      return json({ schedules: scheduler.listSchedules(workspaceId) });
    }
    if (req.method === "POST") {
      const body = (await req.json()) as {
        workspaceId?: string;
        sessionId?: string | null;
        name?: string;
        prompt?: string;
        cron?: string;
        enabled?: boolean;
        cwd?: string | null;
        configOptions?: unknown;
      };
      if (!body.workspaceId || !body.name || !body.prompt || !body.cron) {
        return json({ error: "workspaceId, name, prompt, and cron are required" }, 400);
      }
      try {
        const schedule = scheduler.createSchedule({
          workspaceId: body.workspaceId,
          sessionId: body.sessionId ?? null,
          name: body.name,
          prompt: body.prompt,
          cron: body.cron,
          enabled: body.enabled,
          cwd: body.cwd ?? null,
          configOptions: parseConfigOptions(body.configOptions),
        });
        return json({ schedule }, 201);
      } catch (err) {
        return json({ error: errorMessage(err) }, 400);
      }
    }
    return null;
  }

  const scheduleId = decodeURIComponent(parts[1]!);

  // /schedules/:id
  if (parts.length === 2) {
    if (req.method === "GET") {
      const schedule = scheduler.getSchedule(scheduleId);
      if (!schedule) {
        return json({ error: "Schedule not found" }, 404);
      }
      return json({ schedule });
    }
    if (req.method === "PATCH") {
      const body = (await req.json()) as {
        workspaceId?: string;
        sessionId?: string | null;
        name?: string;
        prompt?: string;
        cron?: string;
        enabled?: boolean;
        cwd?: string | null;
        configOptions?: unknown;
      };
      try {
        const updated = scheduler.updateSchedule(scheduleId, {
          ...(body.workspaceId !== undefined ? { workspaceId: body.workspaceId } : {}),
          ...(body.sessionId !== undefined ? { sessionId: body.sessionId } : {}),
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.prompt !== undefined ? { prompt: body.prompt } : {}),
          ...(body.cron !== undefined ? { cron: body.cron } : {}),
          ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
          ...(body.cwd !== undefined ? { cwd: body.cwd } : {}),
          ...(body.configOptions !== undefined
            ? { configOptions: parseConfigOptions(body.configOptions) ?? {} }
            : {}),
        });
        if (!updated) {
          return json({ error: "Schedule not found" }, 404);
        }
        return json({ schedule: updated });
      } catch (err) {
        return json({ error: errorMessage(err) }, 400);
      }
    }
    if (req.method === "DELETE") {
      const deleted = scheduler.deleteSchedule(scheduleId);
      if (!deleted) {
        return json({ error: "Schedule not found" }, 404);
      }
      return json({ ok: true });
    }
    return null;
  }

  // /schedules/:id/run
  if (parts.length === 3 && parts[2] === "run" && req.method === "POST") {
    try {
      const run = await scheduler.runNow(scheduleId);
      return json({ run }, 201);
    } catch (err) {
      const message = errorMessage(err);
      const status = message.includes("not found") ? 404 : 409;
      return json({ error: message }, status);
    }
  }

  // /schedules/:id/runs
  if (parts.length === 3 && parts[2] === "runs" && req.method === "GET") {
    const schedule = scheduler.getSchedule(scheduleId);
    if (!schedule) {
      return json({ error: "Schedule not found" }, 404);
    }
    const rawLimit = Number(url.searchParams.get("limit") ?? "30");
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 30;
    return json({ runs: scheduler.listRuns(scheduleId, limit) });
  }

  return null;
}
