import { describe, expect, test } from "bun:test";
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
});
