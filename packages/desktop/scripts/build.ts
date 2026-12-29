import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { ensureIcons } from "./generate-icons";

ensureIcons();

const desktopDir = path.resolve(import.meta.dir, "..");
const uiDir = path.resolve(desktopDir, "../ui");
const distElectron = path.join(desktopDir, "dist/electron");
const distRenderer = path.join(desktopDir, "dist/renderer");

mkdirSync(distElectron, { recursive: true });
mkdirSync(distRenderer, { recursive: true });

const builds = await Promise.all([
  Bun.build({
    entrypoints: [
      path.join(desktopDir, "electron/main.ts"),
      path.join(desktopDir, "electron/preload.ts"),
    ],
    outdir: distElectron,
    naming: "[name].cjs",
    target: "node",
    format: "cjs",
    external: ["electron"],
    sourcemap: "inline",
  }),
  Bun.build({
    entrypoints: [path.join(desktopDir, "src/main.tsx")],
    outdir: distRenderer,
    target: "browser",
    format: "esm",
    splitting: true,
    sourcemap: "inline",
  }),
  Bun.build({
    entrypoints: [path.join(uiDir, "src/styles.css")],
    outdir: distRenderer,
    target: "browser",
  }),
]);

for (const res of builds) {
  if (!res.success) {
    for (const log of res.logs) console.error(log);
    process.exit(1);
  }
}

copyFileSync(path.join(desktopDir, "src/index.html"), path.join(distRenderer, "index.html"));
copyFileSync(path.resolve(desktopDir, "../../assets/lagrange-favicon.svg"), path.join(distRenderer, "favicon.svg"));
console.log("Built @lagrange/desktop cleanly.");

await import("../../web/scripts/build");
