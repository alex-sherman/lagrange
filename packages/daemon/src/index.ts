import { DAEMON_RESTART_EXIT_CODE } from "@lagrange/shared";
import { getDataDir, loadConfig } from "./config";
import { initLogger, logLine } from "./logger";
import { ensureHiddenWindowsConsole } from "./proc";
import type { RemoteBridgeHandle, RemoteModule } from "./remote-types";
import { startDaemonServer } from "./server";
import { errorDetail } from "./utils";

const mock = process.argv.includes("--mock");
const lan = process.argv.includes("--lan");
const dataDir = getDataDir();
ensureHiddenWindowsConsole();
initLogger(dataDir);

process.on("uncaughtException", (err) => {
  logLine("ERROR", `uncaughtException: ${err.stack ?? err.message}`);
});

process.on("unhandledRejection", (reason) => {
  logLine("ERROR", `unhandledRejection: ${errorDetail(reason)}`);
});

process.on("exit", (code) => {
  logLine("INFO", `process exiting with code ${code}`);
});

const remoteModulePath = "./remote/index.ts";
const remote = (await import(remoteModulePath).catch(() => null)) as RemoteModule | null;

let config = loadConfig(dataDir, { mock });
if (remote) {
  config = remote.resolveNetworkConfig(dataDir, config, { lan });
}

let bridges: RemoteBridgeHandle | null = null;

const running = startDaemonServer({
  dataDir,
  config,
  remote: remote ?? undefined,
  onRequestRestart: () => {
    logLine("INFO", `Restarting daemon (exit code ${DAEMON_RESTART_EXIT_CODE})`);
    bridges?.stop();
    running.stop();
    process.exit(DAEMON_RESTART_EXIT_CODE);
  },
});

logLine(
  "INFO",
  `Lagrange daemon listening on http://${running.info.host}:${running.info.port}${running.info.mock ? " [mock]" : ""}`,
);
remote?.logStartupInfo(running.info.host, running.info.port, logLine);

if (running.remote) {
  bridges = running.remote.startBridges({
    daemonUrl: `http://127.0.0.1:${running.info.port}`,
    daemonToken: running.info.token,
    log: logLine,
  });
}

const shutdown = (signal: string) => {
  logLine("INFO", `received ${signal}, shutting down`);
  bridges?.stop();
  running.stop();
  process.exit(0);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
