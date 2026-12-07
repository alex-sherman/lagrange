import crypto from "node:crypto";
import path from "node:path";
import type { ConfigOption, PromptPayload } from "@lagrange/shared";
import type { AcpClientCallbacks, AcpSessionHandle } from "./acp-client";

const DEFAULT_MOCK_OPTIONS: ConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];

export class MockAcpSession implements AcpSessionHandle {
  public readonly acpSessionId: string;
  public configOptions: ConfigOption[];
  private cancelled = false;

  constructor(
    private cwd: string,
    private callbacks: AcpClientCallbacks,
    existingId?: string | null,
  ) {
    this.acpSessionId = existingId || `mock-${crypto.randomUUID()}`;
    this.configOptions = structuredClone(DEFAULT_MOCK_OPTIONS);
    this.callbacks.onConfigOptions(this.configOptions);
  }

  async prompt(payload: PromptPayload): Promise<{ stopReason?: string }> {
    this.cancelled = false;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    this.callbacks.onEvent({
      type: "agent_thought_chunk",
      text: `Analyzing request in ${this.cwd}: "${payload.text.slice(0, 80)}"`,
    });
    await sleep(15);
    if (this.cancelled) return { stopReason: "cancelled" };

    const callId = `tc-${crypto.randomUUID().slice(0, 8)}`;
    this.callbacks.onEvent({
      type: "tool_call",
      toolCallId: callId,
      title: "Inspect workspace status",
      kind: "read",
      status: "in_progress",
      rawInput: { cwd: this.cwd },
      locations: [{ path: path.join(this.cwd, "README.md"), line: 1 }],
    });
    await sleep(15);
    if (this.cancelled) return { stopReason: "cancelled" };

    this.callbacks.onEvent({
      type: "tool_call_update",
      toolCallId: callId,
      status: "completed",
      content: "Workspace inspected cleanly.",
    });

    const chunks = [
      `Mock response for: **${payload.text}**\n\n`,
      "```ts\n",
      `const workspace = ${JSON.stringify(this.cwd)};\n`,
      "```\n",
    ];
    for (const chunk of chunks) {
      if (this.cancelled) return { stopReason: "cancelled" };
      this.callbacks.onEvent({ type: "agent_message_chunk", text: chunk });
      await sleep(10);
    }

    return { stopReason: "end_turn" };
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
  }

  async setConfigOption(configId: string, value: string): Promise<ConfigOption[]> {
    this.configOptions = this.configOptions.map((opt) =>
      opt.id === configId ? { ...opt, currentValue: value } : opt,
    );
    this.callbacks.onConfigOptions(this.configOptions);
    return this.configOptions;
  }

  close(): void {
    this.cancelled = true;
  }
}
