import { getDataDir, loadConfig } from "./config";
import { startDaemonServer } from "./server";

const mock = process.argv.includes("--mock");
const dataDir = getDataDir();
const config = loadConfig(dataDir, { mock });

const running = startDaemonServer({ dataDir, config });
console.log(
  `Lagrange daemon listening on http://${running.info.host}:${running.info.port}${running.info.mock ? " [mock]" : ""}`,
);

const shutdown = () => {
  running.stop();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
