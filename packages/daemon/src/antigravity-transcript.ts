import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import {
  extractQuestionsFromInput,
  type ConfigOption,
  type SessionEventPayload,
} from "@lagrange/shared";
import { antigravityDataPath } from "./utils";

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const DEFAULT_THOUGHT_LEVELS = ["medium", "xhigh", "high", "low"];
const MODEL_TAIL_BYTES = 128 * 1024;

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

function getAntigravityCompactTranscriptPath(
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
  const compactPath = path.join(logsDir, "transcript.jsonl");
  if (existsSync(compactPath)) {
    return compactPath;
  }
  const fullPath = path.join(logsDir, "transcript_full.jsonl");
  if (existsSync(fullPath)) {
    return fullPath;
  }
  return null;
}

export function extractLastModelFromTranscript(raw: string): string | null {
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.includes('"PLANNER_RESPONSE"') || !line.includes('"model"')) {
      continue;
    }
    try {
      const entry = JSON.parse(line) as { type?: unknown; model?: unknown };
      if (entry.type === "PLANNER_RESPONSE" && typeof entry.model === "string" && entry.model) {
        return entry.model;
      }
    } catch {
      // Partial line at chunk boundary or malformed JSON
    }
  }
  return null;
}

export function readAntigravityTranscriptModel(
  appDataDir: string,
  conversationId: string,
): string | null {
  const transcriptPath = getAntigravityCompactTranscriptPath(appDataDir, conversationId);
  if (!transcriptPath) {
    return null;
  }
  try {
    const size = statSync(transcriptPath).size;
    if (size === 0) {
      return null;
    }
    if (size <= MODEL_TAIL_BYTES) {
      return extractLastModelFromTranscript(readFileSync(transcriptPath, "utf8"));
    }
    const fd = openSync(transcriptPath, "r");
    try {
      const buf = Buffer.allocUnsafe(MODEL_TAIL_BYTES);
      const bytesRead = readSync(fd, buf, 0, MODEL_TAIL_BYTES, size - MODEL_TAIL_BYTES);
      const tailModel = extractLastModelFromTranscript(buf.subarray(0, bytesRead).toString("utf8"));
      if (tailModel) {
        return tailModel;
      }
    } finally {
      closeSync(fd);
    }
    return extractLastModelFromTranscript(readFileSync(transcriptPath, "utf8"));
  } catch {
    return null;
  }
}

export function parseTranscriptModel(
  rawModel: string,
  options: ConfigOption[],
): { model?: string; thoughtLevel?: string } {
  const modelOpt = options.find((o) => o.id === "model");
  if (!modelOpt) {
    return {};
  }
  if (modelOpt.options.some((c) => c.value === rawModel)) {
    return { model: rawModel };
  }
  const thoughtOpt = options.find((o) => o.id === "thought_level");
  const levels = [
    ...(thoughtOpt ? thoughtOpt.options.map((c) => c.value) : DEFAULT_THOUGHT_LEVELS),
  ].sort((a, b) => b.length - a.length);
  for (const level of levels) {
    const suffix = `-${level}`;
    if (!rawModel.endsWith(suffix)) {
      continue;
    }
    const base = rawModel.slice(0, -suffix.length);
    if (modelOpt.options.some((c) => c.value === base)) {
      const matchedLevel = thoughtOpt?.options.some((c) => c.value === level) ? level : undefined;
      return { model: base, thoughtLevel: matchedLevel };
    }
  }
  return {};
}

export function applyTranscriptModelToConfigOptions(
  options: ConfigOption[],
  rawModel: string,
): { options: ConfigOption[]; changed: boolean } {
  const parsed = parseTranscriptModel(rawModel, options);
  if (!parsed.model && !parsed.thoughtLevel) {
    return { options, changed: false };
  }
  let changed = false;
  const next = options.map((opt) => {
    if (opt.id === "model" && parsed.model && opt.currentValue !== parsed.model) {
      changed = true;
      return { ...opt, currentValue: parsed.model };
    }
    if (
      opt.id === "thought_level" &&
      parsed.thoughtLevel &&
      opt.currentValue !== parsed.thoughtLevel
    ) {
      changed = true;
      return { ...opt, currentValue: parsed.thoughtLevel };
    }
    return opt;
  });
  return { options: next, changed };
}

export function readAntigravityTranscript(
  appDataDir: string,
  conversationId: string,
  sinceMtimeMs = 0,
): {
  events: SessionEventPayload[];
  lastModel: string | null;
  mtimeMs: number;
  unchanged: boolean;
} | null {
  const transcriptPath = getAntigravityTranscriptPath(appDataDir, conversationId);
  if (!transcriptPath) {
    return null;
  }
  try {
    const mtimeMs = statSync(transcriptPath).mtimeMs;
    if (sinceMtimeMs > 0 && mtimeMs <= sinceMtimeMs) {
      return { events: [], lastModel: null, mtimeMs, unchanged: true };
    }
    const raw = readFileSync(transcriptPath, "utf8");
    return {
      events: parseAntigravityTranscript(raw),
      lastModel: extractLastModelFromTranscript(raw),
      mtimeMs,
      unchanged: false,
    };
  } catch {
    return null;
  }
}
