import { getDataDir, getLanAddresses, loadConfig } from "./config";
import { startDaemonServer } from "./server";

const mock = process.argv.includes("--mock");
const lan = process.argv.includes("--lan");
const dataDir = getDataDir();
const config = loadConfig(dataDir, { mock, lan });

const running = startDaemonServer({ dataDir, config });
console.log(
  `Lagrange daemon listening on http://${running.info.host}:${running.info.port}${running.info.mock ? " [mock]" : ""}`,
);
if (running.info.host === "0.0.0.0" || running.info.host === "::") {
  const lanIps = getLanAddresses();
  if (lanIps.length > 0) {
    console.log("LAN endpoints for mobile:");
    for (const ip of lanIps) {
      console.log(`  http://${ip}:${running.info.port}`);
    }
  }
}

const shutdown = () => {
  running.stop();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
