import { describe, expect, test } from "bun:test";
import {
  buildUntrackedSideBySide,
  isLikelyBinaryPath,
  MAX_DIFF_LINES,
  parseUnifiedDiffToSideBySide,
} from "@lagrange/shared";

describe("parseUnifiedDiffToSideBySide", () => {
  test("pairs deletions and additions side-by-side and pads asymmetric hunks", () => {
    const raw = [
      "diff --git a/foo.ts b/foo.ts",
      "index 1111111..2222222 100644",
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,4 +1,5 @@ export function demo() {",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      "+const c = 30;",
      " return a + b;",
    ].join("\n");

    const parsed = parseUnifiedDiffToSideBySide(raw);
    expect(parsed.isBinary).toBe(false);
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(1);
    expect(parsed.hunks).toHaveLength(1);

    const rows = parsed.hunks[0]!.rows;
    expect(rows).toHaveLength(4);
    expect(rows[0]).toEqual({
      left: { num: 1, text: "const a = 1;", kind: "context" },
      right: { num: 1, text: "const a = 1;", kind: "context" },
    });
    expect(rows[1]).toEqual({
      left: { num: 2, text: "const b = 2;", kind: "del" },
      right: { num: 2, text: "const b = 20;", kind: "add" },
    });
    expect(rows[2]).toEqual({
      left: { num: null, text: "", kind: "empty" },
      right: { num: 3, text: "const c = 30;", kind: "add" },
    });
    expect(rows[3]).toEqual({
      left: { num: 3, text: "return a + b;", kind: "context" },
      right: { num: 4, text: "return a + b;", kind: "context" },
    });
  });

  test("detects binary diffs", () => {
    const parsed = parseUnifiedDiffToSideBySide("Binary files a/img.png and b/img.png differ\n");
    expect(parsed.isBinary).toBe(true);
    expect(parsed.hunks).toHaveLength(0);
  });

  test("builds side-by-side rows for untracked text files", () => {
    const parsed = buildUntrackedSideBySide("line 1\nline 2\n");
    expect(parsed.isBinary).toBe(false);
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(0);
    expect(parsed.hunks[0]?.rows[0]?.left.kind).toBe("empty");
    expect(parsed.hunks[0]?.rows[1]?.right).toEqual({ num: 2, text: "line 2", kind: "add" });
  });

  test("detects binary extensions and skips diffs over MAX_DIFF_LINES", () => {
    expect(isLikelyBinaryPath("Content/BP_Hero.uasset")).toBe(true);
    expect(isLikelyBinaryPath("Case/Bottom.STL")).toBe(true);
    expect(isLikelyBinaryPath("src/index.ts")).toBe(false);

    const bigUnifiedCount = MAX_DIFF_LINES + 5;
    const bigUnified = [
      "diff --git a/big.ts b/big.ts",
      "--- a/big.ts",
      "+++ b/big.ts",
      `@@ -0,0 +1,${bigUnifiedCount} @@`,
      ...Array.from({ length: bigUnifiedCount }, (_, i) => `+line ${i}`),
    ].join("\n");
    const parsedBig = parseUnifiedDiffToSideBySide(bigUnified);
    expect(parsedBig.isTooLarge).toBe(true);
    expect(parsedBig.totalLines).toBe(bigUnifiedCount);
    expect(parsedBig.additions).toBe(bigUnifiedCount);
    expect(parsedBig.hunks).toHaveLength(0);

    const bigUntrackedCount = MAX_DIFF_LINES + 2;
    const bigUntracked = Array.from({ length: bigUntrackedCount }, (_, i) => `row ${i}`).join("\n");
    const parsedUntracked = buildUntrackedSideBySide(bigUntracked);
    expect(parsedUntracked.isTooLarge).toBe(true);
    expect(parsedUntracked.totalLines).toBe(bigUntrackedCount);
    expect(parsedUntracked.hunks).toHaveLength(0);
  });
});
