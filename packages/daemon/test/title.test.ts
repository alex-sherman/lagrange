import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseAgyStreamJsonLine } from "../src/agy-print";
import { discoverAntigravityHub } from "../src/antigravity-hub";
import { loadWorkspaceMcpServers } from "../src/workspace-mcp";
import {
  ensureAntigravityProject,
  findAntigravityProjectIdForPath,
  readAntigravityProjects,
  type AntigravityProjectMeta,
} from "../src/antigravity-index";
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
        {
          id: "proj-1",
          name: "lagrange",
          primaryPath: "C:\\Code\\lagrange",
          folderPaths: ["C:\\Code\\lagrange", "C:\\Code\\extra"],
          archived: false,
        },
      ],
      [
        "proj-archived",
        {
          id: "proj-archived",
          name: "old",
          primaryPath: "C:\\Code\\old",
          folderPaths: ["C:\\Code\\old"],
          archived: true,
        },
      ],
    ]);
    expect(findAntigravityProjectIdForPath("c:\\code\\lagrange", projects)).toBe("proj-1");
    expect(findAntigravityProjectIdForPath("C:\\Code\\extra", projects)).toBe("proj-1");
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
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "ask_question",
            args: {
              questions: [
                {
                  question: "Which repo?",
                  options: ["Plugin only", "Both"],
                  is_multi_select: false,
                },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        content: "The following is a <SYSTEM_MESSAGE>...",
      }),
    ].join("\n");

    expect(parseAntigravityTranscript(jsonl)).toEqual([
      { type: "user_message", text: "add jj support" },
      { type: "agent_message_chunk", text: "Done! Added jj support." },
      {
        type: "agent_question",
        questions: [{ question: "Which repo?", options: ["Plugin only", "Both"], isMultiSelect: false }],
      },
    ]);
  });

  test("discovers newest live Antigravity hub file and skips dead PIDs", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lagrange-hub-test-"));
    try {
      const staleFile = path.join(tmpDir, "hub_50001.json");
      const liveOlderFile = path.join(tmpDir, "hub_50002.json");
      const liveNewerFile = path.join(tmpDir, "hub_50003.json");

      writeFileSync(
        staleFile,
        JSON.stringify({ pid: 99999999, httpPort: 50001, csrfToken: "stale-tok" }),
      );
      writeFileSync(
        liveOlderFile,
        JSON.stringify({ pid: process.pid, httpPort: 50002, csrfToken: "older-tok" }),
      );
      writeFileSync(
        liveNewerFile,
        JSON.stringify({ pid: process.pid, httpPort: 50003, csrfToken: "newer-tok" }),
      );

      const now = Date.now() / 1000;
      utimesSync(liveOlderFile, now - 30, now - 30);
      utimesSync(liveNewerFile, now - 10, now - 10);
      utimesSync(staleFile, now, now);

      const hub = discoverAntigravityHub("antigravity", tmpDir);
      expect(hub).not.toBeNull();
      expect(hub?.httpPort).toBe(50003);
      expect(hub?.csrfToken).toBe("newer-tok");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("loads workspace-scoped .agents MCP servers and skips disabled plugins", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lagrange-ws-mcp-"));
    try {
      const agentsDir = path.join(tmpDir, ".agents");
      const activePlugin = path.join(agentsDir, "plugins", "obsidian-issues");
      const disabledPlugin = path.join(agentsDir, "plugins", "disabled-one");
      mkdirSync(activePlugin, { recursive: true });
      mkdirSync(disabledPlugin, { recursive: true });

      writeFileSync(
        path.join(agentsDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            "direct-tool": { command: "bun", args: ["direct.ts"], env: { FOO: "bar" } },
          },
        }),
      );
      writeFileSync(
        path.join(activePlugin, "plugin.json"),
        JSON.stringify({ name: "obsidian-issues" }),
      );
      writeFileSync(
        path.join(activePlugin, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            "obsidian-issues": { command: "bun", args: ["server.ts", "--project", "Xurb"] },
          },
        }),
      );
      writeFileSync(
        path.join(disabledPlugin, "plugin.json"),
        JSON.stringify({ name: "disabled-one", disabled: true }),
      );
      writeFileSync(
        path.join(disabledPlugin, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            "should-skip": { command: "bun", args: ["skip.ts"] },
          },
        }),
      );

      const loaded = loadWorkspaceMcpServers([tmpDir], new Set());
      expect(loaded.map((s) => s.name)).toEqual(["direct-tool", "obsidian-issues"]);
      expect(loaded[0]?.env).toEqual([{ name: "FOO", value: "bar" }]);
      expect(loaded[1]?.args).toEqual(["server.ts", "--project", "Xurb"]);
      expect(loaded[1]?.env).toEqual([{ name: "PLUGIN_ROOT", value: activePlugin }]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("creates an Antigravity project JSON for new workspaces and reuses it idempotently", () => {
    const tmpDir = path.join(os.tmpdir(), `lagrange-proj-test-${Date.now()}`);
    const projDir = path.join(tmpDir, "projects");
    const wsPath = path.join(tmpDir, "my-new-app");
    mkdirSync(wsPath, { recursive: true });
    try {
      const id1 = ensureAntigravityProject(wsPath, "my-new-app", projDir);
      expect(id1).toBeTruthy();
      expect(id1).not.toBe("outside-of-project");

      const loaded = readAntigravityProjects(projDir);
      expect(loaded.size).toBe(1);
      const meta = loaded.get(id1!);
      expect(meta?.name).toBe("my-new-app");
      expect(meta?.primaryPath?.toLowerCase()).toBe(path.resolve(wsPath).toLowerCase());

      // Second call for same folder reuses the existing project ID without creating duplicates
      const id2 = ensureAntigravityProject(wsPath, "my-new-app", projDir);
      expect(id2).toBe(id1);
      expect(readAntigravityProjects(projDir).size).toBe(1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
