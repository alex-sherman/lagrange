import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DaemonInfo } from "@lagrange/shared";
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from "electron";

function getDataDir(): string {
  return process.env.LAGRANGE_DATA_DIR || path.join(os.homedir(), ".lagrange");
}

function readDaemonInfo(): DaemonInfo | null {
  const p = path.join(getDataDir(), "daemon.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as DaemonInfo;
  } catch {
    return null;
  }
}

async function isDaemonAlive(info: DaemonInfo | null): Promise<boolean> {
  if (!info) return false;
  const host = info.host === "0.0.0.0" || info.host === "::" ? "127.0.0.1" : info.host;
  try {
    const res = await fetch(`http://${host}:${info.port}/health`, {
      signal: AbortSignal.timeout(800),
    });
    return res.ok;
  } catch {
    return false;
  }
}

let ownedDaemonChild: ChildProcess | null = null;

function stopOwnedDaemon(): void {
  const child = ownedDaemonChild;
  ownedDaemonChild = null;
  if (!child || child.killed) {
    return;
  }
  try {
    child.kill();
  } catch {
    // Ignore kill errors on shutdown
  }
}

async function ensureDaemon(): Promise<DaemonInfo> {
  const existing = readDaemonInfo();
  if (await isDaemonAlive(existing)) {
    return existing!;
  }

  // Spawn Bun daemon as a child of the Electron app so it exits when Electron quits.
  const desktopDir = app.getAppPath();
  const repoRoot = path.resolve(desktopDir, "../..");
  const daemonEntry = path.join(repoRoot, "packages/daemon/src/index.ts");
  const args = ["run", daemonEntry];
  if (process.env.LAGRANGE_MOCK === "1") {
    args.push("--mock");
  }

  const dataDir = getDataDir();
  mkdirSync(dataDir, { recursive: true });
  const logFd = openSync(path.join(dataDir, "daemon.log"), "a");
  const child = spawn("bun", args, {
    cwd: repoRoot,
    detached: false,
    stdio: ["ignore", logFd, logFd],
    windowsHide: true,
  });
  closeSync(logFd);
  ownedDaemonChild = child;
  child.once("exit", () => {
    if (ownedDaemonChild === child) {
      ownedDaemonChild = null;
    }
  });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    const info = readDaemonInfo();
    if (await isDaemonAlive(info)) {
      return info!;
    }
  }

  stopOwnedDaemon();
  throw new Error("Timed out waiting for Lagrange daemon to start.");
}

let mainWindow: BrowserWindow | null = null;
let cachedDaemonInfo: DaemonInfo | null = null;

async function createWindow() {
  cachedDaemonInfo = await ensureDaemon();

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 620,
    title: "Lagrange",
    frame: false,
    backgroundColor: "#1b1d1e",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(app.getAppPath(), "dist/electron/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Prevent Chromium Ctrl+R reload from intercepting Review view's refresh hotkey.
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (
      input.type === "keyDown" &&
      (input.control || input.meta) &&
      !input.alt &&
      !input.shift &&
      input.key.toLowerCase() === "r"
    ) {
      event.preventDefault();
    }
  });

  await mainWindow.loadFile(path.join(app.getAppPath(), "dist/renderer/index.html"));
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

ipcMain.handle("lagrange:getDaemonInfo", async () => {
  if (!(await isDaemonAlive(cachedDaemonInfo))) {
    cachedDaemonInfo = await ensureDaemon();
  }
  return cachedDaemonInfo;
});

ipcMain.handle("lagrange:pickWorkspaceFolder", async () => {
  if (!mainWindow) return null;
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory"],
    title: "Add Workspace Folder to Lagrange",
  });
  return res.canceled ? null : (res.filePaths[0] ?? null);
});

ipcMain.handle("lagrange:openInEditor", async (_ev, absPath: string, line?: number) => {
  const target = line && line > 0 ? `${absPath}:${line}` : absPath;
  try {
    const child = spawn("code", ["-g", target], {
      detached: true,
      stdio: "ignore",
      shell: true,
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch {
    await shell.openPath(absPath);
    return true;
  }
});

ipcMain.handle("lagrange:openFolder", async (_ev, absPath: string) => {
  const err = await shell.openPath(absPath);
  return err === "";
});

ipcMain.handle("lagrange:copyText", (_ev, text: string) => {
  clipboard.writeText(text);
  return true;
});

ipcMain.handle("lagrange:windowMinimize", () => {
  mainWindow?.minimize();
});

ipcMain.handle("lagrange:windowToggleMaximize", () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});

ipcMain.handle("lagrange:windowClose", () => {
  mainWindow?.close();
});

app.whenReady().then(() => {
  void createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on("before-quit", () => {
  stopOwnedDaemon();
});

app.on("window-all-closed", () => {
  stopOwnedDaemon();
  if (process.platform !== "darwin") {
    app.quit();
  }
});
