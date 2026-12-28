import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { reportWarpTabId, startWarpDraftCleanup } from "./warpDraftCleanup";
import { addWarpDraft, useWarpDraftList } from "./warpDrafts";

const projectRef = scopeProjectRef(
  EnvironmentId.make("environment-local"),
  ProjectId.make("project-1"),
);

function stubPage(input: {
  tabId: string;
  lockHeld?: boolean;
  closeStatus?: (id: string) => number | Promise<number>;
}) {
  const session = new Map([["warp:tab-id", input.tabId]]);
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => session.get(key) ?? null,
    setItem: (key: string, value: string) => session.set(key, value),
  });
  vi.stubGlobal("navigator", {
    locks: {
      request: async (_name: string, _options: object, callback: () => void) => {
        if (input.lockHeld) throw new DOMException("The lock wait timed out", "TimeoutError");
        callback();
      },
    },
  });
  const closes: Array<{ threadId: string; page: string }> = [];
  const signals: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init: { body: string; signal: unknown }) => {
    const threadId = decodeURIComponent(url.split("/").at(-2)!);
    closes.push({ threadId, page: (JSON.parse(init.body) as { page: string }).page });
    signals.push(init.signal);
    return new Response(null, { status: (await input.closeStatus?.(threadId)) ?? 204 });
  });
  return { session, closes, signals };
}

function addDraftSession(draftId: string, threadId: string) {
  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, DraftId.make(draftId), {
    threadId: ThreadId.make(threadId),
  });
}

function removeDraftSession(draftId: string) {
  useComposerDraftStore.getState().clearDraftThread(DraftId.make(draftId));
}

const listed = () => [...useWarpDraftList.getState().threadIds].toSorted();

beforeEach(() => {
  vi.useFakeTimers();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  useWarpDraftList.setState({ threadIds: new Set() });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("startWarpDraftCleanup", () => {
  it("sweeps listed drafts that are gone, keeps failed closes listed and retries them", async () => {
    let failing = true;
    const { closes, signals } = stubPage({
      tabId: "tab-original",
      closeStatus: (id) => (id === "thread-flaky" && failing ? 503 : 204),
    });
    addDraftSession("draft-open", "thread-open");
    for (const id of ["thread-open", "thread-gone", "thread-flaky"]) addWarpDraft(id);
    using _cleanup = { [Symbol.dispose]: startWarpDraftCleanup() };

    await vi.waitFor(() => expect(listed()).toEqual(["thread-flaky", "thread-open"]));
    expect(closes.toSorted((a, b) => a.threadId.localeCompare(b.threadId))).toEqual([
      { threadId: "thread-flaky", page: "tab-original" },
      { threadId: "thread-gone", page: "tab-original" },
    ]);
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);

    failing = false;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(() => expect(listed()).toEqual(["thread-open"]));
    expect(closes.filter((close) => close.threadId === "thread-open")).toEqual([]);
  });

  it("drops a draft the server rejects as a bad request instead of retrying it", async () => {
    const { closes } = stubPage({ tabId: "tab-original", closeStatus: () => 400 });
    addWarpDraft("thread-bad");
    using _cleanup = { [Symbol.dispose]: startWarpDraftCleanup() };

    await vi.waitFor(() => expect(listed()).toEqual([]));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(closes).toEqual([{ threadId: "thread-bad", page: "tab-original" }]);
  });

  it("sends one close at a time per draft when the watcher and the sweep overlap", async () => {
    let respond: (status: number) => void = () => {};
    const { closes } = stubPage({
      tabId: "tab-original",
      closeStatus: () => new Promise<number>((resolve) => (respond = resolve)),
    });
    addDraftSession("draft-slow", "thread-slow");
    addWarpDraft("thread-slow");
    using _cleanup = { [Symbol.dispose]: startWarpDraftCleanup() };

    removeDraftSession("draft-slow");
    await vi.waitFor(() => expect(closes).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(closes).toHaveLength(1);
    respond(204);
    await vi.waitFor(() => expect(listed()).toEqual([]));
  });

  it("closes a removed project's draft right away, and never a draft being sent", async () => {
    const { closes } = stubPage({ tabId: "tab-original" });
    addDraftSession("draft-removed", "thread-removed");
    addDraftSession("draft-sent", "thread-sent");
    addWarpDraft("thread-removed");
    addWarpDraft("thread-sent");
    using _cleanup = { [Symbol.dispose]: startWarpDraftCleanup() };
    const store = useComposerDraftStore.getState();

    store.markDraftThreadPromoting(DraftId.make("draft-sent"));
    store.finalizePromotedDraftThread(DraftId.make("draft-sent"));
    removeDraftSession("draft-removed");

    await vi.waitFor(() => expect(listed()).toEqual(["thread-sent"]));
    expect(closes).toEqual([{ threadId: "thread-removed", page: "tab-original" }]);
  });
});

describe("a page whose tab id another page held at startup", () => {
  async function startSuspected() {
    const page = stubPage({ tabId: "tab-original", lockHeld: true });
    addWarpDraft("thread-copied");
    const stop = startWarpDraftCleanup();
    addDraftSession("draft-new", "thread-new");
    addWarpDraft("thread-new");
    removeDraftSession("draft-new");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(page.closes).toEqual([]);
    expect(listed()).toEqual(["thread-copied", "thread-new"]);
    return { ...page, [Symbol.dispose]: stop };
  }

  it("closes nothing until its host page reports the tab id it claimed", async () => {
    using page = await startSuspected();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(page.closes).toEqual([]);
  });

  it("keeps its list and closes under the same id when the host page kept it, as after a slow reload", async () => {
    using page = await startSuspected();
    reportWarpTabId("tab-original");

    await vi.waitFor(() => expect(listed()).toEqual([]));
    expect(page.closes.toSorted((a, b) => a.threadId.localeCompare(b.threadId))).toEqual([
      { threadId: "thread-copied", page: "tab-original" },
      { threadId: "thread-new", page: "tab-original" },
    ]);
  });

  it("drops the copied list and closes under its own id when the host page took a new one", async () => {
    using page = await startSuspected();
    page.session.set("warp:tab-id", "tab-copy");
    reportWarpTabId("tab-copy");

    await vi.waitFor(() => expect(listed()).toEqual([]));
    expect(page.closes).toEqual([{ threadId: "thread-new", page: "tab-copy" }]);
  });
});
