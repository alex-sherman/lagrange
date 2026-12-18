import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { extractQuestionsFromInput, type SessionEventPayload } from "@lagrange/shared";
import { antigravityDataPath } from "./utils";

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;

function getAntigravityTranscriptPath(
  appDataDir: string,
  conversationId: string,
): string | null {
  if (!conversationId) {
    return null;
  }
  const logsDir = antigravityDataPath(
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

function unwrapArgString(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        return parsed.trim();
      }
    } catch {
      // Keep raw string
    }
  }
  return trimmed;
}

function formatTranscriptToolTitle(name: string, args: unknown): string {
  if (args && typeof args === "object") {
    const obj = args as Record<string, unknown>;
    const summary = unwrapArgString(obj.toolSummary);
    if (summary) {
      return summary;
    }
    const filePath = unwrapArgString(obj.Path ?? obj.path);
    if (filePath) {
      const base = path.basename(filePath.replace(/\\/g, "/")) || filePath;
      return `${name} ${base}`;
    }
    const mcpTool = unwrapArgString(obj.ToolName);
    if (mcpTool) {
      return mcpTool;
    }
    const query = unwrapArgString(obj.query ?? obj.Query);
    if (query) {
      return `${name}: ${query.slice(0, 60)}`;
    }
  }
  return name;
}

export function parseAntigravityTranscript(raw: string): SessionEventPayload[] {
  const payloads: SessionEventPayload[] = [];
  let toolSeq = 0;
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
      if (Array.isArray(entry.tool_calls)) {
        for (const tc of entry.tool_calls) {
          if (!tc || typeof tc !== "object") {
            continue;
          }
          const call = tc as { name?: unknown; args?: unknown };
          const name = typeof call.name === "string" ? call.name : "";
          if (!name) {
            continue;
          }
          if (name === "ask_question") {
            const questions = extractQuestionsFromInput(call.args);
            if (questions) {
              payloads.push({ type: "agent_question", questions });
            }
          } else if (name !== "update_focus") {
            payloads.push({
              type: "tool_call",
              toolCallId: `transcript-${++toolSeq}`,
              title: formatTranscriptToolTitle(name, call.args),
              status: "completed",
            });
          }
        }
      }
      if (content.trim()) {
        const prev = payloads[payloads.length - 1];
        if (prev && prev.type === "agent_message_chunk") {
          prev.text = `${prev.text}\n\n${content}`;
        } else {
          payloads.push({ type: "agent_message_chunk", text: content });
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
