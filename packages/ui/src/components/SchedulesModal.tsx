import { useCallback, useEffect, useMemo, useState } from "react";
import {
  describeCron,
  errorMessage,
  getNextCronTime,
  validateCron,
  type Schedule,
  type ScheduleRun,
  type SessionSummary,
  type Workspace,
} from "@lagrange/shared";
import type { LagrangeClient } from "../api";

interface SchedulesModalProps {
  client: LagrangeClient;
  workspaces: Workspace[];
  sessions: SessionSummary[];
  activeWorkspaceId: string | null;
  onOpenSession: (sessionId: string) => void;
  onClose: () => void;
}

type CadenceKind = "hourly" | "daily" | "weekdays" | "weekly" | "custom";

const WEEKDAYS = [
  { value: 1, label: "Monday" },
  { value: 2, label: "Tuesday" },
  { value: 3, label: "Wednesday" },
  { value: 4, label: "Thursday" },
  { value: 5, label: "Friday" },
  { value: 6, label: "Saturday" },
  { value: 0, label: "Sunday" },
];

interface FormState {
  id: string | null;
  workspaceId: string;
  sessionId: string;
  name: string;
  prompt: string;
  cadence: CadenceKind;
  minute: number;
  time: string;
  weekday: number;
  customCron: string;
  enabled: boolean;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function parseFormFromCron(cron: string): Pick<FormState, "cadence" | "minute" | "time" | "weekday" | "customCron"> {
  const fields = cron.trim().split(/\s+/);
  if (fields.length === 5) {
    const [minStr, hourStr, domStr, monStr, dowStr] = fields as [string, string, string, string, string];
    if (domStr === "*" && monStr === "*" && /^\d+$/.test(minStr)) {
      const m = Number(minStr);
      if (hourStr === "*" && dowStr === "*") {
        return { cadence: "hourly", minute: m, time: "09:00", weekday: 1, customCron: cron };
      }
      if (/^\d+$/.test(hourStr)) {
        const time = `${pad2(Number(hourStr))}:${pad2(m)}`;
        if (dowStr === "*") {
          return { cadence: "daily", minute: m, time, weekday: 1, customCron: cron };
        }
        if (dowStr === "1-5") {
          return { cadence: "weekdays", minute: m, time, weekday: 1, customCron: cron };
        }
        if (/^[0-7]$/.test(dowStr)) {
          const dow = Number(dowStr) === 7 ? 0 : Number(dowStr);
          return { cadence: "weekly", minute: m, time, weekday: dow, customCron: cron };
        }
      }
    }
  }
  return { cadence: "custom", minute: 0, time: "09:00", weekday: 1, customCron: cron };
}

function buildCronFromForm(form: FormState): string {
  if (form.cadence === "custom") {
    return form.customCron.trim();
  }
  if (form.cadence === "hourly") {
    const m = Math.max(0, Math.min(59, Math.floor(form.minute || 0)));
    return `${m} * * * *`;
  }
  const [hRaw = "9", mRaw = "0"] = form.time.split(":");
  const h = Math.max(0, Math.min(23, Number(hRaw) || 0));
  const m = Math.max(0, Math.min(59, Number(mRaw) || 0));
  if (form.cadence === "daily") {
    return `${m} ${h} * * *`;
  }
  if (form.cadence === "weekdays") {
    return `${m} ${h} * * 1-5`;
  }
  return `${m} ${h} * * ${form.weekday}`;
}

function formatDateTime(ts: number | null): string {
  if (!ts) {
    return "—";
  }
  return new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function runPillClass(status: ScheduleRun["status"]): string {
  if (status === "completed") {
    return "pill green";
  }
  if (status === "failed") {
    return "pill danger";
  }
  return "pill";
}

export function SchedulesModal({
  client,
  workspaces,
  sessions,
  activeWorkspaceId,
  onOpenSession,
  onClose,
}: SchedulesModalProps) {
  const selectableWorkspaces = useMemo(
    () => workspaces.filter((w) => !w.archived),
    [workspaces],
  );
  const workspaceById = useMemo(
    () => new Map(workspaces.map((w) => [w.id, w])),
    [workspaces],
  );
  const sessionById = useMemo(
    () => new Map(sessions.map((s) => [s.id, s])),
    [sessions],
  );

  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [runsBySchedule, setRunsBySchedule] = useState<Record<string, ScheduleRun[]>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadRuns = useCallback(
    async (scheduleId: string) => {
      try {
        const runs = await client.listScheduleRuns(scheduleId, 20);
        setRunsBySchedule((prev) => ({ ...prev, [scheduleId]: runs }));
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [client],
  );

  useEffect(() => {
    let cancelled = false;
    void client
      .listSchedules()
      .then((list) => {
        if (!cancelled) {
          setSchedules(list);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(errorMessage(err));
          setLoading(false);
        }
      });

    const unsub = client.onMessage((msg) => {
      if (msg.type === "schedules_updated") {
        setSchedules(msg.schedules);
      }
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [client]);

  useEffect(() => {
    if (expandedId) {
      void loadRuns(expandedId);
    }
  }, [expandedId, schedules, loadRuns]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (editing) {
          setEditing(null);
          setError(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editing, onClose]);

  const openCreateForm = () => {
    const defaultWs =
      (activeWorkspaceId && workspaceById.has(activeWorkspaceId) ? activeWorkspaceId : null) ??
      selectableWorkspaces[0]?.id ??
      "";
    setError(null);
    setEditing({
      id: null,
      workspaceId: defaultWs,
      sessionId: "",
      name: "",
      prompt: "",
      cadence: "daily",
      minute: 0,
      time: "09:00",
      weekday: 1,
      customCron: "0 9 * * *",
      enabled: true,
    });
  };

  const openEditForm = (s: Schedule) => {
    setError(null);
    const parsed = parseFormFromCron(s.cron);
    setEditing({
      id: s.id,
      workspaceId: s.workspaceId,
      sessionId: s.sessionId ?? "",
      name: s.name,
      prompt: s.prompt,
      ...parsed,
      enabled: s.enabled,
    });
  };

  const effectiveCron = editing ? buildCronFromForm(editing) : "";
  const cronError = editing ? validateCron(effectiveCron) : null;
  const nextPreview = useMemo(() => {
    if (!editing || cronError) {
      return null;
    }
    try {
      return getNextCronTime(effectiveCron);
    } catch {
      return null;
    }
  }, [editing, effectiveCron, cronError]);

  const handleSave = async () => {
    if (!editing || saving) {
      return;
    }
    if (!editing.workspaceId) {
      setError("Select a workspace.");
      return;
    }
    if (!editing.name.trim()) {
      setError("Name is required.");
      return;
    }
    if (!editing.prompt.trim()) {
      setError("Prompt is required.");
      return;
    }
    if (cronError) {
      setError(cronError);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const payload = {
        workspaceId: editing.workspaceId,
        sessionId: editing.sessionId || null,
        name: editing.name.trim(),
        prompt: editing.prompt.trim(),
        cron: effectiveCron,
        enabled: editing.enabled,
      };
      if (editing.id) {
        await client.updateSchedule(editing.id, payload);
      } else {
        await client.createSchedule(payload);
      }
      setEditing(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (s: Schedule) => {
    setError(null);
    try {
      await client.updateSchedule(s.id, { enabled: !s.enabled });
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleRunNow = async (s: Schedule) => {
    setError(null);
    try {
      await client.runScheduleNow(s.id);
      setExpandedId(s.id);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleDelete = async (s: Schedule) => {
    setError(null);
    try {
      await client.deleteSchedule(s.id);
      setConfirmDeleteId(null);
      if (expandedId === s.id) {
        setExpandedId(null);
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="modal-card settings-modal schedules-modal" role="dialog" aria-label="Schedules">
        <div className="mobile-info-head">
          <div className="mobile-info-title">
            {editing ? (editing.id ? "Edit Schedule" : "New Schedule") : "Schedules"}
          </div>
          <div className="schedules-header-actions">
            {!editing && (
              <button
                type="button"
                className="primary-btn schedules-new-btn"
                onClick={openCreateForm}
                disabled={selectableWorkspaces.length === 0}
              >
                + New
              </button>
            )}
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
              ×
            </button>
          </div>
        </div>

        <div className="settings-body">
          {error && <div className="schedules-error">{error}</div>}

          {editing ? (
            <div className="settings-form">
              <div className="settings-row">
                <label className="settings-field">
                  <span className="settings-label">Name</span>
                  <input
                    className="settings-input"
                    value={editing.name}
                    placeholder="Nightly repo digest"
                    onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                    autoFocus
                  />
                </label>

                <label className="settings-field">
                  <span className="settings-label">Workspace</span>
                  <select
                    className="settings-input"
                    value={editing.workspaceId}
                    onChange={(e) => {
                      const nextWsId = e.target.value;
                      const currentTarget = editing.sessionId ? sessionById.get(editing.sessionId) : null;
                      setEditing({
                        ...editing,
                        workspaceId: nextWsId,
                        sessionId: currentTarget?.workspaceId === nextWsId ? editing.sessionId : "",
                      });
                    }}
                  >
                    {selectableWorkspaces.map((ws) => (
                      <option key={ws.id} value={ws.id}>
                        {ws.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="settings-field">
                <span className="settings-label">Session</span>
                <select
                  className="settings-input"
                  value={editing.sessionId}
                  onChange={(e) => setEditing({ ...editing, sessionId: e.target.value })}
                >
                  <option value="">New session each run</option>
                  {sessions
                    .filter((s) => !s.archived && s.workspaceId === editing.workspaceId)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.title}
                      </option>
                    ))}
                </select>
              </label>

              <div className="settings-row">
                <label className="settings-field">
                  <span className="settings-label">Cadence</span>
                  <select
                    className="settings-input"
                    value={editing.cadence}
                    onChange={(e) =>
                      setEditing({ ...editing, cadence: e.target.value as CadenceKind })
                    }
                  >
                    <option value="hourly">Hourly</option>
                    <option value="daily">Daily</option>
                    <option value="weekdays">Weekdays (Mon-Fri)</option>
                    <option value="weekly">Weekly</option>
                    <option value="custom">Custom cron</option>
                  </select>
                </label>

                {editing.cadence === "hourly" && (
                  <label className="settings-field">
                    <span className="settings-label">Minute (:00-:59)</span>
                    <input
                      type="number"
                      min={0}
                      max={59}
                      className="settings-input"
                      value={editing.minute}
                      onChange={(e) =>
                        setEditing({ ...editing, minute: Number(e.target.value) || 0 })
                      }
                    />
                  </label>
                )}

                {(editing.cadence === "daily" ||
                  editing.cadence === "weekdays" ||
                  editing.cadence === "weekly") && (
                  <label className="settings-field">
                    <span className="settings-label">Time (local)</span>
                    <input
                      type="time"
                      className="settings-input"
                      value={editing.time}
                      onChange={(e) => setEditing({ ...editing, time: e.target.value })}
                    />
                  </label>
                )}

                {editing.cadence === "custom" && (
                  <label className="settings-field">
                    <span className="settings-label">Cron (5 fields)</span>
                    <input
                      className="settings-input"
                      value={editing.customCron}
                      placeholder="0 9 * * *"
                      onChange={(e) => setEditing({ ...editing, customCron: e.target.value })}
                    />
                  </label>
                )}
              </div>

              {editing.cadence === "weekly" && (
                <label className="settings-field">
                  <span className="settings-label">Day of week</span>
                  <select
                    className="settings-input"
                    value={editing.weekday}
                    onChange={(e) => setEditing({ ...editing, weekday: Number(e.target.value) })}
                  >
                    {WEEKDAYS.map((d) => (
                      <option key={d.value} value={d.value}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <div className="settings-hint">
                {cronError
                  ? `Invalid cron: ${cronError}`
                  : `${describeCron(effectiveCron)} · Next run: ${formatDateTime(nextPreview)}`}
              </div>

              <label className="settings-field">
                <span className="settings-label">Prompt</span>
                <textarea
                  className="settings-input schedules-prompt-input"
                  rows={4}
                  value={editing.prompt}
                  placeholder="Summarize commits from the last 24 hours and flag any failing tests."
                  onChange={(e) => setEditing({ ...editing, prompt: e.target.value })}
                />
              </label>

              <label className="settings-checkbox">
                <input
                  type="checkbox"
                  checked={editing.enabled}
                  onChange={(e) => setEditing({ ...editing, enabled: e.target.checked })}
                />
                <span>Enabled</span>
              </label>
            </div>
          ) : loading ? (
            <div className="settings-hint">Loading schedules...</div>
          ) : schedules.length === 0 ? (
            <div className="settings-hint">
              No recurring schedules yet. Click <strong>+ New</strong> or ask an agent in chat to
              create one.
            </div>
          ) : (
            <div className="settings-mcp-list">
              {schedules.map((s) => {
                const wsName = workspaceById.get(s.workspaceId)?.name ?? "Unknown workspace";
                const isExpanded = expandedId === s.id;
                const runs = runsBySchedule[s.id] ?? [];
                const isRunning = s.lastRun?.status === "running";
                return (
                  <div
                    key={s.id}
                    className={`settings-mcp-item${s.enabled ? "" : " disabled"}`}
                  >
                    <div className="settings-mcp-head">
                      <span className="settings-mcp-name">{s.name}</span>
                      <div className="settings-mcp-badges">
                        <span className="pill">{wsName}</span>
                        {s.lastRun && (
                          <span className={runPillClass(s.lastRun.status)}>{s.lastRun.status}</span>
                        )}
                      </div>
                    </div>
                    <div className="settings-hint">
                      {describeCron(s.cron)} ·{" "}
                      {s.enabled ? `Next: ${formatDateTime(s.nextRunAt)}` : "Paused"}
                      {s.sessionId && (
                        <>
                          {" · "}Session: {sessionById.get(s.sessionId)?.title ?? s.sessionId}
                        </>
                      )}
                    </div>
                    <div className="settings-mcp-cmd" title={s.prompt}>
                      {s.prompt}
                    </div>
                    <div className="schedules-item-actions">
                      <button
                        type="button"
                        className="secondary-btn"
                        disabled={isRunning}
                        onClick={() => void handleRunNow(s)}
                      >
                        {isRunning ? "Running..." : "Run now"}
                      </button>
                      <button
                        type="button"
                        className="secondary-btn"
                        onClick={() => void handleToggleEnabled(s)}
                      >
                        {s.enabled ? "Pause" : "Resume"}
                      </button>
                      <button
                        type="button"
                        className="secondary-btn"
                        onClick={() => setExpandedId(isExpanded ? null : s.id)}
                      >
                        {isExpanded ? "Hide runs" : "Runs"}
                      </button>
                      <button type="button" className="secondary-btn" onClick={() => openEditForm(s)}>
                        Edit
                      </button>
                      {confirmDeleteId === s.id ? (
                        <button
                          type="button"
                          className="secondary-btn schedules-btn-danger"
                          onClick={() => void handleDelete(s)}
                        >
                          Confirm delete
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="secondary-btn"
                          onClick={() => setConfirmDeleteId(s.id)}
                        >
                          Delete
                        </button>
                      )}
                    </div>

                    {isExpanded && (
                      <div className="schedules-runs-list">
                        {runs.length === 0 ? (
                          <div className="settings-hint">No runs yet.</div>
                        ) : (
                          runs.map((run) => (
                            <div key={run.id} className="schedules-run-row">
                              <span className={runPillClass(run.status)}>{run.status}</span>
                              <span className="schedules-run-time">
                                {formatDateTime(run.startedAt)}
                              </span>
                              {run.error && (
                                <span className="schedules-run-error" title={run.error}>
                                  {run.error}
                                </span>
                              )}
                              {run.sessionId && (
                                <button
                                  type="button"
                                  className="secondary-btn schedules-run-open"
                                  onClick={() => {
                                    onOpenSession(run.sessionId!);
                                    onClose();
                                  }}
                                >
                                  Open session
                                </button>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {editing && (
          <div className="settings-footer">
            <button
              type="button"
              className="secondary-btn"
              onClick={() => {
                setEditing(null);
                setError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="primary-btn"
              disabled={saving || Boolean(cronError)}
              onClick={() => void handleSave()}
            >
              {saving ? "Saving..." : editing.id ? "Save changes" : "Create schedule"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
