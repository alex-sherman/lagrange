import { spawn } from "node:child_process";
import os from "node:os";

const TITLE_MODEL = "gemini-4-hydrogen-low";
const DEFAULT_TIMEOUT_MS = 18_000;
const MAX_PROMPT_CHARS = 800;

export interface GeneratedTitle {
  title: string;
  slug: string;
}

export function toWorktreeSlug(title: string, maxLen = 40): string {
  const cleaned = title
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) {
    return "worktree";
  }
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  const sliced = cleaned.slice(0, maxLen).replace(/_+$/g, "");
  return sliced || "worktree";
}

export function sanitizeGeneratedTitle(raw: string): string | null {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return null;
  }
  const cleaned = firstLine
    .replace(/^#+\s*/, "")
    .replace(/^["'`*]+|["'`*]+$/g, "")
    .replace(/[.!?:;]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || /^error[:\s]/i.test(cleaned)) {
    return null;
  }
  return cleaned.length > 60 ? `${cleaned.slice(0, 57).trim()}...` : cleaned;
}

function cleanupHelperConversation(agyPath: string, conversationId: string): void {
  if (!conversationId) {
    return;
  }
  try {
    const proc = spawn(agyPath, ["conversations", "clean", "--yes", conversationId], {
      cwd: os.homedir(),
      stdio: "ignore",
      windowsHide: true,
    });
    proc.unref();
  } catch {
    // Ignore cleanup errors
  }
}

export async function generateTitleForPrompt(options: {
  agyPath: string;
  promptText: string;
  mock?: boolean;
  timeoutMs?: number;
}): Promise<GeneratedTitle | null> {
  const trimmed = options.promptText.trim();
  if (!trimmed) {
    return null;
  }

  if (options.mock) {
    const words = trimmed
      .replace(/[^a-zA-Z0-9\s]+/g, " ")
      .trim()
      .split(/\s+/)
      .slice(0, 4)
      .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1).toLowerCase() : ""))
      .filter(Boolean);
    const title = words.join(" ") || "New Conversation";
    return { title, slug: toWorktreeSlug(title) };
  }

  const snippet = trimmed.length > MAX_PROMPT_CHARS ? trimmed.slice(0, MAX_PROMPT_CHARS) : trimmed;
  const metaPrompt = [
    "Generate a short 2-5 word Title Case title summarizing this coding conversation request.",
    "Return ONLY the title with no quotes, markdown, or trailing punctuation.",
    "",
    "User prompt:",
    snippet,
  ].join("\n");

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise((resolve) => {
    const proc = spawn(
      options.agyPath,
      [
        "--model",
        TITLE_MODEL,
        "--output-format",
        "json",
        "--disable-slash-commands",
        "--print-timeout",
        "15s",
      ],
      {
        cwd: os.homedir(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    const outChunks: Buffer[] = [];
    let settled = false;
    const finish = (result: GeneratedTitle | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // Ignore kill error
      }
      finish(null);
    }, timeoutMs);

    proc.stdout.on("data", (d: Buffer) => outChunks.push(d));
    proc.on("error", () => finish(null));
    proc.on("close", (code) => {
      const rawOut = Buffer.concat(outChunks).toString("utf8").trim();
      let responseText = rawOut;
      let convId = "";
      try {
        const parsed = JSON.parse(rawOut) as { conversation_id?: string; response?: string };
        if (typeof parsed.conversation_id === "string") {
          convId = parsed.conversation_id;
        }
        if (typeof parsed.response === "string") {
          responseText = parsed.response;
        }
      } catch {
        // Fall back to raw text if non-JSON
      }
      if (convId) {
        cleanupHelperConversation(options.agyPath, convId);
      }
      if (code !== 0) {
        finish(null);
        return;
      }
      const title = sanitizeGeneratedTitle(responseText);
      finish(title ? { title, slug: toWorktreeSlug(title) } : null);
    });

    try {
      proc.stdin.end(metaPrompt);
    } catch {
      finish(null);
    }
  });
}
