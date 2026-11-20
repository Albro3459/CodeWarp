import { useComposerDraftStore } from "../../composerDraftStore";
import { addWarpDraft, isWarpDraft, removeWarpDraft, useWarpDraftList } from "./warpDrafts";

const TAB_ID_KEY = "warp:tab-id";
// The host page waits as long for the lock a reloaded page's old document lets go of
const LOCK_WAIT_MS = 1_500;
const CLOSE_TIMEOUT_MS = 10_000;
const RETRY_MS = 5 * 60_000;
// A shown set's pane connects and its shell spawns within this. A close that got there first
// would find no shell, succeed, and drop the draft from the list for good
const SHOWN_SETTLE_MS = 3_000;

const discarding = new Set<string>();
const closing = new Set<string>();
const settling = new Set<string>();
let lockCheck: Promise<void> = Promise.resolve();
// The tab id another page held at startup, until the host page reports the id it claimed
let suspectedDuplicateOf: string | null = null;
let copiedThreadIds: readonly string[] = [];
let reportedTabId: string | null = null;

export function hasDraftSession(threadId: string): boolean {
  return Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey).some(
    (session) => session.threadId === threadId,
  );
}

function canClose(threadId: string): boolean {
  return (
    isWarpDraft(threadId) &&
    !discarding.has(threadId) &&
    !settling.has(threadId) &&
    !hasDraftSession(threadId)
  );
}

// Duplicate tab copies sessionStorage, tab id and draft list included, while the original page
// holds the id's lock. A reload whose old document lets go late looks the same, so the host
// page's claimed id decides
async function checkDuplicateTab() {
  const tabId = sessionStorage.getItem(TAB_ID_KEY);
  if (!tabId || !navigator.locks) return;
  try {
    await navigator.locks.request(
      `warp-tab:${tabId}`,
      { signal: AbortSignal.timeout(LOCK_WAIT_MS) },
      () => {},
    );
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== "TimeoutError") return;
    suspectedDuplicateOf = tabId;
    if (reportedTabId !== null) reportWarpTabId(reportedTabId);
  }
}

/** The host page's claimed tab id, from `warp-ready`. */
export function reportWarpTabId(tabId: string) {
  reportedTabId = tabId;
  if (suspectedDuplicateOf === null) return;
  if (tabId !== suspectedDuplicateOf) {
    useWarpDraftList.setState(({ threadIds }) => ({
      threadIds: new Set([...threadIds].filter((id) => !copiedThreadIds.includes(id))),
    }));
  }
  suspectedDuplicateOf = null;
  sweep();
}

/** Closes this page's Warp shells of a draft that's gone. It stays listed until the server agrees. */
async function closeWarpDraft(threadId: string) {
  if (closing.has(threadId) || !canClose(threadId)) return;
  closing.add(threadId);
  try {
    await lockCheck;
    const page =
      suspectedDuplicateOf === null ? (reportedTabId ?? sessionStorage.getItem(TAB_ID_KEY)) : null;
    if (!page || !canClose(threadId)) return;
    const status = await fetch(`/api/warp/drafts/${encodeURIComponent(threadId)}/close`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ page }),
      signal: AbortSignal.timeout(CLOSE_TIMEOUT_MS),
    }).then(
      (response) => response.status,
      () => 0,
    );
    // A bad id or page doesn't get better with a retry
    if ((status >= 200 && status < 300) || status === 400) removeWarpDraft(threadId);
  } finally {
    closing.delete(threadId);
  }
}

function sweep() {
  for (const threadId of useWarpDraftList.getState().threadIds) void closeWarpDraft(threadId);
}

/**
 * The host page made a set for a draft. Its shells close once they've had time to spawn, if the
 * draft is gone by then, and any close asked for meanwhile waits for that.
 */
export function listWarpDraft(threadId: string) {
  addWarpDraft(threadId);
  settling.add(threadId);
  setTimeout(() => {
    settling.delete(threadId);
    void closeWarpDraft(threadId);
  }, SHOWN_SETTLE_MS);
}

/**
 * Holds a discarded draft's shells until its undo notice ends. Call before the draft is cleared.
 * Also for a draft not listed yet, whose set the host page may still make.
 */
export function beginWarpDraftDiscard(threadId: string) {
  discarding.add(threadId);
}

export function endWarpDraftDiscard(threadId: string, committed: boolean) {
  discarding.delete(threadId);
  if (committed) void closeWarpDraft(threadId);
}

/**
 * Closes a listed draft's shells when it leaves the draft store other than by being sent or
 * discarded, and at startup and every 5 minutes for listed drafts that are gone. The store loads
 * synchronously with its module, so the first sweep sees it.
 */
export function startWarpDraftCleanup(): () => void {
  suspectedDuplicateOf = null;
  reportedTabId = null;
  copiedThreadIds = [...useWarpDraftList.getState().threadIds];
  lockCheck = checkDuplicateTab();
  const unsubscribe = useComposerDraftStore.subscribe((state, previous) => {
    if (state.draftThreadsByThreadKey === previous.draftThreadsByThreadKey) return;
    for (const [key, session] of Object.entries(previous.draftThreadsByThreadKey)) {
      if (key in state.draftThreadsByThreadKey || session.promotedTo != null) continue;
      void closeWarpDraft(session.threadId);
    }
  });
  sweep();
  const retry = setInterval(sweep, RETRY_MS);
  return () => {
    unsubscribe();
    clearInterval(retry);
  };
}
