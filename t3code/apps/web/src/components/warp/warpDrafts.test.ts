import { afterEach, describe, expect, it, vi } from "vite-plus/test";

// The list loads once, when the module does, so each case is a fresh page load
async function loadPage(session: Map<string, string>) {
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => session.get(key) ?? null,
    setItem: (key: string, value: string) => session.set(key, value),
  });
  vi.resetModules();
  return import("./warpDrafts");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useWarpDraftList", () => {
  it("keeps the page's drafts across a reload", async () => {
    const session = new Map<string, string>();
    const first = await loadPage(session);
    first.addWarpDraft("thread-a");
    first.addWarpDraft("thread-b");
    first.removeWarpDraft("thread-a");

    const reloaded = await loadPage(session);
    expect([...reloaded.useWarpDraftList.getState().threadIds]).toEqual(["thread-b"]);
  });

  it("starts from the usable ids of a damaged list", async () => {
    for (const [stored, expected] of [
      ['["thread-a", 3, null, "thread-b"]', ["thread-a", "thread-b"]],
      ['{"thread-a": true}', []],
      ["not json", []],
    ] as const) {
      const page = await loadPage(new Map([["warp:drafts", stored]]));
      expect([...page.useWarpDraftList.getState().threadIds]).toEqual(expected);
    }
  });
});
