import { create } from "zustand";

const LIST_KEY = "warp:drafts";

const storage = () => (typeof sessionStorage === "undefined" ? null : sessionStorage);

function readList(): string[] {
  try {
    const value: unknown = JSON.parse(storage()?.getItem(LIST_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Draft thread ids this page showed in Warp. Their shells close when the draft goes, and until
 * then the draft is kept and listed like one with an open preview. Kept per browser tab, like the
 * Warp layout, so it survives a reload.
 */
export const useWarpDraftList = create<{ threadIds: ReadonlySet<string> }>(() => ({
  threadIds: new Set(readList()),
}));

useWarpDraftList.subscribe(({ threadIds }) => {
  storage()?.setItem(LIST_KEY, JSON.stringify([...threadIds]));
});

export function isWarpDraft(threadId: string): boolean {
  return useWarpDraftList.getState().threadIds.has(threadId);
}

export function addWarpDraft(threadId: string) {
  if (isWarpDraft(threadId)) return;
  useWarpDraftList.setState(({ threadIds }) => ({ threadIds: new Set(threadIds).add(threadId) }));
}

export function removeWarpDraft(threadId: string) {
  if (!isWarpDraft(threadId)) return;
  useWarpDraftList.setState(({ threadIds }) => ({
    threadIds: new Set([...threadIds].filter((id) => id !== threadId)),
  }));
}
