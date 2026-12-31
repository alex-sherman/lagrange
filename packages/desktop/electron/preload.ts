import type { DaemonInfo } from "@lagrange/shared";
import { contextBridge, ipcRenderer } from "electron";

export interface LagrangeBridge {
  getDaemonInfo: () => Promise<DaemonInfo>;
  restartDaemon: () => Promise<boolean>;
  pickWorkspaceFolder: () => Promise<string | null>;
  openFolder: (absPath: string) => Promise<boolean>;
  openInEditor: (absPath: string, line?: number) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  copyText: (text: string) => Promise<boolean>;
  consumePendingOpenUrl: () => Promise<string | null>;
  onOpenUrl: (listener: (url: string) => void) => () => void;
  windowMinimize: () => Promise<void>;
  windowToggleMaximize: () => Promise<void>;
  windowClose: () => Promise<void>;
}

const bridge: LagrangeBridge = {
  getDaemonInfo: () => ipcRenderer.invoke("lagrange:getDaemonInfo"),
  restartDaemon: () => ipcRenderer.invoke("lagrange:restartDaemon"),
  pickWorkspaceFolder: () => ipcRenderer.invoke("lagrange:pickWorkspaceFolder"),
  openFolder: (absPath: string) => ipcRenderer.invoke("lagrange:openFolder", absPath),
  openInEditor: (absPath: string, line?: number) =>
    ipcRenderer.invoke("lagrange:openInEditor", absPath, line),
  openExternal: (url: string) => ipcRenderer.invoke("lagrange:openExternal", url),
  copyText: (text: string) => ipcRenderer.invoke("lagrange:copyText", text),
  consumePendingOpenUrl: () => ipcRenderer.invoke("lagrange:consumePendingOpenUrl"),
  onOpenUrl: (listener) => {
    const handler = (_ev: unknown, url: string) => {
      listener(url);
    };
    ipcRenderer.on("lagrange:openUrl", handler);
    return () => {
      ipcRenderer.removeListener("lagrange:openUrl", handler);
    };
  },
  windowMinimize: () => ipcRenderer.invoke("lagrange:windowMinimize"),
  windowToggleMaximize: () => ipcRenderer.invoke("lagrange:windowToggleMaximize"),
  windowClose: () => ipcRenderer.invoke("lagrange:windowClose"),
};

contextBridge.exposeInMainWorld("lagrange", bridge);
