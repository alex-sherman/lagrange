import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";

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
  path.resolve(webDir, "../../assets/lagrange-logo.svg"),
  path.join(distDir, "favicon.svg"),
);
console.log("Built @lagrange/web cleanly.");
