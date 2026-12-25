import {
  errorMessage,
  getNextCronTime,
  validateCron,
  type Schedule,
  type ScheduleRun,
  type SessionStatus,
  type WsServerMessage,
} from "@lagrange/shared";
import { logLine } from "./logger";
import type { SessionManager } from "./session-manager";
import type { Store } from "./store";

const DEFAULT_TICK_INTERVAL_MS = 15_000;
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60_000;

interface ActiveRun {
  runId: string;
  scheduleId: string;
  sessionId: string;
  timeout: ReturnType<typeof setTimeout> | null;
}

export interface SchedulerOptions {
  now?: () => number;
  tickIntervalMs?: number;
  runTimeoutMs?: number;
}

export class Scheduler {
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private activeBySchedule = new Map<string, ActiveRun>();
  private activeBySession = new Map<string, ActiveRun>();
  private now: () => number;
  private tickIntervalMs: number;
  private runTimeoutMs: number;

  constructor(
    private store: Store,
    private sessions: SessionManager,
    private broadcast: (msg: WsServerMessage) => void,
    options?: SchedulerOptions,
  ) {
    this.now = options?.now ?? Date.now;
    this.tickIntervalMs = options?.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.runTimeoutMs = options?.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  }

  start(): void {
    this.reconcileMissedRuns();
    if (this.tickIntervalMs > 0 && !this.tickTimer) {
      this.tickTimer = setInterval(() => {
        void this.tick();
      }, this.tickIntervalMs);
      this.tickTimer.unref?.();
    }
  }

  stop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    for (const active of this.activeBySchedule.values()) {
      if (active.timeout) {
        clearTimeout(active.timeout);
      }
    }
    this.activeBySchedule.clear();
    this.activeBySession.clear();
  }

  /**
   * On startup (or after machine sleep), skip stale missed slots and advance nextRunAt
   * to the next future trigger instead of dumping a backlog of duplicate runs.
   */
  reconcileMissedRuns(): void {
    const now = this.now();
    for (const s of this.store.listSchedules()) {
      if (!s.enabled) {
        continue;
      }
      if (s.nextRunAt === null || s.nextRunAt <= now) {
        try {
          const next = getNextCronTime(s.cron, now);
          this.store.updateSchedule(s.id, { nextRunAt: next });
        } catch {
          this.store.updateSchedule(s.id, { enabled: false, nextRunAt: null });
        }
      }
    }
  }

  private broadcastSchedules(): void {
    this.broadcast({ type: "schedules_updated", schedules: this.store.listSchedules() });
  }

  listSchedules(workspaceId?: string): Schedule[] {
    return this.store.listSchedules(workspaceId);
  }

  getSchedule(id: string): Schedule | null {
    return this.store.getSchedule(id);
  }

  listRuns(scheduleId: string, limit = 30): ScheduleRun[] {
    return this.store.listScheduleRuns(scheduleId, limit);
  }

  createSchedule(input: {
    workspaceId: string;
    sessionId?: string | null;
    name: string;
    prompt: string;
    cron: string;
    enabled?: boolean;
    cwd?: string | null;
    configOptions?: Record<string, string>;
  }): Schedule {
    const ws = this.store.getWorkspace(input.workspaceId);
    if (!ws) {
      throw new Error(`Workspace not found: ${input.workspaceId}`);
    }
    const sessionId = input.sessionId?.trim() || null;
    if (sessionId && !this.store.getSession(sessionId)) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const name = input.name.trim();
    if (!name) {
      throw new Error("name is required");
    }
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error("prompt is required");
    }
    const cronErr = validateCron(input.cron);
    if (cronErr) {
      throw new Error(`Invalid cron expression: ${cronErr}`);
    }
    const enabled = input.enabled !== false;
    const nextRunAt = enabled ? getNextCronTime(input.cron, this.now()) : null;
    const created = this.store.createSchedule({
      workspaceId: ws.id,
      sessionId,
      name,
      prompt,
      cron: input.cron.trim(),
      enabled,
      cwd: input.cwd ?? null,
      configOptions: input.configOptions ?? {},
      nextRunAt,
    });
    this.broadcastSchedules();
    return created;
  }

  updateSchedule(
    id: string,
    patch: Partial<{
      workspaceId: string;
      sessionId: string | null;
      name: string;
      prompt: string;
      cron: string;
      enabled: boolean;
      cwd: string | null;
      configOptions: Record<string, string>;
    }>,
  ): Schedule | null {
    const current = this.store.getSchedule(id);
    if (!current) {
      return null;
    }
    if (patch.workspaceId !== undefined && !this.store.getWorkspace(patch.workspaceId)) {
      throw new Error(`Workspace not found: ${patch.workspaceId}`);
    }
    const nextSessionId =
      patch.sessionId !== undefined ? patch.sessionId?.trim() || null : current.sessionId;
    if (patch.sessionId !== undefined && nextSessionId && !this.store.getSession(nextSessionId)) {
      throw new Error(`Session not found: ${nextSessionId}`);
    }
    if (patch.name !== undefined && !patch.name.trim()) {
      throw new Error("name cannot be empty");
    }
    if (patch.prompt !== undefined && !patch.prompt.trim()) {
      throw new Error("prompt cannot be empty");
    }
    const nextCron = patch.cron !== undefined ? patch.cron.trim() : current.cron;
    if (patch.cron !== undefined) {
      const cronErr = validateCron(nextCron);
      if (cronErr) {
        throw new Error(`Invalid cron expression: ${cronErr}`);
      }
    }
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : current.enabled;
    let nextRunAt = current.nextRunAt;
    if (!nextEnabled) {
      nextRunAt = null;
    } else if (!current.enabled || patch.cron !== undefined || current.nextRunAt === null) {
      nextRunAt = getNextCronTime(nextCron, this.now());
    }

    const updated = this.store.updateSchedule(id, {
      ...patch,
      ...(patch.sessionId !== undefined ? { sessionId: nextSessionId } : {}),
      ...(patch.cron !== undefined ? { cron: nextCron } : {}),
      nextRunAt,
    });
    if (updated) {
      this.broadcastSchedules();
    }
    return updated;
  }

  deleteSchedule(id: string): boolean {
    const active = this.activeBySchedule.get(id);
    if (active) {
      if (active.timeout) {
        clearTimeout(active.timeout);
      }
      this.activeBySchedule.delete(id);
      this.activeBySession.delete(active.sessionId);
    }
    const deleted = this.store.deleteSchedule(id);
    if (deleted) {
      this.broadcastSchedules();
    }
    return deleted;
  }

  async tick(): Promise<void> {
    const now = this.now();
    const schedules = this.store.listSchedules();
    for (const schedule of schedules) {
      if (!schedule.enabled || schedule.nextRunAt === null || schedule.nextRunAt > now) {
        continue;
      }
      const scheduledFor = schedule.nextRunAt;
      const nextRunAt = getNextCronTime(schedule.cron, now);
      this.store.updateSchedule(schedule.id, { nextRunAt });

      // If the scheduled slot is already far behind (e.g. machine woke from sleep), skip backlog.
      const stalenessMs = now - scheduledFor;
      const maxStalenessMs = Math.max(this.tickIntervalMs * 4, 5 * 60_000);
      if (stalenessMs > maxStalenessMs) {
        this.store.createScheduleRun({
          scheduleId: schedule.id,
          sessionId: null,
          status: "skipped",
          scheduledFor,
          startedAt: now,
          finishedAt: now,
          error: "Missed run while daemon or machine was inactive",
        });
        this.broadcastSchedules();
        continue;
      }

      if (this.activeBySchedule.has(schedule.id)) {
        this.store.createScheduleRun({
          scheduleId: schedule.id,
          sessionId: null,
          status: "skipped",
          scheduledFor,
          startedAt: now,
          finishedAt: now,
          error: "Previous run still active",
        });
        this.broadcastSchedules();
        continue;
      }

      await this.executeSchedule(schedule, scheduledFor);
    }
  }

  async runNow(scheduleId: string): Promise<ScheduleRun> {
    const schedule = this.store.getSchedule(scheduleId);
    if (!schedule) {
      throw new Error(`Schedule not found: ${scheduleId}`);
    }
    if (this.activeBySchedule.has(schedule.id)) {
      throw new Error("Schedule is already running");
    }
    return this.executeSchedule(schedule, this.now());
  }

  private async executeSchedule(schedule: Schedule, scheduledFor: number): Promise<ScheduleRun> {
    const startedAt = this.now();
    const existing = schedule.sessionId ? this.store.getSession(schedule.sessionId) : null;
    const session =
      existing ??
      this.sessions.createSession(
        schedule.workspaceId,
        schedule.name,
        Object.keys(schedule.configOptions).length > 0 ? schedule.configOptions : undefined,
        schedule.cwd,
        true,
        schedule.id,
      );

    const run = this.store.createScheduleRun({
      scheduleId: schedule.id,
      sessionId: session.id,
      status: "running",
      scheduledFor,
      startedAt,
    });
    this.store.updateSchedule(schedule.id, { lastRunAt: startedAt });

    const active: ActiveRun = {
      runId: run.id,
      scheduleId: schedule.id,
      sessionId: session.id,
      timeout: null,
    };
    if (this.runTimeoutMs > 0) {
      active.timeout = setTimeout(() => {
        void this.handleRunTimeout(active);
      }, this.runTimeoutMs);
      active.timeout.unref?.();
    }
    this.activeBySchedule.set(schedule.id, active);
    this.activeBySession.set(session.id, active);
    this.broadcastSchedules();

    try {
      await this.sessions.sendPrompt(session.id, { text: schedule.prompt });
    } catch (err) {
      this.finishActiveRun(active, "failed", errorMessage(err));
    }

    return this.store.listScheduleRuns(schedule.id, 1)[0] ?? run;
  }

  private async handleRunTimeout(active: ActiveRun): Promise<void> {
    if (this.activeBySession.get(active.sessionId) !== active) {
      return;
    }
    logLine("WARN", `Schedule run ${active.runId} timed out (session=${active.sessionId})`);
    this.finishActiveRun(active, "failed", "Run timed out");
    try {
      await this.sessions.cancel(active.sessionId);
    } catch {
      // Ignore cancel error on timeout
    }
  }

  private finishActiveRun(
    active: ActiveRun,
    status: "completed" | "failed",
    error: string | null,
  ): void {
    if (active.timeout) {
      clearTimeout(active.timeout);
      active.timeout = null;
    }
    if (this.activeBySchedule.get(active.scheduleId) === active) {
      this.activeBySchedule.delete(active.scheduleId);
    }
    if (this.activeBySession.get(active.sessionId) === active) {
      this.activeBySession.delete(active.sessionId);
    }
    this.store.finishScheduleRun(active.runId, status, this.now(), error);
    this.broadcastSchedules();
  }

  handleSessionTurnFinished(info: {
    sessionId: string;
    status: SessionStatus;
    error?: string;
  }): void {
    const active = this.activeBySession.get(info.sessionId);
    if (!active) {
      return;
    }
    const status = info.status === "error" ? "failed" : "completed";
    this.finishActiveRun(active, status, info.error ?? null);
  }
}
