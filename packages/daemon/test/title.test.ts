import { describe, expect, test } from "bun:test";
import os from "node:os";
import { parseAgyStreamJsonLine } from "../src/agy-print";
import { findAntigravityProjectIdForPath, type AntigravityProjectMeta } from "../src/antigravity-index";
import { extractUserRequestText, parseAntigravityTranscript } from "../src/antigravity-transcript";
import {
  generateTitleForPrompt,
  sanitizeGeneratedTitle,
  toWorktreeSlug,
} from "../src/title-generator";

describe("title & worktree slug generator", () => {
  test("sanitizes generated titles cleanly", () => {
    expect(sanitizeGeneratedTitle('  "Jujutsu Support in Diff View."  \nextra')).toBe(
      "Jujutsu Support in Diff View",
    );
    expect(sanitizeGeneratedTitle("**Fix Scroll Reset**")).toBe("Fix Scroll Reset");
    expect(sanitizeGeneratedTitle("Error: something failed")).toBeNull();
    expect(sanitizeGeneratedTitle("   \n  ")).toBeNull();
  });

  test("converts titles into Antigravity-style snake_case worktree slugs", () => {
    expect(toWorktreeSlug("Jujutsu Support in Diff View")).toBe("jujutsu_support_in_diff_view");
    expect(toWorktreeSlug("Fix Diff's Close Delay!")).toBe("fix_diffs_close_delay");
    expect(toWorktreeSlug("   ")).toBe("worktree");
    expect(toWorktreeSlug("a".repeat(60), 20)).toBe("a".repeat(20));
  });

  test("generates deterministic title and slug in mock mode", async () => {
    const res = await generateTitleForPrompt({
      agyPath: "agy",
      promptText: "add worktree picker to new session view",
      mock: true,
    });
    expect(res).toEqual({
      title: "Add Worktree Picker To",
      slug: "add_worktree_picker_to",
    });
  });

  test("maps workspace paths to Antigravity project IDs", () => {
    const projects = new Map<string, AntigravityProjectMeta>([
      [
        "proj-1",
        { id: "proj-1", name: "lagrange", primaryPath: "C:\\Code\\lagrange", archived: false },
      ],
      [
        "proj-archived",
        { id: "proj-archived", name: "old", primaryPath: "C:\\Code\\old", archived: true },
      ],
    ]);
    expect(findAntigravityProjectIdForPath("c:\\code\\lagrange", projects)).toBe("proj-1");
    expect(findAntigravityProjectIdForPath("C:\\Code\\old", projects)).toBeNull();
    expect(findAntigravityProjectIdForPath(os.homedir(), projects)).toBe("outside-of-project");
  });

  test("parses agy stream-json init, text_delta, step_done, and result lines", () => {
    expect(
      parseAgyStreamJsonLine('{"event":"init","conversation_id":"conv-123","init":{}}'),
    ).toEqual({ kind: "init", conversationId: "conv-123" });

    expect(
      parseAgyStreamJsonLine(
        '{"event":"step_update","step_update":{"conversation_id":"conv-123","state":"ACTIVE","step_type":"agent_response","text_delta":"Hello"}}',
      ),
    ).toEqual({ kind: "text_delta", conversationId: "conv-123", text: "Hello" });

    expect(
      parseAgyStreamJsonLine(
        '{"event":"step_update","step_update":{"conversation_id":"conv-123","state":"DONE","step_type":"tool_call"}}',
      ),
    ).toEqual({ kind: "step_done", conversationId: "conv-123", stepType: "tool_call" });

    expect(
      parseAgyStreamJsonLine(
        '{"event":"result","result":{"conversation_id":"conv-123","status":"SUCCESS","response":"Hello"}}',
      ),
    ).toEqual({
      kind: "result",
      conversationId: "conv-123",
      status: "SUCCESS",
      response: "Hello",
      error: undefined,
    });
  });

  test("parses Antigravity transcript.jsonl user requests and planner responses", () => {
    expect(
      extractUserRequestText(
        "<USER_REQUEST>\nhello world\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nfoo\n</ADDITIONAL_METADATA>",
      ),
    ).toBe("hello world");
    expect(
      extractUserRequestText("The following is a <SYSTEM_MESSAGE> not actually sent by the user."),
    ).toBe("");

    const jsonl = [
      JSON.stringify({
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nadd jj support\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        thinking: "hidden thought",
        tool_calls: [{ name: "read_file" }],
      }),
      JSON.stringify({
        type: "GENERIC",
        content: "tool output",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        content: "Done! Added jj support.",
      }),
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        content: "The following is a <SYSTEM_MESSAGE>...",
      }),
    ].join("\n");

    expect(parseAntigravityTranscript(jsonl)).toEqual([
      { type: "user_message", text: "add jj support" },
      { type: "agent_message_chunk", text: "Done! Added jj support." },
    ]);
  });
});
