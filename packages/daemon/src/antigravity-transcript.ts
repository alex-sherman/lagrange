import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractQuestionsFromInput, type SessionEventPayload } from "@lagrange/shared";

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

    if (type === "PLANNER_RESPONSE") {
      if (content.trim()) {
        const prev = payloads[payloads.length - 1];
        if (prev && prev.type === "agent_message_chunk") {
          prev.text = `${prev.text}\n\n${content}`;
        } else {
          payloads.push({ type: "agent_message_chunk", text: content });
        }
      }
      if (Array.isArray(entry.tool_calls)) {
        for (const tc of entry.tool_calls) {
          if (!tc || typeof tc !== "object") {
            continue;
          }
          const call = tc as { name?: unknown; args?: unknown };
          if (call.name === "ask_question") {
            const questions = extractQuestionsFromInput(call.args);
            if (questions) {
              payloads.push({ type: "agent_question", questions });
            }
          }
        }
      }
    }
  }
  return payloads;
}

export function getAntigravityTranscriptMtime(
  appDataDir: string,
  conversationId: string,
): number {
  const transcriptPath = getAntigravityTranscriptPath(appDataDir, conversationId);
  if (!transcriptPath) {
    return 0;
  }
  try {
    return statSync(transcriptPath).mtimeMs;
  } catch {
    return 0;
  }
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
