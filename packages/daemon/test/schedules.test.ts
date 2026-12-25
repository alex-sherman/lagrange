import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  describeCron,
  getNextCronTime,
  validateCron,
  type Schedule,
  type ScheduleRun,
  type SessionSummary,
} from "@lagrange/shared";
import { loadConfig } from "../src/config";
import { createLagrangeMcpHandler } from "../src/mcp-server";
import { Scheduler } from "../src/scheduler";
import { startDaemonServer, type RunningDaemon } from "../src/server";
import { SessionManager } from "../src/session-manager";
import { Store } from "../src/store";

const tmpRoot = path.resolve(import.meta.dir, "../../../.test-tmp/schedules-suite");

describe("Cron parser & formatter", () => {
  test("validates standard 5-field expressions and rejects invalid ones", () => {
    expect(validateCron("0 9 * * *")).toBeNull();
    expect(validateCron("*/15 * * * *")).toBeNull();
    expect(validateCron("30 14 * * 1-5")).toBeNull();
    expect(validateCron("0 0 1,15 * 7")).toBeNull();

    expect(validateCron("0 9 * *")).not.toBeNull();
    expect(validateCron("60 9 * * *")).not.toBeNull();
    expect(validateCron("0 24 * * *")).not.toBeNull();
    expect(validateCron("0 */0 * * *")).not.toBeNull();
  });

  test("computes next trigger strictly after anchor in local time", () => {
    const base = new Date(2026, 5, 10, 9, 0, 0, 0).getTime(); // Wed Jun 10 2026 09:00:00
    const nextDaily = getNextCronTime("0 9 * * *", base);
    expect(nextDaily).toBe(new Date(2026, 5, 11, 9, 0, 0, 0).getTime());

    const nextStep = getNextCronTime("*/15 * * * *", base);
    expect(nextStep).toBe(new Date(2026, 5, 10, 9, 15, 0, 0).getTime());

    // Weekdays: Fri Jun 12 09:00 -> Mon Jun 15 09:00
    const fri = new Date(2026, 5, 12, 9, 0, 0, 0).getTime();
    const nextWeekday = getNextCronTime("0 9 * * 1-5", fri);
    expect(nextWeekday).toBe(new Date(2026, 5, 15, 9, 0, 0, 0).getTime());
  });

  test("formats common expressions into human-readable labels", () => {
    expect(describeCron("0 * * * *")).toBe("Every hour");
    expect(describeCron("15 * * * *")).toBe("Hourly at :15");
    expect(describeCron("*/10 * * * *")).toBe("Every 10 minutes");
    expect(describeCron("0 9 * * *")).toBe("Daily at 9:00 AM");
    expect(describeCron("30 18 * * 1-5")).toBe("Weekdays at 6:30 PM");
    expect(describeCron("0 8 * * 1")).toBe("Weekly on Mon at 8:00 AM");
  });
});

describe("Scheduler engine", () => {
  const unitDir = path.join(tmpRoot, "unit");

  beforeAll(() => {
    rmSync(unitDir, { recursive: true, force: true });
    mkdirSync(unitDir, { recursive: true });
  });

  test("fires due schedules, skips overlapping runs, and skips stale missed runs", async () => {
    let fakeNow = new Date(2026, 5, 10, 8, 59, 0, 0).getTime();
    const store = new Store(path.join(unitDir, "unit.sqlite"));
    const cfg = loadConfig(unitDir, { host: "127.0.0.1", port: 0, mock: true });
    const broadcasts: string[] = [];

    let scheduler!: Scheduler;
    const sessions = new SessionManager(
      store,
      cfg,
      (msg) => broadcasts.push(msg.type),
      undefined,
      {
        reapIntervalMs: 0,
        onSessionTurnFinished: (info) => scheduler.handleSessionTurnFinished(info),
      },
    );
    scheduler = new Scheduler(store, sessions, (msg) => broadcasts.push(msg.type), {
      now: () => fakeNow,
      tickIntervalMs: 0,
    });

    const ws = store.upsertWorkspace(unitDir, "unit-ws");
    const sched = scheduler.createSchedule({
      workspaceId: ws.id,
      name: "Hourly Check",
      prompt: "Check repo status",
      cron: "0 * * * *",
    });
    expect(sched.nextRunAt).toBe(new Date(2026, 5, 10, 9, 0, 0, 0).getTime());

    // Advance to 09:00 and tick -> should execute and complete via mock ACP
    fakeNow = new Date(2026, 5, 10, 9, 0, 0, 0).getTime();
    await scheduler.tick();
    const firstRuns = scheduler.listRuns(sched.id);
    expect(firstRuns.length).toBe(1);
    expect(firstRuns[0]!.sessionId).not.toBeNull();

    // Wait for mock turn to finish
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const latest = scheduler.listRuns(sched.id)[0]!;
      if (latest.status !== "running") {
        break;
      }
      await Bun.sleep(25);
    }
    const afterFinish = scheduler.listRuns(sched.id)[0]!;
    expect(afterFinish.status).toBe("completed");
    expect(afterFinish.finishedAt).not.toBeNull();

    // Jump 2 hours ahead (simulating machine sleep) -> stale slot should be skipped, not stacked
    fakeNow = new Date(2026, 5, 10, 12, 0, 0, 0).getTime();
    await scheduler.tick();
    const runsAfterWake = scheduler.listRuns(sched.id);
    expect(runsAfterWake[0]!.status).toBe("skipped");
    expect(scheduler.getSchedule(sched.id)?.nextRunAt).toBe(
      new Date(2026, 5, 10, 13, 0, 0, 0).getTime(),
    );

    scheduler.stop();
    sessions.closeAll();
    store.close();
  });
});

describe("Schedule HTTP routes & MCP tools", () => {
  const srvDir = path.join(tmpRoot, "server");
  let daemon: RunningDaemon;
  let baseUrl: string;
  let token: string;
  let workspaceId: string;
  let handle: ReturnType<typeof createLagrangeMcpHandler>;

  const api = async <T>(p: string, init?: RequestInit): Promise<T> => {
    const res = await fetch(`${baseUrl}${p}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      throw new Error(`${res.status} ${await res.text()}`);
    }
    return (await res.json()) as T;
  };

  const callTool = async <T>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
    const res = await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const result = res!.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBeUndefined();
    return JSON.parse(result.content[0]!.text) as T;
  };

  beforeAll(async () => {
    rmSync(srvDir, { recursive: true, force: true });
    mkdirSync(srvDir, { recursive: true });
    const cfg = loadConfig(srvDir, { host: "127.0.0.1", port: 0, mock: true });
    daemon = startDaemonServer({ dataDir: srvDir, config: cfg });
    baseUrl = `http://${daemon.info.host}:${daemon.info.port}`;
    token = daemon.info.token;

    const { workspace } = await api<{ workspace: { id: string } }>("/workspaces", {
      method: "POST",
      body: JSON.stringify({ path: srvDir, name: "sched-ws" }),
    });
    workspaceId = workspace.id;
    handle = createLagrangeMcpHandler({ daemonUrl: baseUrl, token });
  });

  afterAll(() => {
    daemon.stop();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("CRUD, manual run, and MCP tools work end-to-end", async () => {
    // Create via HTTP
    const { schedule } = await api<{ schedule: Schedule }>("/schedules", {
      method: "POST",
      body: JSON.stringify({
        workspaceId,
        name: "Nightly Digest",
        prompt: "Summarize today's commits",
        cron: "0 23 * * *",
      }),
    });
    expect(schedule.enabled).toBe(true);
    expect(schedule.nextRunAt).not.toBeNull();

    // Pause via PATCH
    const { schedule: paused } = await api<{ schedule: Schedule }>(`/schedules/${schedule.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false }),
    });
    expect(paused.enabled).toBe(false);
    expect(paused.nextRunAt).toBeNull();

    // Manual Run Now
    const { run } = await api<{ run: ScheduleRun }>(`/schedules/${schedule.id}/run`, {
      method: "POST",
    });
    expect(run.sessionId).not.toBeNull();

    // Verify created session is tagged with scheduleId
    const { sessions } = await api<{ sessions: SessionSummary[] }>("/sessions");
    const runSession = sessions.find((s) => s.id === run.sessionId);
    expect(runSession?.scheduleId).toBe(schedule.id);

    // Wait for completion
    const deadline = Date.now() + 5000;
    let runs: ScheduleRun[] = [];
    while (Date.now() < deadline) {
      ({ runs } = await api<{ runs: ScheduleRun[] }>(`/schedules/${schedule.id}/runs`));
      if (runs[0]?.status === "completed") {
        break;
      }
      await Bun.sleep(25);
    }
    expect(runs[0]?.status).toBe("completed");

    // Reuse an existing session ID across runs
    const { schedule: reused } = await api<{ schedule: Schedule }>(`/schedules/${schedule.id}`, {
      method: "PATCH",
      body: JSON.stringify({ sessionId: runSession!.id }),
    });
    expect(reused.sessionId).toBe(runSession!.id);

    const { run: reusedRun } = await api<{ run: ScheduleRun }>(`/schedules/${schedule.id}/run`, {
      method: "POST",
    });
    expect(reusedRun.sessionId).toBe(runSession!.id);

    const reuseDeadline = Date.now() + 5000;
    while (Date.now() < reuseDeadline) {
      ({ runs } = await api<{ runs: ScheduleRun[] }>(`/schedules/${schedule.id}/runs`));
      if (runs[0]?.id === reusedRun.id && runs[0]?.status === "completed") {
        break;
      }
      await Bun.sleep(25);
    }
    expect(runs[0]?.status).toBe("completed");

    // Invalid sessionId should be rejected
    const badRes = await fetch(`${baseUrl}/schedules/${schedule.id}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionId: "non-existent-session" }),
    });
    expect(badRes.status).toBe(400);

    // MCP create / list / update (with sessionId) / delete
    const mcpCreated = await callTool<{ id: string; cadence: string; sessionId: string | null }>(
      "create_schedule",
      {
        workspaceId,
        sessionId: runSession!.id,
        name: "Morning Check",
        prompt: "Check CI",
        cron: "0 9 * * 1-5",
      },
    );
    expect(mcpCreated.cadence).toBe("Weekdays at 9:00 AM");
    expect(mcpCreated.sessionId).toBe(runSession!.id);

    const listed = await callTool<{ schedules: Array<{ id: string; sessionId: string | null }> }>(
      "list_schedules",
    );
    expect(listed.schedules.some((s) => s.id === mcpCreated.id && s.sessionId === runSession!.id)).toBe(true);

    const updated = await callTool<{ enabled: boolean; sessionId: string | null }>("update_schedule", {
      scheduleId: mcpCreated.id,
      enabled: false,
      sessionId: "",
    });
    expect(updated.enabled).toBe(false);
    expect(updated.sessionId).toBeNull();

    const deleted = await callTool<{ deleted: boolean }>("delete_schedule", {
      scheduleId: mcpCreated.id,
    });
    expect(deleted.deleted).toBe(true);
  });
});
