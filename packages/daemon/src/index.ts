import { appendFileSync, existsSync, statSync, truncateSync } from "node:fs";
import path from "node:path";
import { getDataDir, getLanAddresses, loadConfig } from "./config";
import { startDaemonServer } from "./server";

const MAX_LOG_BYTES = 5 * 1024 * 1024;

const mock = process.argv.includes("--mock");
const lan = process.argv.includes("--lan");
const dataDir = getDataDir();
const logPath = path.join(dataDir, "daemon.log");

if (existsSync(logPath)) {
  try {
    if (statSync(logPath).size > MAX_LOG_BYTES) {
      truncateSync(logPath, 0);
    }
  } catch {
    // Ignore log rotation errors
  }
}

function logLine(level: "INFO" | "ERROR", message: string): void {
  const line = `[${new Date().toISOString()}] [${level}] [pid=${process.pid}] ${message}\n`;
  try {
    appendFileSync(logPath, line, "utf8");
  } catch {
    // Ignore write errors
  }
  if (level === "ERROR") {
    console.error(message);
  } else {
    console.log(message);
  }
}

process.on("uncaughtException", (err) => {
  logLine("ERROR", `uncaughtException: ${err.stack ?? err.message}`);
});

process.on("unhandledRejection", (reason) => {
  const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  logLine("ERROR", `unhandledRejection: ${detail}`);
});

process.on("exit", (code) => {
  logLine("INFO", `process exiting with code ${code}`);
});

const config = loadConfig(dataDir, { mock, lan });

const running = startDaemonServer({ dataDir, config });
logLine(
  "INFO",
  `Lagrange daemon listening on http://${running.info.host}:${running.info.port}${running.info.mock ? " [mock]" : ""}`,
);
if (running.info.host === "0.0.0.0" || running.info.host === "::") {
  const lanIps = getLanAddresses();
  if (lanIps.length > 0) {
    logLine("INFO", `LAN endpoints for mobile: ${lanIps.map((ip) => `http://${ip}:${running.info.port}`).join(", ")}`);
  }
}

const shutdown = (signal: string) => {
  logLine("INFO", `received ${signal}, shutting down`);
  running.stop();
  process.exit(0);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
