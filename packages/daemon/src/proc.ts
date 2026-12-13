import { spawn } from "node:child_process";
import os from "node:os";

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
      windowsHide: true,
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

export function cleanAgyConversation(agyPath: string, conversationId: string): void {
  if (!conversationId) {
    return;
  }
  try {
    const proc = spawn(agyPath, ["conversations", "clean", "--yes", conversationId], {
      cwd: os.homedir(),
      stdio: "ignore",
      windowsHide: true,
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
