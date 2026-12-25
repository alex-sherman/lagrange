import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function readJsonFile<T>(filePath: string): T | null {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export function geminiPath(...segments: string[]): string {
  return path.join(os.homedir(), ".gemini", ...segments);
}

export function antigravityDataPath(appDataDir: string, ...segments: string[]): string {
  return geminiPath(appDataDir, ...segments);
}

export function pathKey(p: string): string {
  return path.resolve(p).toLowerCase();
}

export function isHomeDir(p: string): boolean {
  return pathKey(p) === pathKey(os.homedir());
}

export function truncateTitle(text: string, fallback = "New Session"): string {
  const clean = text.trim().replace(/\s+/g, " ");
  if (!clean) {
    return fallback;
  }
  return clean.length > 52 ? `${clean.slice(0, 49)}...` : clean;
}

export function errorDetail(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

export function parseStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}
