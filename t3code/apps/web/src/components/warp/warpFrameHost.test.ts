import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ensureWarpFrame,
  getWarpFrameStatus,
  setWarpThread,
  subscribeWarpFrame,
} from "./warpFrameHost";

const ORIGIN = "http://t3.test";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("setWarpThread", () => {
  it("posts every thread switch, also between threads in one folder, and the latest on warp-ready", async () => {
    const posted: Array<{ type: string }> = [];
    const contentWindow = { postMessage: (message: { type: string }) => posted.push(message) };
    const frame = { style: {}, contentWindow, setAttribute: () => {} };
    let onMessage: (event: object) => void = () => {};
    vi.stubGlobal("location", { origin: ORIGIN });
    vi.stubGlobal("window", {
      addEventListener: (type: string, listener: (event: object) => void) => {
        if (type === "message") onMessage = listener;
      },
      removeEventListener: () => {},
    });
    vi.stubGlobal("document", {
      createElement: () => frame,
      body: { append: () => {} },
      activeElement: null,
    });
    vi.stubGlobal("fetch", async () => ({ status: 200 }));
    const ready = new Promise<void>((resolve) =>
      subscribeWarpFrame(() => {
        if (getWarpFrameStatus() === "ready") resolve();
      }),
    );
    ensureWarpFrame();
    await ready;

    setWarpThread("thread-a", "/repo", false);
    setWarpThread("thread-b", "/repo", false);
    setWarpThread("thread-b", "/repo", false);
    setWarpThread("thread-b", "/repo/worktree", false);
    onMessage({ source: contentWindow, origin: ORIGIN, data: { type: "warp-ready" } });

    expect(posted.filter((message) => message.type === "warp-thread")).toEqual([
      { type: "warp-thread", key: "thread-a", cwd: "/repo" },
      { type: "warp-thread", key: "thread-b", cwd: "/repo" },
      { type: "warp-thread", key: "thread-b", cwd: "/repo/worktree" },
      { type: "warp-thread", key: "thread-b", cwd: "/repo/worktree" },
    ]);
  });
});

describe("Warp drafts on the host page", () => {
  // A fresh frame host, store and draft list, as on a new page
  async function loadPage() {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("t3code.warpFrameHost")];
    // Node 26 has its own sessionStorage, which would carry the list over from earlier tests
    const session = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => session.set(key, value),
    });
    vi.resetModules();
    const host = await import("./warpFrameHost");
    const drafts = await import("./warpDrafts");
    const cleanup = await import("./warpDraftCleanup");
    const { DraftId, useComposerDraftStore } = await import("../../composerDraftStore");
    const posted: Array<{ type: string; key?: string }> = [];
    const contentWindow = { postMessage: (message: { type: string }) => posted.push(message) };
    const focuses: string[] = [];
    const frame = {
      style: {},
      contentWindow,
      setAttribute: () => {},
      focus: () => focuses.push(String(posted.findLast((m) => m.type === "warp-thread")?.key)),
    };
    let onMessage: (event: object) => void = () => {};
    const listeners = new Map<string, (event: object) => void>();
    vi.stubGlobal("location", { origin: ORIGIN });
    vi.stubGlobal("window", {
      addEventListener: (type: string, listener: (event: object) => void) => {
        if (type === "message") onMessage = listener;
        else listeners.set(type, listener);
      },
      removeEventListener: (type: string, listener: (event: object) => void) => {
        if (listeners.get(type) === listener) listeners.delete(type);
      },
    });
    vi.stubGlobal("document", {
      createElement: () => frame,
      body: { append: () => {} },
      activeElement: null,
    });
    vi.stubGlobal("fetch", async () => ({ status: 200 }));
    const ready = new Promise<void>((resolve) =>
      host.subscribeWarpFrame(() => {
        if (host.getWarpFrameStatus() === "ready") resolve();
      }),
    );
    host.ensureWarpFrame();
    await ready;
    const projectRef = scopeProjectRef(
      EnvironmentId.make("environment-local"),
      ProjectId.make("project-1"),
    );
    const closes: string[] = [];
    return {
      host,
      cleanup,
      store: useComposerDraftStore,
      session,
      closes,
      focuses,
      addDraft: (draftId: string, threadId: string) =>
        useComposerDraftStore
          .getState()
          .setProjectDraftThreadId(projectRef, DraftId.make(draftId), {
            threadId: ThreadId.make(threadId),
          }),
      removeDraft: (draftId: string) =>
        useComposerDraftStore.getState().clearDraftThread(DraftId.make(draftId)),
      // A Warp tab id, no Web Locks, and a server that closes every draft it's asked to
      stubServer: () => {
        session.set("warp:tab-id", "tab-original");
        vi.stubGlobal("navigator", {});
        vi.stubGlobal("fetch", async (url: string) => {
          closes.push(url);
          return new Response(null, { status: 204 });
        });
      },
      listed: () => [...drafts.useWarpDraftList.getState().threadIds],
      threadPosts: () => posted.filter((message) => message.type === "warp-thread"),
      posts: () => posted,
      send: (data: object) => onMessage({ source: contentWindow, origin: ORIGIN, data }),
      frame,
      /** A click or key on T3's page, aimed at `target` */
      input: (type: "pointerdown" | "keydown", target: object) => listeners.get(type)?.({ target }),
    };
  }

  it("lists a draft once the host page shows it, and never a thread", async () => {
    const page = await loadPage();

    page.host.setWarpThread("thread-draft", "/repo", true);
    page.host.setWarpThread("thread-server", "/repo", false);
    expect(page.threadPosts()).toHaveLength(2);
    expect(page.listed()).toEqual([]);

    page.send({ type: "warp-thread-shown", key: "thread-server" });
    page.send({ type: "warp-thread-shown", key: "thread-never-posted" });
    expect(page.listed()).toEqual([]);
    page.send({ type: "warp-thread-shown", key: "thread-draft" });
    expect(page.listed()).toEqual(["thread-draft"]);
  });

  it("hands the key of a clicked hidden thread's notification to the open handler", async () => {
    const page = await loadPage();
    const opened: string[] = [];
    page.host.setWarpOpenThreadHandler((key) => {
      opened.push(key);
      return true;
    });

    page.send({ type: "warp-open-thread", key: "thread-hidden" });
    page.send({ type: "warp-open-thread", key: 7 });
    expect(opened).toEqual(["thread-hidden"]);
  });

  it("hands Warp's window focus to its handler", async () => {
    const page = await loadPage();
    let focused = 0;
    page.host.setWarpWindowFocusHandler(() => {
      focused += 1;
    });

    page.send({ type: "warp-window-focus" });
    expect(focused).toBe(1);
  });

  it("hands a valid warp-notify to its handler, and a click opens the thread on the pane", async () => {
    const page = await loadPage();
    const opened: string[] = [];
    const notified: Array<{ key: string; paneId: string }> = [];
    page.host.setWarpOpenThreadHandler((key) => {
      opened.push(key);
      return true;
    });
    page.host.setWarpNotifyHandler((event) => notified.push(event));
    const notify = {
      type: "warp-notify",
      key: "thread-a",
      pane: "0a1b",
      kind: "needs-attention",
      title: "sudo",
      body: "Password:",
      paneShown: true,
    };

    page.send(notify);
    page.send({ ...notify, kind: "agent" });
    expect(notified).toEqual([
      {
        key: "thread-a",
        paneId: "0a1b",
        kind: "needs-attention",
        title: "sudo",
        body: "Password:",
        paneShown: true,
      },
    ]);

    page.host.openWarpPane("thread-a", "0a1b");
    expect(opened).toEqual(["thread-a"]);
    expect(page.posts().at(-1)).toEqual({
      type: "warp-focus-pane",
      key: "thread-a",
      pane: "0a1b",
    });

    const posted = page.posts().length;
    page.host.setWarpOpenThreadHandler(() => false);
    page.host.openWarpPane("thread-gone", "0a1b");
    expect(page.posts()).toHaveLength(posted);
  });

  it("focuses Warp for a thread only once it's told that thread", async () => {
    const page = await loadPage();
    const rect = { x: 0, y: 0, width: 800, height: 600 };
    page.host.setWarpThread("thread-shown", "/repo", false);
    page.host.presentWarpFrame(Symbol("slot"), { rect, clip: rect, zIndex: 30, keepSize: false });

    page.host.requestWarpFocusForThread("thread-notified");
    expect(page.focuses).toEqual([]);
    page.host.setWarpThread("thread-notified", "/repo", false);
    expect(page.focuses).toEqual(["thread-notified"]);

    // Already shown, it focuses right away
    page.host.requestWarpFocusForThread("thread-notified");
    expect(page.focuses).toEqual(["thread-notified", "thread-notified"]);
  });

  it("drops a waiting focus request once cancelled, or when you click or type in T3", async () => {
    const page = await loadPage();
    const rect = { x: 0, y: 0, width: 800, height: 600 };
    page.host.setWarpThread("thread-shown", "/repo", false);
    page.host.presentWarpFrame(Symbol("slot"), { rect, clip: rect, zIndex: 30, keepSize: false });

    // Its thread was left before Warp showed it
    page.host.requestWarpFocusForThread("thread-left")();
    page.host.setWarpThread("thread-left", "/repo", false);
    expect(page.focuses).toEqual([]);

    // Keys T3 routes back from Warp are sent to its frame, and keep the request
    page.host.requestWarpFocusForThread("thread-typed");
    page.input("keydown", page.frame);
    page.input("keydown", { tagName: "INPUT" });
    page.host.setWarpThread("thread-typed", "/repo", false);
    expect(page.focuses).toEqual([]);

    page.host.requestWarpFocusForThread("thread-clicked");
    page.input("pointerdown", { tagName: "BUTTON" });
    page.host.setWarpThread("thread-clicked", "/repo", false);
    expect(page.focuses).toEqual([]);

    // A cancel after Warp took the focus changes nothing, and the next request still works
    const cancel = page.host.requestWarpFocusForThread("thread-clicked");
    cancel();
    page.host.requestWarpFocusForThread("thread-next");
    page.host.setWarpThread("thread-next", "/repo", false);
    expect(page.focuses).toEqual(["thread-clicked", "thread-next"]);
  });

  it("doesn't show a gone draft again on warp-ready, and still shows one that exists", async () => {
    const page = await loadPage();
    page.addDraft("draft-1", "thread-draft");
    page.host.setWarpThread("thread-draft", "/repo", true);

    page.send({ type: "warp-ready" });
    expect(page.threadPosts()).toHaveLength(2);
    page.removeDraft("draft-1");
    page.send({ type: "warp-ready" });
    expect(page.threadPosts()).toHaveLength(2);
  });

  it("sends a draft again to a frame that loaded while it was gone", async () => {
    const page = await loadPage();
    page.addDraft("draft-1", "thread-draft");
    page.host.setWarpThread("thread-draft", "/repo", true);
    page.removeDraft("draft-1");
    page.send({ type: "warp-ready" });
    expect(page.threadPosts()).toHaveLength(1);

    page.addDraft("draft-1", "thread-draft");
    page.host.setWarpThread("thread-draft", "/repo", true);
    page.host.setWarpThread("thread-draft", "/repo", true);
    expect(page.threadPosts()).toHaveLength(2);
  });

  it("closes a draft discarded before Warp showed it once its shell has had time to spawn", async () => {
    const page = await loadPage();
    page.stubServer();
    vi.useFakeTimers();
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    using _cleanup = { [Symbol.dispose]: page.cleanup.startWarpDraftCleanup() };
    const closed = () => page.closes.map((url) => url.split("/").at(-2)).toSorted();
    for (const id of ["gone", "undo-early", "undo-late"]) {
      page.addDraft(`draft-${id}`, `thread-${id}`);
      page.host.setWarpThread(`thread-${id}`, "/repo", true);
    }
    page.cleanup.beginWarpDraftDiscard("thread-undo-early");
    page.cleanup.beginWarpDraftDiscard("thread-undo-late");
    for (const id of ["gone", "undo-early", "undo-late"]) page.removeDraft(`draft-${id}`);
    for (const id of ["gone", "undo-early", "undo-late"]) {
      page.send({ type: "warp-thread-shown", key: `thread-${id}` });
    }

    // An undo that ends before the shell spawns still waits for it
    await vi.advanceTimersByTimeAsync(1_000);
    page.cleanup.endWarpDraftDiscard("thread-undo-early", true);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(page.closes).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(closed()).toEqual(["thread-gone", "thread-undo-early"]));
    expect(page.listed()).toEqual(["thread-undo-late"]);

    page.cleanup.endWarpDraftDiscard("thread-undo-late", true);
    await vi.waitFor(() => expect(page.listed()).toEqual([]));
    expect(closed()).toEqual(["thread-gone", "thread-undo-early", "thread-undo-late"]);
  });

  it("hands the host page's claimed tab id to the draft cleanup", async () => {
    const page = await loadPage();
    vi.useFakeTimers();
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    const closes: string[] = [];
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => (key === "warp:tab-id" ? "tab-original" : null),
      setItem: () => {},
    });
    vi.stubGlobal("navigator", {
      locks: {
        request: async () => {
          throw new DOMException("The lock wait timed out", "TimeoutError");
        },
      },
    });
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      closes.push((JSON.parse(init.body) as { page: string }).page);
      return new Response(null, { status: 204 });
    });
    using _cleanup = { [Symbol.dispose]: page.cleanup.startWarpDraftCleanup() };
    page.host.setWarpThread("thread-gone", "/repo", true);
    page.send({ type: "warp-thread-shown", key: "thread-gone" });

    await vi.advanceTimersByTimeAsync(3_000);
    expect(closes).toEqual([]);
    page.send({ type: "warp-ready", tabId: "tab-original" });
    await vi.waitFor(() => expect(page.listed()).toEqual([]));
    expect(closes).toEqual(["tab-original"]);
  });
});

// A fresh frame host, as on a new page. Tests above leave a frame in the shared one
async function freshRestore() {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("t3code.warpFrameHost")];
  vi.resetModules();
  return (await import("./warpFrameHost")).restoreWarpLayout;
}

it("keeps the current tab until restore succeeds, then reloads with the new id", async () => {
  const restoreWarpLayout = await freshRestore();
  let complete!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => {
    complete = resolve;
  });
  using fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((url) =>
      url === "/api/warp/" ? Promise.resolve(new Response(null, { status: 503 })) : response,
    );
  const values = new Map([["warp:tab-id", "tab-current"]]);
  vi.stubGlobal("sessionStorage", {
    setItem: (key: string, value: string) => values.set(key, value),
  });
  vi.stubGlobal("window", new EventTarget());
  try {
    const restoring = restoreWarpLayout("tab-source");
    expect(values.get("warp:tab-id")).toBe("tab-current");
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/api/warp/layout/tab-source/restore",
      expect.objectContaining({ method: "POST", credentials: "same-origin" }),
    );
    complete(Response.json({ tabId: "tab-copy" }));
    await restoring;
    expect(values.get("warp:tab-id")).toBe("tab-copy");
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/warp/",
      expect.objectContaining({ method: "HEAD" }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([401, 403, 404, 400, 500, "network"])(
  "keeps the current layout when restore fails with %s",
  async (failure) => {
    const restoreWarpLayout = await freshRestore();
    using fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() =>
        typeof failure === "string"
          ? Promise.reject(new Error("offline"))
          : Promise.resolve(new Response(null, { status: failure })),
      );
    const setItem = vi.fn();
    vi.stubGlobal("sessionStorage", { setItem });
    try {
      await expect(restoreWarpLayout("tab-source")).rejects.toThrow();
      expect(setItem).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("reports Warp unreachable when the frame loads another page, and on a 404", async () => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("t3code.warpFrameHost")];
  vi.resetModules();
  const host = await import("./warpFrameHost");
  let page: object | null = null;
  const frames: Array<{ onload: () => void; removed: boolean }> = [];
  vi.stubGlobal("location", { origin: ORIGIN });
  vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("document", {
    createElement: () => {
      const frame = {
        style: {},
        setAttribute: () => {},
        onload: () => {},
        removed: false,
        remove: () => (frame.removed = true),
        get contentDocument() {
          return { getElementById: (id: string) => (id === "warp-t3-config" ? page : null) };
        },
      };
      frames.push(frame);
      return frame;
    },
    body: { append: () => {} },
    activeElement: null,
  });
  let status = 200;
  vi.stubGlobal("fetch", async () => ({ status }));
  const settled = () =>
    new Promise<void>((resolve) => {
      const stop = host.subscribeWarpFrame(() => {
        if (host.getWarpFrameStatus() === "checking") return;
        stop();
        resolve();
      });
    });

  const ready = settled();
  host.ensureWarpFrame();
  await ready;
  page = {};
  frames[0]!.onload();
  expect([host.getWarpFrameStatus(), frames[0]!.removed]).toEqual(["ready", false]);
  page = null;
  frames[0]!.onload();
  expect([host.getWarpFrameStatus(), frames[0]!.removed]).toEqual(["failed", true]);

  status = 404;
  const probed = settled();
  host.ensureWarpFrame();
  await probed;
  expect([host.getWarpFrameStatus(), frames.length]).toEqual(["failed", 1]);
});
