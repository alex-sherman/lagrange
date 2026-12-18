import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

if (process.platform !== "win32") {
  console.error("install-windows-launcher.ts only supports Windows.");
  process.exit(1);
}

const repoRoot = path.resolve(import.meta.dir, "../../..");
const desktopDir = path.join(repoRoot, "packages/desktop");
const electronExe = path.join(desktopDir, "node_modules/electron/dist/electron.exe");
const iconPath = path.join(repoRoot, "assets/lagrange-icon.ico");
const alsoDesktop = process.argv.includes("--desktop");

if (!existsSync(electronExe)) {
  console.error(`Electron binary not found at ${electronExe}. Run "bun install" first.`);
  process.exit(1);
}

if (!existsSync(iconPath)) {
  const gen = spawnSync("bun", ["run", path.join(import.meta.dir, "generate-icons.ts")], {
    cwd: repoRoot,
    stdio: "inherit",
    windowsHide: true,
  });
  if (gen.status !== 0) {
    process.exit(gen.status ?? 1);
  }
}

const build = spawnSync("bun", ["run", path.join(import.meta.dir, "build.ts")], {
  cwd: repoRoot,
  stdio: "inherit",
  windowsHide: true,
});
if (build.status !== 0) {
  process.exit(build.status ?? 1);
}

const appData = process.env.APPDATA;
if (!appData) {
  console.error("APPDATA environment variable is not set.");
  process.exit(1);
}

const targets = [
  path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Lagrange.lnk"),
];
if (alsoDesktop && process.env.USERPROFILE) {
  targets.push(path.join(process.env.USERPROFILE, "Desktop", "Lagrange.lnk"));
}

const psScript = `
$cfg = [Console]::In.ReadToEnd() | ConvertFrom-Json
$wsh = New-Object -ComObject WScript.Shell
foreach ($lnkPath in $cfg.targets) {
  $dir = Split-Path -Parent $lnkPath
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $sc = $wsh.CreateShortcut($lnkPath)
  $sc.TargetPath = $cfg.targetPath
  $sc.Arguments = $cfg.arguments
  $sc.WorkingDirectory = $cfg.workingDirectory
  $sc.IconLocation = $cfg.iconLocation
  $sc.Description = "Lagrange — Antigravity Desktop Client"
  $sc.WindowStyle = 1
  $sc.Save()
  Write-Output "Created $lnkPath"
}
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ShellNotify {
  [DllImport("shell32.dll")]
  public static extern void SHChangeNotify(int wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);
}
"@
[ShellNotify]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
`;

const payload = JSON.stringify({
  targets,
  targetPath: electronExe,
  arguments: `"${desktopDir}"`,
  workingDirectory: repoRoot,
  iconLocation: `${iconPath},0`,
});

const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
  input: payload,
  encoding: "utf8",
  windowsHide: true,
});

if (res.stdout) {
  process.stdout.write(res.stdout);
}
if (res.stderr) {
  process.stderr.write(res.stderr);
}
if (res.status !== 0) {
  process.exit(res.status ?? 1);
}
