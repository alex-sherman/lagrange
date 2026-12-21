import type {
  AgentQuestionItem,
  PromptAttachment,
  SessionEvent,
} from "@lagrange/shared";

export interface ToolCallEntry {
  toolCallId: string;
  title: string;
  status: string;
  kind?: string;
  startedAt?: number;
  finishedAt?: number;
}

export type TimelineItem =
  | { kind: "user"; key: number; text: string; attachments?: PromptAttachment[] }
  | { kind: "assistant"; key: number; text: string }
  | { kind: "tools"; key: number; calls: ToolCallEntry[] }
  | { kind: "question"; key: number; questions: AgentQuestionItem[] }
  | { kind: "notice"; key: number; label: string }
  | { kind: "error"; key: number; message: string };

function formatStopReasonNotice(stopReason?: string): string | null {
  const normalized = (stopReason ?? "").trim().toLowerCase();
  if (!normalized || normalized === "end_turn" || normalized === "error") {
    return null;
  }
  if (normalized === "cancelled" || normalized === "canceled") {
    return "Turn cancelled";
  }
  if (normalized === "auto_compact") {
    return "Auto-compacted context";
  }
  if (normalized === "max_tokens") {
    return "Stopped (max tokens)";
  }
  if (normalized === "refusal") {
    return "Stopped (refusal)";
  }
  return `Stopped (${stopReason})`;
}

export function formatToolDuration(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped < 1000) {
    return `${Math.round(clamped)}ms`;
  }
  const totalSec = clamped / 1000;
  if (totalSec < 60) {
    return `${totalSec.toFixed(1)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  return `${mins}m ${secs}s`;
}

export function isTerminalToolStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "error";
}

export function buildTimeline(events: SessionEvent[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  const toolById = new Map<string, ToolCallEntry>();

  for (const ev of events) {
    if (ev.type === "user_message") {
      items.push({ kind: "user", key: ev.seq, text: ev.text, attachments: ev.attachments });
    } else if (ev.type === "agent_message_chunk") {
      const prev = items[items.length - 1];
      if (prev && prev.kind === "assistant") {
        prev.text += ev.text;
      } else {
        items.push({ kind: "assistant", key: ev.seq, text: ev.text });
      }
    } else if (ev.type === "tool_call") {
      if (ev.title === "ask_question") {
        continue;
      }
      const existing = toolById.get(ev.toolCallId);
      if (existing) {
        if (ev.title) {
          existing.title = ev.title;
        }
        if (ev.status) {
          existing.status = ev.status;
          if (
            isTerminalToolStatus(ev.status) &&
            existing.startedAt !== undefined &&
            ev.ts >= existing.startedAt
          ) {
            existing.finishedAt = ev.ts;
          }
        }
        if (ev.kind) {
          existing.kind = ev.kind;
        }
      } else {
        const status = ev.status || "in_progress";
        const entry: ToolCallEntry = {
          toolCallId: ev.toolCallId,
          title: ev.title || "Tool call",
          status,
          kind: ev.kind,
          startedAt: isTerminalToolStatus(status) ? undefined : ev.ts,
        };
        toolById.set(ev.toolCallId, entry);
        const prev = items[items.length - 1];
        if (prev && prev.kind === "tools") {
          prev.calls.push(entry);
        } else {
          items.push({ kind: "tools", key: ev.seq, calls: [entry] });
        }
      }
    } else if (ev.type === "tool_call_update") {
      const existing = toolById.get(ev.toolCallId);
      if (existing) {
        if (ev.title) {
          existing.title = ev.title;
        }
        if (ev.status) {
          existing.status = ev.status;
          if (
            isTerminalToolStatus(ev.status) &&
            existing.startedAt !== undefined &&
            ev.ts >= existing.startedAt
          ) {
            existing.finishedAt = ev.ts;
          }
        }
      }
    } else if (ev.type === "agent_question") {
      items.push({ kind: "question", key: ev.seq, questions: ev.questions });
    } else if (ev.type === "turn_end") {
      const label = formatStopReasonNotice(ev.stopReason);
      if (label) {
        items.push({ kind: "notice", key: ev.seq, label });
      }
    } else if (ev.type === "error") {
      items.push({ kind: "error", key: ev.seq, message: ev.message });
    }
  }
  return items;
}
