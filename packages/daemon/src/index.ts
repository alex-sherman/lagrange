import { DAEMON_RESTART_EXIT_CODE, isWildcardHost } from "@lagrange/shared";
import { getDataDir, getLanAddresses, loadConfig } from "./config";
import { initLogger, logLine } from "./logger";
import { ensureHiddenWindowsConsole } from "./proc";
import { startDiscordBridge } from "./discord-bridge";
import { startDaemonServer } from "./server";
import { startSlackBridge } from "./slack-bridge";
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

const config = loadConfig(dataDir, { mock, lan });

let slackBridge: ReturnType<typeof startSlackBridge> | null = null;
let discordBridge: ReturnType<typeof startDiscordBridge> | null = null;

const running = startDaemonServer({
  dataDir,
  config,
  onRequestRestart: () => {
    logLine("INFO", `Restarting daemon (exit code ${DAEMON_RESTART_EXIT_CODE})`);
    discordBridge?.stop();
    slackBridge?.stop();
    running.stop();
    process.exit(DAEMON_RESTART_EXIT_CODE);
  },
});
logLine(
  "INFO",
  `Lagrange daemon listening on http://${running.info.host}:${running.info.port}${running.info.mock ? " [mock]" : ""}`,
);
if (isWildcardHost(running.info.host)) {
  const lanIps = getLanAddresses();
  if (lanIps.length > 0) {
    logLine("INFO", `LAN endpoints for mobile: ${lanIps.map((ip) => `http://${ip}:${running.info.port}`).join(", ")}`);
  }
}

slackBridge = config.slack?.enabled
  ? startSlackBridge({
      daemonUrl: `http://127.0.0.1:${running.info.port}`,
      daemonToken: running.info.token,
      dataDir,
      config: config.slack,
      log: logLine,
    })
  : null;
if (slackBridge) {
  running.registerChatBridge(slackBridge);
}

discordBridge = config.discord?.enabled
  ? startDiscordBridge({
      daemonUrl: `http://127.0.0.1:${running.info.port}`,
      daemonToken: running.info.token,
      dataDir,
      config: config.discord,
      log: logLine,
    })
  : null;
if (discordBridge) {
  running.registerChatBridge(discordBridge);
}

const shutdown = (signal: string) => {
  logLine("INFO", `received ${signal}, shutting down`);
  discordBridge?.stop();
  slackBridge?.stop();
  running.stop();
  process.exit(0);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
