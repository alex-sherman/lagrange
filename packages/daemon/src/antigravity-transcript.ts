import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionEventPayload } from "@lagrange/shared";

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;

export function getAntigravityTranscriptPath(
  appDataDir: string,
  conversationId: string,
): string | null {
  if (!conversationId) {
    return null;
  }
  const logsDir = path.join(
    os.homedir(),
    ".gemini",
    appDataDir,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
  );
  const fullPath = path.join(logsDir, "transcript_full.jsonl");
  if (existsSync(fullPath)) {
    return fullPath;
  }
  const compactPath = path.join(logsDir, "transcript.jsonl");
  if (existsSync(compactPath)) {
    return compactPath;
  }
  return null;
}

export function extractUserRequestText(raw: string): string {
  const match = USER_REQUEST_RE.exec(raw);
  if (match?.[1]) {
    return match[1].trim();
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("The following is a <SYSTEM_MESSAGE>")) {
    return "";
  }
  return trimmed;
}

export function parseAntigravityTranscript(raw: string): SessionEventPayload[] {
  const payloads: SessionEventPayload[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = entry.type;
    const content = typeof entry.content === "string" ? entry.content : "";

    if (type === "USER_INPUT" && content) {
      const text = extractUserRequestText(content);
      if (text) {
        payloads.push({ type: "user_message", text });
      }
      continue;
    }

    if (type === "PLANNER_RESPONSE" && content.trim()) {
      const prev = payloads[payloads.length - 1];
      if (prev && prev.type === "agent_message_chunk") {
        prev.text = `${prev.text}\n\n${content}`;
      } else {
        payloads.push({ type: "agent_message_chunk", text: content });
      }
    }
  }
  return payloads;
}

export function readAntigravityTranscript(
  appDataDir: string,
  conversationId: string,
  sinceMtimeMs = 0,
): { events: SessionEventPayload[]; mtimeMs: number; unchanged: boolean } | null {
  const transcriptPath = getAntigravityTranscriptPath(appDataDir, conversationId);
  if (!transcriptPath) {
    return null;
  }
  try {
    const mtimeMs = statSync(transcriptPath).mtimeMs;
    if (sinceMtimeMs > 0 && mtimeMs <= sinceMtimeMs) {
      return { events: [], mtimeMs, unchanged: true };
    }
    const raw = readFileSync(transcriptPath, "utf8");
    return {
      events: parseAntigravityTranscript(raw),
      mtimeMs,
      unchanged: false,
    };
  } catch {
    return null;
  }
}
