import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProjectAction, ProjectActionRun, Workspace, WsServerMessage } from "@lagrange/shared";
import { killProcessTree, shouldHideChildWindow } from "./proc";

export const PROJECT_ACTIONS_FILENAME = ".lagrange.json";
const MAX_OUTPUT_BYTES = 64 * 1024;

interface ActiveActionProc {
  wrapper: ChildProcess;
  childPid: number | null;
}

const runsByKey = new Map<string, ProjectActionRun>();
const activeProcs = new Map<string, ActiveActionProc>();

export function stopAllProjectActions(): void {
  for (const active of activeProcs.values()) {
    killProcessTree(active.childPid ?? undefined);
    killProcessTree(active.wrapper.pid);
  }
  activeProcs.clear();
}

const WIN_ACTION_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$cfg = [Console]::In.ReadToEnd() | ConvertFrom-Json",
  "$argLine = \"/d /c `\"`\"$($cfg.scriptPath)`\" > `\"$($cfg.logPath)`\" 2>&1`\"\"",
  "$p = Start-Process -FilePath 'cmd.exe' -ArgumentList $argLine -WorkingDirectory $cfg.cwd -WindowStyle Hidden -PassThru",
  "Write-Output $p.Id",
  "$p.WaitForExit()",
  "exit $p.ExitCode",
].join("; ");

function removeFileQuietly(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors
  }
}

function readTailOutput(filePath: string): string {
  try {
    const buf = readFileSync(filePath);
    if (buf.length <= MAX_OUTPUT_BYTES) {
      return buf.toString("utf8");
    }
    return buf.subarray(buf.length - MAX_OUTPUT_BYTES).toString("utf8");
  } catch {
    return "";
  }
}

function runKey(workspaceId: string, actionId: string): string {
  return `${workspaceId}:${actionId}`;
}

function appendOutput(existing: string, chunk: Buffer): string {
  const combined = existing + chunk.toString("utf8");
  if (combined.length <= MAX_OUTPUT_BYTES) {
    return combined;
  }
  return combined.slice(combined.length - MAX_OUTPUT_BYTES);
}

export function readProjectActions(workspacePath: string): ProjectAction[] {
  const filePath = path.join(path.resolve(workspacePath), PROJECT_ACTIONS_FILENAME);
  if (!existsSync(filePath)) {
    return [];
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return [];
  }
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { actions?: unknown }).actions)) {
    return [];
  }
  const seen = new Set<string>();
  const actions: ProjectAction[] = [];
  for (const item of (raw as { actions: unknown[] }).actions) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    const command = typeof obj.command === "string" ? obj.command.trim() : "";
    if (!id || !label || !command || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const action: ProjectAction = { id, label, command };
    if (typeof obj.cwd === "string" && obj.cwd.trim()) {
      action.cwd = obj.cwd.trim();
    }
    if (obj.confirm === true) {
      action.confirm = true;
    }
    if (obj.desktopOnly === true) {
      action.desktopOnly = true;
    }
    actions.push(action);
  }
  return actions;
}

export function listProjectActionRuns(workspaceId: string): ProjectActionRun[] {
  const prefix = `${workspaceId}:`;
  const runs: ProjectActionRun[] = [];
  for (const [key, run] of runsByKey) {
    if (key.startsWith(prefix)) {
      runs.push(run);
    }
  }
  return runs;
}

export function resolveActionRoot(workspacePath: string, sessionCwd?: string | null): string {
  if (sessionCwd && existsSync(path.join(path.resolve(sessionCwd), PROJECT_ACTIONS_FILENAME))) {
    return path.resolve(sessionCwd);
  }
  return path.resolve(workspacePath);
}

export function runProjectAction(
  workspace: Workspace,
  actionId: string,
  broadcast: (msg: WsServerMessage) => void,
  sessionCwd?: string | null,
):
  | { ok: true; run: ProjectActionRun }
  | { ok: false; status: number; error: string } {
  const actionRoot = resolveActionRoot(workspace.path, sessionCwd);
  const actions = readProjectActions(actionRoot);
  const action = actions.find((a) => a.id === actionId);
  if (!action) {
    return { ok: false, status: 404, error: `Action "${actionId}" not found` };
  }

  const key = runKey(workspace.id, action.id);
  const existing = runsByKey.get(key);
  if (existing?.status === "running") {
    return { ok: false, status: 409, error: `Action "${action.label}" is already running` };
  }

  const absRoot = sessionCwd ? path.resolve(sessionCwd) : path.resolve(workspace.path);
  const cwd = action.cwd ? path.resolve(absRoot, action.cwd) : absRoot;
  const rel = path.relative(absRoot, cwd);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, status: 403, error: "Action cwd escapes workspace root" };
  }

  const run: ProjectActionRun = {
    id: randomUUID(),
    workspaceId: workspace.id,
    actionId: action.id,
    label: action.label,
    status: "running",
    exitCode: null,
    startedAt: Date.now(),
    finishedAt: null,
    output: "",
  };
  runsByKey.set(key, run);
  broadcast({ type: "project_action_updated", run: { ...run } });

  const isWin = process.platform === "win32";
  const scriptPath = isWin ? path.join(os.tmpdir(), `lagrange-action-${run.id}.cmd`) : null;
  const logPath = isWin ? path.join(os.tmpdir(), `lagrange-action-${run.id}.log`) : null;

  let proc: ChildProcess;
  if (isWin && scriptPath && logPath) {
    // Write a temp .cmd and launch it via PowerShell Start-Process (ShellExecuteEx,
    // bInheritHandles=FALSE) so no project action or background grandchild (Gradle,
    // adb server, etc.) inherits Bun.serve's listening socket or pipes.
    writeFileSync(scriptPath, `@echo off\r\n${action.command}\r\n`, "utf8");
    proc = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", WIN_ACTION_PS_SCRIPT],
      {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: shouldHideChildWindow(),
      },
    );
    const payload = JSON.stringify({ scriptPath, logPath, cwd });
    try {
      proc.stdin?.end(payload);
    } catch {
      // Wrapper error listener will handle exit
    }
  } else {
    proc = spawn(action.command, {
      cwd,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: shouldHideChildWindow(),
    });
  }

  const active: ActiveActionProc = { wrapper: proc, childPid: null };
  activeProcs.set(key, active);

  let settled = false;
  const finish = (code: number | null, errText?: string) => {
    if (settled) {
      return;
    }
    settled = true;
    if (activeProcs.get(key) === active) {
      activeProcs.delete(key);
    }
    if (logPath) {
      const logOut = readTailOutput(logPath);
      if (logOut) {
        run.output = appendOutput(run.output, Buffer.from(logOut, "utf8"));
      }
      removeFileQuietly(logPath);
    }
    if (scriptPath) {
      removeFileQuietly(scriptPath);
    }
    if (errText) {
      run.output = appendOutput(run.output, Buffer.from(`\n${errText}\n`, "utf8"));
    }
    run.exitCode = code;
    run.status = code === 0 ? "succeeded" : "failed";
    run.finishedAt = Date.now();
    broadcast({ type: "project_action_updated", run: { ...run } });
  };

  if (isWin) {
    let pidBuf = "";
    proc.stdout?.on("data", (d: Buffer) => {
      if (active.childPid !== null) {
        return;
      }
      pidBuf += d.toString("utf8");
      const parsed = Number(pidBuf.trim().split(/\r?\n/)[0]);
      if (Number.isInteger(parsed) && parsed > 0) {
        active.childPid = parsed;
      }
    });
    proc.stderr?.on("data", (d: Buffer) => {
      run.output = appendOutput(run.output, d);
    });
  } else {
    proc.stdout?.on("data", (d: Buffer) => {
      run.output = appendOutput(run.output, d);
    });
    proc.stderr?.on("data", (d: Buffer) => {
      run.output = appendOutput(run.output, d);
    });
  }
  proc.on("error", (err) => {
    finish(-1, err.message);
  });
  proc.on("close", (code) => {
    finish(code ?? -1);
  });

  return { ok: true, run: { ...run } };
}
