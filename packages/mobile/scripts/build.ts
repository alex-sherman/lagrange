import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const mobileDir = path.resolve(import.meta.dir, "..");
const uiDir = path.resolve(mobileDir, "../ui");
const distDir = path.join(mobileDir, "dist");

mkdirSync(distDir, { recursive: true });

const res = await Bun.build({
  entrypoints: [path.join(mobileDir, "src/main.tsx")],
  outdir: distDir,
  target: "browser",
  format: "esm",
  sourcemap: "inline",
});

if (!res.success) {
  for (const log of res.logs) console.error(log);
  process.exit(1);
}

copyFileSync(path.join(mobileDir, "src/index.html"), path.join(distDir, "index.html"));
copyFileSync(
  path.join(mobileDir, "src/manifest.webmanifest"),
  path.join(distDir, "manifest.webmanifest"),
);
copyFileSync(
  path.join(mobileDir, "android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png"),
  path.join(distDir, "apple-touch-icon.png"),
);
copyFileSync(path.join(uiDir, "src/styles.css"), path.join(distDir, "styles.css"));
console.log("Built @lagrange/mobile cleanly.");
