import { getDataDir, getLanAddresses, loadConfig } from "./config";
import { initLogger, logLine } from "./logger";
import { startDaemonServer } from "./server";

const mock = process.argv.includes("--mock");
const lan = process.argv.includes("--lan");
const dataDir = getDataDir();
initLogger(dataDir);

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
