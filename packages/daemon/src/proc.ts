import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

let hiddenConsoleActive = false;

/**
 * When the headless daemon owns a hidden Win32 console, child processes should inherit it
 * (windowsHide: false) so grandchildren spawned by git/jj/agy also inherit the hidden console
 * instead of allocating visible conhost.exe windows.
 */
export function shouldHideChildWindow(): boolean {
  return !hiddenConsoleActive;
}

export function ensureHiddenWindowsConsole(): boolean {
  if (process.platform !== "win32" || hiddenConsoleActive) {
    return hiddenConsoleActive;
  }
  try {
    const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
    const kernel32 = dlopen("kernel32.dll", {
      GetConsoleWindow: { args: [], returns: FFIType.ptr },
      AllocConsole: { args: [], returns: FFIType.bool },
    });
    const user32 = dlopen("user32.dll", {
      IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.bool },
      ShowWindow: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.bool },
    });
    try {
      const existing = kernel32.symbols.GetConsoleWindow();
      if (existing) {
        if (!user32.symbols.IsWindowVisible(existing)) {
          hiddenConsoleActive = true;
        }
      } else if (kernel32.symbols.AllocConsole()) {
        const hwnd = kernel32.symbols.GetConsoleWindow();
        if (hwnd) {
          user32.symbols.ShowWindow(hwnd, 0); // SW_HIDE
          hiddenConsoleActive = true;
        }
      }
    } finally {
      kernel32.close();
      user32.close();
    }
  } catch {
    // Best-effort only
  }
  return hiddenConsoleActive;
}

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  notFound?: boolean;
}

export interface RunProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
  label?: string;
}

export function runProcess(
  bin: string,
  args: string[],
  options: RunProcessOptions = {},
): Promise<ProcessResult> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  return new Promise((resolve) => {
    const proc = spawn(bin, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: shouldHideChildWindow(),
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const finish = (res: ProcessResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // Ignore kill error
      }
      finish({
        code: -1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: `${options.label ?? bin} command timed out`,
        timedOut: true,
      });
    }, timeoutMs);

    proc.stdout?.on("data", (d: Buffer) => outChunks.push(d));
    proc.stderr?.on("data", (d: Buffer) => errChunks.push(d));
    proc.on("error", (err: NodeJS.ErrnoException) => {
      finish({ code: -1, stdout: "", stderr: err.message, notFound: err.code === "ENOENT" });
    });
    proc.on("close", (code) => {
      finish({
        code: code ?? -1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });

    if (options.stdin !== undefined && proc.stdin) {
      try {
        proc.stdin.end(options.stdin);
      } catch {
        finish({ code: -1, stdout: "", stderr: "Failed to write stdin" });
      }
    }
  });
}

export interface ProcessBufferResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  timedOut?: boolean;
  tooLarge?: boolean;
  notFound?: boolean;
}

export function runProcessBuffer(
  bin: string,
  args: string[],
  options: RunProcessOptions & { maxBytes?: number } = {},
): Promise<ProcessBufferResult> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxBytes = options.maxBytes ?? 15 * 1024 * 1024;
  return new Promise((resolve) => {
    const proc = spawn(bin, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: shouldHideChildWindow(),
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let settled = false;

    const finish = (res: ProcessBufferResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // Ignore kill error
      }
      finish({
        code: -1,
        stdout: Buffer.alloc(0),
        stderr: `${options.label ?? bin} command timed out`,
        timedOut: true,
      });
    }, timeoutMs);

    proc.stdout?.on("data", (d: Buffer) => {
      outBytes += d.length;
      if (outBytes > maxBytes) {
        try {
          proc.kill();
        } catch {
          // Ignore kill error
        }
        finish({
          code: -1,
          stdout: Buffer.alloc(0),
          stderr: "Output exceeds size limit",
          tooLarge: true,
        });
        return;
      }
      outChunks.push(d);
    });
    proc.stderr?.on("data", (d: Buffer) => errChunks.push(d));
    proc.on("error", (err: NodeJS.ErrnoException) => {
      finish({
        code: -1,
        stdout: Buffer.alloc(0),
        stderr: err.message,
        notFound: err.code === "ENOENT",
      });
    });
    proc.on("close", (code) => {
      finish({
        code: code ?? -1,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });

    if (options.stdin !== undefined && proc.stdin) {
      try {
        proc.stdin.end(options.stdin);
      } catch {
        finish({ code: -1, stdout: Buffer.alloc(0), stderr: "Failed to write stdin" });
      }
    }
  });
}

export interface SpawnDetachedOptions {
  cwd?: string;
  env?: Record<string, string>;
  hideWindow?: boolean;
}

export interface SpawnDetachedResult {
  pid: number;
  command: string;
  args: string[];
  cwd: string;
}

function quoteWinArg(arg: string): string {
  if (arg.length === 0) {
    return '""';
  }
  if (!/[\s"]/.test(arg)) {
    return arg;
  }
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

const WIN_DETACHED_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$cfg = [Console]::In.ReadToEnd() | ConvertFrom-Json",
  "$p = @{ FilePath = $cfg.command; WorkingDirectory = $cfg.cwd; WindowStyle = $cfg.windowStyle; PassThru = $true }",
  "if ($cfg.argsLine) { $p.ArgumentList = $cfg.argsLine }",
  "$proc = Start-Process @p",
  "Write-Output $proc.Id",
].join("; ");

export async function spawnDetachedProcess(
  command: string,
  args: string[] = [],
  options: SpawnDetachedOptions = {},
): Promise<SpawnDetachedResult> {
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  if (!existsSync(cwd)) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }
  const env = options.env ? { ...process.env, ...options.env } : process.env;

  if (process.platform === "win32") {
    // On Windows, node:child_process.spawn inherits Bun.serve's listening socket handle into
    // detached children, blocking daemon restart on port 4555 while the child is alive.
    // PowerShell Start-Process uses ShellExecuteEx (bInheritHandles=FALSE), so the launched
    // process inherits zero sockets or file descriptors from the daemon.
    const payload = JSON.stringify({
      command,
      argsLine: args.map(quoteWinArg).join(" "),
      cwd,
      windowStyle: options.hideWindow ? "Hidden" : "Normal",
    });
    const res = await runProcess(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", WIN_DETACHED_PS_SCRIPT],
      { env, stdin: payload, timeoutMs: 10_000, label: "spawn-detached" },
    );
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `Failed to spawn ${command} (exit ${res.code})`);
    }
    const pid = Number(res.stdout.trim().split(/\r?\n/).pop());
    return { pid: Number.isFinite(pid) ? pid : 0, command, args, cwd };
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const proc = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: "ignore",
    });
    proc.once("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    });
    proc.once("spawn", () => {
      if (settled) {
        return;
      }
      settled = true;
      proc.unref();
      resolve({ pid: proc.pid ?? 0, command, args, cwd });
    });
  });
}

export function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Process may already have exited
  }
}

export function cleanAgyConversation(agyPath: string, conversationId: string): void {
  if (!conversationId) {
    return;
  }
  try {
    const proc = spawn(agyPath, ["conversations", "clean", "--yes", conversationId], {
      cwd: os.homedir(),
      stdio: "ignore",
      windowsHide: shouldHideChildWindow(),
    });
    proc.unref();
  } catch {
    // Ignore cleanup errors
  }
}

export function attachLineReader(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
): { flush: () => void } {
  let buf = "";
  const drain = (flushRemaining: boolean) => {
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        onLine(line);
      }
      nl = buf.indexOf("\n");
    }
    if (flushRemaining) {
      const tail = buf.trim();
      buf = "";
      if (tail) {
        onLine(tail);
      }
    }
  };

  stream.on("data", (chunk: Buffer | string) => {
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    drain(false);
  });

  return { flush: () => drain(true) };
}
