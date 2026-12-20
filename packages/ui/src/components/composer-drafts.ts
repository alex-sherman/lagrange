import type { PromptAttachment, SessionSummary } from "@lagrange/shared";

export interface ComposerDraft {
  text: string;
  attachments: PromptAttachment[];
}

const STORAGE_KEY = "lagrange.composerDrafts.v1";
const MAX_PERSISTED_DRAFTS = 100;

const drafts = new Map<string, ComposerDraft>();
let hydrated = false;

function hydrateFromStorage(): void {
  if (hydrated) {
    return;
  }
  hydrated = true;
  if (typeof localStorage === "undefined") {
    return;
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return;
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return;
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string" && value.length > 0) {
        drafts.set(key, { text: value, attachments: [] });
      }
    }
  } catch {
    // Ignore storage read errors
  }
}

function persistToStorage(): void {
  if (typeof localStorage === "undefined") {
    return;
  }
  try {
    const out: Record<string, string> = {};
    const entries = [...drafts.entries()].filter(([, d]) => d.text.length > 0);
    const trimmed = entries.slice(-MAX_PERSISTED_DRAFTS);
    for (const [key, draft] of trimmed) {
      out[key] = draft.text;
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
  } catch {
    // Ignore quota or storage write errors
  }
}

export function getComposerDraftKey(session: Pick<SessionSummary, "id" | "workspaceId">): string {
  return session.id.startsWith("draft") ? `${session.id}:${session.workspaceId}` : session.id;
}

export function loadComposerDraft(key: string): ComposerDraft {
  hydrateFromStorage();
  const existing = drafts.get(key);
  return existing
    ? { text: existing.text, attachments: [...existing.attachments] }
    : { text: "", attachments: [] };
}

export function saveComposerDraft(key: string, draft: ComposerDraft): void {
  hydrateFromStorage();
  if (!draft.text && draft.attachments.length === 0) {
    drafts.delete(key);
  } else {
    // Delete & re-insert so Map iteration order tracks most-recently-edited drafts
    drafts.delete(key);
    drafts.set(key, { text: draft.text, attachments: [...draft.attachments] });
  }
  persistToStorage();
}

export function clearComposerDraft(key: string): void {
  hydrateFromStorage();
  if (drafts.delete(key)) {
    persistToStorage();
  }
}
