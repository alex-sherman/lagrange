import { appendFileSync, existsSync, statSync, truncateSync } from "node:fs";
import path from "node:path";

const MAX_LOG_BYTES = 5 * 1024 * 1024;

let logPath: string | null = null;

export function initLogger(dataDir: string): void {
  logPath = path.join(dataDir, "daemon.log");
  if (existsSync(logPath)) {
    try {
      if (statSync(logPath).size > MAX_LOG_BYTES) {
        truncateSync(logPath, 0);
      }
    } catch {
      // Ignore log rotation errors
    }
  }
}

export function logLine(level: "INFO" | "WARN" | "ERROR", message: string): void {
  if (!logPath) {
    return;
  }
  const line = `[${new Date().toISOString()}] [${level}] [pid=${process.pid}] ${message}\n`;
  try {
    appendFileSync(logPath, line, "utf8");
  } catch {
    // Ignore write errors
  }
  if (level === "ERROR" || level === "WARN") {
    console.error(message);
  } else {
    console.log(message);
  }
}
