import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DAEMON_RESTART_EXIT_CODE, toLoopbackHost, type DaemonInfo } from "@lagrange/shared";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, shell } from "electron";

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
  const host = toLoopbackHost(info.host);
  try {
    const res = await fetch(`http://${host}:${info.port}/health`, {
      signal: AbortSignal.timeout(800),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function listActiveSessionTitles(info: DaemonInfo | null): Promise<string[]> {
  if (!info) {
    return [];
  }
  const host = toLoopbackHost(info.host);
  try {
    const res = await fetch(`http://${host}:${info.port}/sessions`, {
      headers: { Authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) {
      return [];
    }
    const data = (await res.json()) as {
      sessions?: Array<{ title?: string; status?: string }>;
    };
    return (data.sessions ?? [])
      .filter((s) => s.status === "running" || s.status === "needs_approval")
      .map((s) => s.title || "Untitled conversation");
  } catch {
    return [];
  }
}

let ownedDaemonChild: ChildProcess | null = null;
let isQuitting = false;
let isManualRestart = false;
let pendingOpenUrl: string | null = null;

function findLagrangeUrlArg(argv: string[]): string | null {
  for (const arg of argv) {
    if (/^lagrange:\/\//i.test(arg.trim())) {
      return arg.trim();
    }
  }
  return null;
}

function focusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function dispatchOpenUrl(url: string): void {
  const trimmed = url.trim();
  if (!/^lagrange:\/\//i.test(trimmed)) {
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
    focusMainWindow();
    mainWindow.webContents.send("lagrange:openUrl", trimmed);
    return;
  }
  pendingOpenUrl = trimmed;
}

pendingOpenUrl = findLagrangeUrlArg(process.argv);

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

async function rebuildDesktop(): Promise<{ ok: boolean; error?: string }> {
  const repoRoot = path.resolve(app.getAppPath(), "../..");
  const buildScript = path.join(repoRoot, "packages/desktop/scripts/build.ts");
  if (!existsSync(buildScript)) {
    return { ok: true };
  }
  return new Promise((resolve) => {
    const child = spawn("bun", ["run", buildScript], {
      cwd: repoRoot,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.once("error", (err) => resolve({ ok: false, error: err.message }));
    child.once("exit", (code) => {
      if (code === 0) {
        resolve({ ok: true });
      } else {
        resolve({
          ok: false,
          error: stderr.trim() || `Desktop build exited with code ${code ?? "unknown"}.`,
        });
      }
    });
  });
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
  const args = ["run", daemonEntry, "--lan"];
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
  child.once("exit", (code) => {
    if (ownedDaemonChild === child) {
      ownedDaemonChild = null;
    }
    if (code === DAEMON_RESTART_EXIT_CODE && !isQuitting && !isManualRestart) {
      cachedDaemonInfo = null;
      void rebuildDesktop()
        .then(() => ensureDaemon())
        .then((nextInfo) => {
          cachedDaemonInfo = nextInfo;
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.reloadIgnoringCache();
          }
        })
        .catch(() => {
          // Next getDaemonInfo IPC will retry
        });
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

async function restartDaemon(): Promise<boolean> {
  const currentInfo = cachedDaemonInfo ?? readDaemonInfo();
  const activeTitles = await listActiveSessionTitles(currentInfo);
  if (activeTitles.length > 0 && mainWindow) {
    const preview = activeTitles.slice(0, 5).map((t) => `• ${t}`).join("\n");
    const extra = activeTitles.length > 5 ? `\n• …and ${activeTitles.length - 5} more` : "";
    const plural = activeTitles.length === 1 ? "conversation is" : "conversations are";
    const res = await dialog.showMessageBox(mainWindow, {
      type: "warning",
      title: "Active conversations running",
      message: `${activeTitles.length} ${plural} still active.`,
      detail: `${preview}${extra}\n\nRestarting the daemon will interrupt active turns.`,
      buttons: ["Cancel", "Restart Daemon"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (res.response !== 1) {
      return false;
    }
  }

  const build = await rebuildDesktop();
  if (!build.ok) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      await dialog.showMessageBox(mainWindow, {
        type: "error",
        title: "Desktop rebuild failed",
        message: "Failed to rebuild desktop app before restarting the daemon.",
        detail: build.error,
        buttons: ["OK"],
        noLink: true,
      });
    }
    return false;
  }

  isManualRestart = true;
  try {
    const owned = ownedDaemonChild;
    if (owned && !owned.killed) {
      const exited = new Promise<void>((resolve) => owned.once("exit", () => resolve()));
      stopOwnedDaemon();
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 3000))]);
    } else if (currentInfo?.pid) {
      try {
        process.kill(currentInfo.pid);
      } catch {
        // Process may already be gone
      }
    }

    // Wait until the old daemon stops responding on /health before spawning a fresh one
    const stopDeadline = Date.now() + 3000;
    while (Date.now() < stopDeadline && (await isDaemonAlive(currentInfo))) {
      await new Promise((r) => setTimeout(r, 100));
    }

    cachedDaemonInfo = null;
    cachedDaemonInfo = await ensureDaemon();
    return true;
  } finally {
    isManualRestart = false;
  }
}

let mainWindow: BrowserWindow | null = null;
let cachedDaemonInfo: DaemonInfo | null = null;

async function createWindow() {
  cachedDaemonInfo = await ensureDaemon();

  const repoRoot = path.resolve(app.getAppPath(), "../..");
  const iconFile = process.platform === "win32" ? "lagrange-icon.ico" : "lagrange-icon.png";
  const iconPath = path.join(repoRoot, "assets", iconFile);

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 620,
    title: "Lagrange",
    icon: existsSync(iconPath) ? iconPath : undefined,
    frame: false,
    backgroundColor: "#1b1d1e",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(app.getAppPath(), "dist/electron/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (process.platform === "win32") {
    mainWindow.setAppDetails({
      appId: "io.asherman.lagrange",
      appIconPath: existsSync(iconPath) ? iconPath : undefined,
      appIconIndex: 0,
      relaunchCommand: `"${process.execPath}" "${app.getAppPath()}"`,
      relaunchDisplayName: "Lagrange",
    });
  }

  // Bind Ctrl+Shift+R to hard-reload the renderer UI without restarting the daemon,
  // leaving Ctrl+R free for the renderer's Rename Conversation shortcut.
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (
      input.type === "keyDown" &&
      (input.control || input.meta) &&
      !input.alt &&
      input.shift &&
      input.key.toLowerCase() === "r"
    ) {
      event.preventDefault();
      mainWindow?.webContents.reloadIgnoringCache();
    }
  });

  const rendererHtmlPath = path.join(app.getAppPath(), "dist/renderer/index.html");
  const normalizedRendererPath = rendererHtmlPath.replace(/\\/g, "/").toLowerCase();

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalOrFileUrl(url);
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    const parsedFile = parseFileUrl(url);
    if (parsedFile && parsedFile.filePath.replace(/\\/g, "/").toLowerCase() === normalizedRendererPath) {
      return;
    }
    event.preventDefault();
    void openExternalOrFileUrl(url);
  });

  await mainWindow.loadFile(rendererHtmlPath);

  let allowClose = false;
  let confirmingClose = false;
  mainWindow.on("close", (event) => {
    if (allowClose || !mainWindow) {
      return;
    }
    event.preventDefault();
    if (confirmingClose) {
      return;
    }
    confirmingClose = true;
    const win = mainWindow;
    void (async () => {
      try {
        const activeTitles = await listActiveSessionTitles(cachedDaemonInfo ?? readDaemonInfo());
        if (activeTitles.length === 0) {
          allowClose = true;
          win.close();
          return;
        }
        const preview = activeTitles.slice(0, 5).map((t) => `• ${t}`);
        if (activeTitles.length > 5) {
          preview.push(`• ...and ${activeTitles.length - 5} more`);
        }
        const plural = activeTitles.length === 1 ? "conversation is" : "conversations are";
        const { response } = await dialog.showMessageBox(win, {
          type: "warning",
          buttons: ["Close Anyway", "Cancel"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
          title: "Active Conversations",
          message: `${activeTitles.length} ${plural} still running. Are you sure you want to close Lagrange?`,
          detail: preview.join("\n"),
        });
        if (response === 0) {
          allowClose = true;
          win.close();
        }
      } finally {
        confirmingClose = false;
      }
    })();
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function parseFileUrl(rawUrl: string): { filePath: string; line?: number } | null {
  if (!/^file:\/\//i.test(rawUrl)) {
    return null;
  }
  const stripped = rawUrl.replace(/^file:\/\//i, "");
  const decoded = decodeURIComponent(stripped);
  const [withoutHash, hash] = decoded.split("#");
  let filePath = (withoutHash ?? "").replace(/^\/+([A-Za-z]:\/)/, "$1");
  let line: number | undefined;

  if (hash) {
    const hashMatch = /^L?(\d+)/i.exec(hash);
    if (hashMatch) {
      line = Number(hashMatch[1]);
    }
  }
  if (!line) {
    const colonMatch = /:(\d+)(?::\d+)?$/.exec(filePath);
    if (colonMatch) {
      line = Number(colonMatch[1]);
      filePath = filePath.slice(0, colonMatch.index);
    }
  }

  return filePath ? { filePath, line } : null;
}

function isDirectory(absPath: string): boolean {
  try {
    return statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

async function openFileInVsCode(absPath: string, line?: number): Promise<boolean> {
  if (isDirectory(absPath)) {
    const err = await shell.openPath(path.normalize(absPath));
    return err === "";
  }
  const normalized = absPath.replace(/\\/g, "/").replace(/^\/+([A-Za-z]:\/)/, "$1");
  const encoded = normalized
    .split("/")
    .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join("/");
  const prefix = encoded.startsWith("/") ? "vscode://file" : "vscode://file/";
  const lineSuffix = line && line > 0 ? `:${line}` : "";
  const vscodeUrl = `${prefix}${encoded}${lineSuffix}`;

  try {
    await shell.openExternal(vscodeUrl);
    return true;
  } catch {
    await shell.openPath(absPath);
    return true;
  }
}

async function openExternalOrFileUrl(url: string): Promise<boolean> {
  if (/^lagrange:\/\/conv\//i.test(url.trim())) {
    dispatchOpenUrl(url);
    return true;
  }
  const parsedFile = parseFileUrl(url);
  if (parsedFile) {
    return openFileInVsCode(parsedFile.filePath, parsedFile.line);
  }
  try {
    await shell.openExternal(url);
    return true;
  } catch {
    return false;
  }
}

ipcMain.handle("lagrange:getDaemonInfo", async () => {
  if (!(await isDaemonAlive(cachedDaemonInfo))) {
    cachedDaemonInfo = await ensureDaemon();
  }
  return cachedDaemonInfo;
});

ipcMain.handle("lagrange:restartDaemon", async () => {
  return restartDaemon();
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
  return openFileInVsCode(absPath, line);
});

ipcMain.handle("lagrange:openExternal", async (_ev, url: string) => {
  return openExternalOrFileUrl(url);
});

ipcMain.handle("lagrange:openFolder", async (_ev, absPath: string) => {
  const err = await shell.openPath(absPath);
  return err === "";
});

ipcMain.handle("lagrange:copyText", (_ev, text: string) => {
  clipboard.writeText(text);
  return true;
});

ipcMain.handle("lagrange:consumePendingOpenUrl", () => {
  const url = pendingOpenUrl;
  pendingOpenUrl = null;
  return url;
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

if (process.platform === "win32") {
  app.setAppUserModelId("io.asherman.lagrange");
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const url = findLagrangeUrlArg(argv);
    if (url) {
      dispatchOpenUrl(url);
    } else {
      focusMainWindow();
    }
  });

  app.on("open-url", (event, url) => {
    event.preventDefault();
    dispatchOpenUrl(url);
  });

  app.whenReady().then(() => {
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient("lagrange", process.execPath, [path.resolve(process.argv[1]!)]);
    } else {
      app.setAsDefaultProtocolClient("lagrange");
    }

    // Strip default Reload / Force Reload and Minimize (Ctrl+M) menu accelerators so they reach the renderer.
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
        { role: "editMenu" },
        {
          label: "View",
          submenu: [
            { role: "toggleDevTools" },
            { type: "separator" },
            { role: "resetZoom" },
            { role: "zoomIn" },
            { role: "zoomOut" },
            { type: "separator" },
            { role: "togglefullscreen" },
          ],
        },
        {
          label: "Window",
          submenu: [
            {
              label: "Minimize",
              click: (_item, win) => {
                (win as BrowserWindow | undefined)?.minimize();
              },
            },
            { role: "close" },
          ],
        },
      ]),
    );
    void createWindow();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    });
  });
}

app.on("before-quit", () => {
  isQuitting = true;
  stopOwnedDaemon();
});

app.on("window-all-closed", () => {
  stopOwnedDaemon();
  if (process.platform !== "darwin") {
    app.quit();
  }
});
