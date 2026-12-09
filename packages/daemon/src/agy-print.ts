import { spawn } from "node:child_process";

export type AgyStreamEvent =
  | { kind: "init"; conversationId: string }
  | { kind: "text_delta"; conversationId?: string; text: string }
  | { kind: "step_done"; conversationId?: string; stepType?: string }
  | { kind: "result"; conversationId?: string; status?: string; response?: string; error?: string };

export function parseAgyStreamJsonLine(line: string): AgyStreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  const eventType = parsed.event;
  if (eventType === "init" && typeof parsed.conversation_id === "string" && parsed.conversation_id) {
    return { kind: "init", conversationId: parsed.conversation_id };
  }

  if (eventType === "step_update" && parsed.step_update && typeof parsed.step_update === "object") {
    const su = parsed.step_update as Record<string, unknown>;
    const convId = typeof su.conversation_id === "string" ? su.conversation_id : undefined;
    const stepType = typeof su.step_type === "string" ? su.step_type : undefined;
    const textDelta = typeof su.text_delta === "string" ? su.text_delta : "";
    if (stepType === "agent_response" && textDelta.length > 0) {
      return { kind: "text_delta", conversationId: convId, text: textDelta };
    }
    if (su.state === "DONE" && stepType && stepType !== "user_input") {
      return { kind: "step_done", conversationId: convId, stepType };
    }
    return null;
  }

  if (eventType === "result" && parsed.result && typeof parsed.result === "object") {
    const res = parsed.result as Record<string, unknown>;
    return {
      kind: "result",
      conversationId: typeof res.conversation_id === "string" ? res.conversation_id : undefined,
      status: typeof res.status === "string" ? res.status : undefined,
      response: typeof res.response === "string" ? res.response : undefined,
      error: typeof res.error === "string" ? res.error : undefined,
    };
  }

  return null;
}

export interface RunAgyProjectTurnOptions {
  agyPath: string;
  cwd: string;
  projectId: string;
  promptText: string;
  model?: string;
  effort?: string;
  autoApprove: boolean;
  onConversationId?: (conversationId: string) => void;
  onTextDelta?: (text: string) => void;
  onStepDone?: (stepType: string) => void;
  onRegisterCancel?: (cancel: () => void) => void;
}

export async function runAgyProjectTurn(
  options: RunAgyProjectTurnOptions,
): Promise<{ conversationId: string | null; stopReason: string }> {
  const args = ["--project", options.projectId, "--output-format", "stream-json"];
  if (options.autoApprove) {
    args.push("--dangerously-skip-permissions");
  }
  if (options.model) {
    args.push("--model", options.model);
  }
  if (options.effort) {
    args.push("--effort", options.effort);
  }

  return new Promise((resolve, reject) => {
    const proc = spawn(options.agyPath, args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let cancelled = false;
    let settled = false;
    let buf = "";
    let errText = "";
    let conversationId: string | null = null;
    let streamedAnyText = false;
    let finalResponse = "";
    let resultError = "";

    options.onRegisterCancel?.(() => {
      cancelled = true;
      try {
        proc.kill();
      } catch {
        // Ignore kill errors
      }
    });

    const handleLine = (line: string) => {
      const ev = parseAgyStreamJsonLine(line);
      if (!ev) {
        return;
      }
      const evConvId = ev.conversationId;
      if (evConvId && !conversationId) {
        conversationId = evConvId;
        options.onConversationId?.(evConvId);
      }
      if (ev.kind === "text_delta") {
        streamedAnyText = true;
        options.onTextDelta?.(ev.text);
      } else if (ev.kind === "step_done" && ev.stepType) {
        options.onStepDone?.(ev.stepType);
      } else if (ev.kind === "result") {
        if (ev.response) {
          finalResponse = ev.response;
        }
        if (ev.error) {
          resultError = ev.error;
        }
      }
    };

    proc.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
      }
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      errText += chunk.toString("utf8");
    });

    proc.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    });

    proc.on("close", (code) => {
      if (buf.trim()) {
        handleLine(buf);
        buf = "";
      }
      if (settled) {
        return;
      }
      settled = true;
      if (cancelled) {
        resolve({ conversationId, stopReason: "cancelled" });
        return;
      }
      if (!streamedAnyText && finalResponse) {
        options.onTextDelta?.(finalResponse);
      }
      if (code !== 0) {
        reject(new Error(resultError || errText.trim() || `agy exited with code ${code}`));
        return;
      }
      resolve({ conversationId, stopReason: "end_turn" });
    });

    try {
      proc.stdin.end(options.promptText);
    } catch (err) {
      if (!settled) {
        settled = true;
        reject(err);
      }
    }
  });
}
