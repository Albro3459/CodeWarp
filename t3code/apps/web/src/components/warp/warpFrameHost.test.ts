import { expect, it, vi } from "vite-plus/test";

import { restoreWarpLayout } from "./warpFrameHost";

it("keeps the current tab until restore succeeds, then reloads with the new id", async () => {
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
