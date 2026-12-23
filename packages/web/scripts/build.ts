import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { ensureIcons } from "../../desktop/scripts/generate-icons";

ensureIcons();

const webDir = path.resolve(import.meta.dir, "..");
const uiDir = path.resolve(webDir, "../ui");
const distDir = path.join(webDir, "dist");

mkdirSync(distDir, { recursive: true });

const builds = await Promise.all([
  Bun.build({
    entrypoints: [path.join(webDir, "src/main.tsx")],
    outdir: distDir,
    target: "browser",
    format: "esm",
    splitting: true,
    sourcemap: "inline",
  }),
  Bun.build({
    entrypoints: [path.join(uiDir, "src/styles.css")],
    outdir: distDir,
    target: "browser",
  }),
]);

for (const res of builds) {
  if (!res.success) {
    for (const log of res.logs) console.error(log);
    process.exit(1);
  }
}

copyFileSync(path.join(webDir, "src/index.html"), path.join(distDir, "index.html"));
copyFileSync(
  path.resolve(webDir, "../../assets/lagrange-favicon.svg"),
  path.join(distDir, "favicon.svg"),
);
copyFileSync(
  path.resolve(webDir, "../../assets/lagrange-icon.ico"),
  path.join(distDir, "favicon.ico"),
);
console.log("Built @lagrange/web cleanly.");
