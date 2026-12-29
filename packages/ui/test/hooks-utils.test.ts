import { describe, expect, test } from "bun:test";
import type { ChatBinding, SessionEvent, SessionSummary, Workspace } from "@lagrange/shared";
import { resolveSidePanelTab } from "../src/components/SidePanel";
import { clampArtifactsWidth } from "../src/hooks/useArtifactsPanel";
import {
  appendEventBatch,
  appendMissedEvents,
  prependOlderEvents,
} from "../src/hooks/useSessionEvents";
import {
  groupChatBindings,
  sortWorkspacesByIds,
  upsertSession,
} from "../src/hooks/useWorkspaceSessions";

function makeEvent(sessionId: string, seq: number): SessionEvent {
  return { seq, sessionId, ts: seq * 100, type: "agent_message_chunk", text: `e${seq}` };
}

function makeSession(id: string, updatedAt: number, title = id): SessionSummary {
  return {
    id,
    workspaceId: "w1",
    acpSessionId: null,
    cwd: null,
    title,
    status: "idle",
    unread: false,
    archived: false,
    queuedCount: 0,
    configOptions: [],
    touchedFiles: [],
    pendingApproval: null,
    contextUsage: null,
    createdAt: 0,
    updatedAt,
  };
}

describe("useSessionEvents helpers", () => {
  test("appendEventBatch appends strictly newer seqs and returns same ref when unchanged", () => {
    const initial: Record<string, SessionEvent[]> = {
      s1: [makeEvent("s1", 1), makeEvent("s1", 2)],
    };
    const unchanged = appendEventBatch(initial, [makeEvent("s1", 1), makeEvent("s1", 2)]);
    expect(unchanged).toBe(initial);

    const updated = appendEventBatch(initial, [
      makeEvent("s1", 2),
      makeEvent("s1", 3),
      makeEvent("s2", 1),
    ]);
    expect(updated.s1?.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(updated.s2?.map((e) => e.seq)).toEqual([1]);
    // Original session array is not mutated
    expect(initial.s1?.map((e) => e.seq)).toEqual([1, 2]);
  });

  test("prependOlderEvents and appendMissedEvents deduplicate by seq", () => {
    const initial: Record<string, SessionEvent[]> = {
      s1: [makeEvent("s1", 5), makeEvent("s1", 6)],
    };
    const withOlder = prependOlderEvents(initial, "s1", [
      makeEvent("s1", 3),
      makeEvent("s1", 4),
      makeEvent("s1", 5),
    ]);
    expect(withOlder.s1?.map((e) => e.seq)).toEqual([3, 4, 5, 6]);
    expect(prependOlderEvents(withOlder, "s1", [makeEvent("s1", 3)])).toBe(withOlder);

    const withMissed = appendMissedEvents(withOlder, "s1", [
      makeEvent("s1", 6),
      makeEvent("s1", 7),
    ]);
    expect(withMissed.s1?.map((e) => e.seq)).toEqual([3, 4, 5, 6, 7]);
    expect(appendMissedEvents(withMissed, "s1", [makeEvent("s1", 7)])).toBe(withMissed);
  });
});

describe("useWorkspaceSessions helpers", () => {
  test("groupChatBindings groups bindings by sessionId", () => {
    const bindings: ChatBinding[] = [
      {
        platform: "discord",
        sessionId: "s1",
        channelId: "c1",
        paused: false,
        boundAt: 1,
      },
      {
        platform: "telegram",
        sessionId: "s1",
        channelId: "c2",
        paused: true,
        boundAt: 2,
      },
      {
        platform: "discord",
        sessionId: "s2",
        channelId: "c3",
        paused: false,
        boundAt: 3,
      },
    ];
    const grouped = groupChatBindings(bindings);
    expect(grouped.s1).toHaveLength(2);
    expect(grouped.s2).toHaveLength(1);
  });

  test("upsertSession replaces existing or inserts new and sorts by updatedAt desc", () => {
    const list = [makeSession("s1", 100), makeSession("s2", 200)];
    const inserted = upsertSession(list, makeSession("s3", 150));
    expect(inserted.map((s) => s.id)).toEqual(["s2", "s3", "s1"]);

    const replaced = upsertSession(inserted, makeSession("s1", 300, "renamed"));
    expect(replaced.map((s) => s.id)).toEqual(["s1", "s2", "s3"]);
    expect(replaced[0]?.title).toBe("renamed");
  });

  test("sortWorkspacesByIds orders known ids first and preserves unknown ids at the end", () => {
    const workspaces: Workspace[] = [
      { id: "w1", name: "One", path: "/1", createdAt: 1 },
      { id: "w2", name: "Two", path: "/2", createdAt: 2 },
      { id: "w3", name: "Three", path: "/3", createdAt: 3 },
    ];
    expect(sortWorkspacesByIds(workspaces, ["w3", "w1"]).map((w) => w.id)).toEqual([
      "w3",
      "w1",
      "w2",
    ]);
  });
});

describe("useArtifactsPanel helpers", () => {
  test("clampArtifactsWidth clamps between 280 and max(360, viewport - 320)", () => {
    expect(clampArtifactsWidth(100, 1280)).toBe(280);
    expect(clampArtifactsWidth(500.4, 1280)).toBe(500);
    expect(clampArtifactsWidth(1200, 1280)).toBe(960);
    expect(clampArtifactsWidth(500, 500)).toBe(360);
  });

  test("resolveSidePanelTab preserves requested tab when available and falls back cleanly", () => {
    expect(resolveSidePanelTab("diff", true, true, true)).toBe("diff");
    expect(resolveSidePanelTab("actions", true, true, true)).toBe("actions");
    expect(resolveSidePanelTab("actions", true, true, false)).toBe("artifacts");
    expect(resolveSidePanelTab("artifacts", false, true, false)).toBe("diff");
    expect(resolveSidePanelTab("diff", true, false, false)).toBe("artifacts");
    expect(resolveSidePanelTab("artifacts", false, false, false)).toBeNull();
  });
});
