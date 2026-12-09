import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { logLine } from "./logger";

export interface AntigravityHubInfo {
  pid: number;
  httpPort: number;
  httpsPort?: number;
  lsVersion?: string;
  csrfToken: string;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

export function discoverAntigravityHub(
  appDataDir = "antigravity",
  daemonDirOverride?: string,
): AntigravityHubInfo | null {
  const daemonDir =
    daemonDirOverride ?? path.join(os.homedir(), ".gemini", appDataDir, "daemon");
  if (!existsSync(daemonDir)) {
    return null;
  }

  let entries: Array<{ filePath: string; mtimeMs: number }> = [];
  try {
    for (const name of readdirSync(daemonDir)) {
      if (!name.startsWith("hub_") || !name.endsWith(".json")) {
        continue;
      }
      const filePath = path.join(daemonDir, name);
      try {
        entries.push({ filePath, mtimeMs: statSync(filePath).mtimeMs });
      } catch {
        // Ignore vanished files
      }
    }
  } catch {
    return null;
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const entry of entries) {
    try {
      const parsed = JSON.parse(readFileSync(entry.filePath, "utf8")) as Partial<AntigravityHubInfo>;
      if (
        typeof parsed.pid !== "number" ||
        typeof parsed.httpPort !== "number" ||
        typeof parsed.csrfToken !== "string" ||
        !parsed.csrfToken
      ) {
        continue;
      }
      if (!isPidAlive(parsed.pid)) {
        continue;
      }
      return {
        pid: parsed.pid,
        httpPort: parsed.httpPort,
        httpsPort: typeof parsed.httpsPort === "number" ? parsed.httpsPort : undefined,
        lsVersion: typeof parsed.lsVersion === "string" ? parsed.lsVersion : undefined,
        csrfToken: parsed.csrfToken,
      };
    } catch {
      // Skip malformed hub files
    }
  }

  return null;
}

async function callConversationService<T>(
  appDataDir: string,
  method: string,
  body: Record<string, unknown>,
): Promise<T | null> {
  const hub = discoverAntigravityHub(appDataDir);
  if (!hub) {
    return null;
  }

  try {
    const res = await fetch(
      `http://127.0.0.1:${hub.httpPort}/product.v1.ConversationService/${method}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": hub.csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logLine(
        "WARN",
        `ConversationService/${method} failed (port=${hub.httpPort}, status=${res.status}): ${text.slice(0, 200)}`,
      );
      return null;
    }
    return (await res.json()) as T;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logLine("WARN", `ConversationService/${method} error (port=${hub.httpPort}): ${msg}`);
    return null;
  }
}

export async function createHubConversation(
  appDataDir: string,
  options: { projectId?: string; title?: string; model?: string },
): Promise<{ id: string } | null> {
  const payload: Record<string, unknown> = {};
  if (options.projectId) {
    payload.projectId = options.projectId;
  }
  if (options.title) {
    payload.title = options.title;
  }
  if (options.model) {
    payload.model = options.model;
  }

  const res = await callConversationService<{ conversation?: { id?: string } }>(
    appDataDir,
    "CreateConversation",
    payload,
  );
  const id = res?.conversation?.id;
  return typeof id === "string" && id.length > 0 ? { id } : null;
}

export async function updateHubConversation(
  appDataDir: string,
  conversationId: string,
  annotations: { title?: string; archived?: boolean },
): Promise<boolean> {
  const res = await callConversationService<Record<string, unknown>>(
    appDataDir,
    "UpdateConversation",
    { conversationId, annotations },
  );
  return res !== null;
}

export async function deleteHubConversation(
  appDataDir: string,
  conversationId: string,
): Promise<boolean> {
  const res = await callConversationService<Record<string, unknown>>(
    appDataDir,
    "DeleteConversation",
    { conversationId },
  );
  return res !== null;
}
