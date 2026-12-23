import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { ensureIcons } from "../../desktop/scripts/generate-icons";

ensureIcons();

const mobileDir = path.resolve(import.meta.dir, "..");
const uiDir = path.resolve(mobileDir, "../ui");
const distDir = path.join(mobileDir, "dist");

mkdirSync(distDir, { recursive: true });

const builds = await Promise.all([
  Bun.build({
    entrypoints: [path.join(mobileDir, "src/main.tsx")],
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

copyFileSync(path.join(mobileDir, "src/index.html"), path.join(distDir, "index.html"));
copyFileSync(
  path.resolve(mobileDir, "../../assets/lagrange-favicon.svg"),
  path.join(distDir, "favicon.svg"),
);
copyFileSync(
  path.resolve(mobileDir, "../../assets/lagrange-icon.ico"),
  path.join(distDir, "favicon.ico"),
);
copyFileSync(
  path.join(mobileDir, "src/manifest.webmanifest"),
  path.join(distDir, "manifest.webmanifest"),
);
copyFileSync(
  path.join(mobileDir, "android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png"),
  path.join(distDir, "apple-touch-icon.png"),
);
console.log("Built @lagrange/mobile cleanly.");
