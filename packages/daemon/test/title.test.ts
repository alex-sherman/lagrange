import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadWorkspaceMcpServers } from "../src/workspace-mcp";
import {
  ensureAntigravityProject,
  findAntigravityProjectIdForPath,
  readAntigravityProjects,
  renameAntigravityProject,
  type AntigravityProjectMeta,
} from "../src/antigravity-index";
import { extractUserRequestText, parseAntigravityTranscript } from "../src/antigravity-transcript";
import { isArtifactFileName } from "../src/http-helpers";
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
      { type: "tool_call", toolCallId: "transcript-1", title: "read_file", status: "completed" },
      { type: "agent_message_chunk", text: "Done! Added jj support." },
      {
        type: "agent_question",
        questions: [{ question: "Which repo?", options: ["Plugin only", "Both"], isMultiSelect: false }],
      },
    ]);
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

      // Renaming updates the Antigravity project JSON name in place
      expect(renameAntigravityProject(wsPath, "Renamed App", projDir)).toBe(true);
      expect(readAntigravityProjects(projDir).get(id1!)?.name).toBe("Renamed App");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("recognizes markdown and html artifact filenames while ignoring hidden/other files", () => {
    expect(isArtifactFileName("notes.md")).toBe(true);
    expect(isArtifactFileName("demo.html")).toBe(true);
    expect(isArtifactFileName("DEMO.HTM")).toBe(true);
    expect(isArtifactFileName(".hidden.html")).toBe(false);
    expect(isArtifactFileName("image.png")).toBe(false);
    expect(isArtifactFileName("notes.md.metadata.json")).toBe(false);
  });
});
