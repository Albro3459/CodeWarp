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

    setWarpThread("thread-a", "/repo");
    setWarpThread("thread-b", "/repo");
    setWarpThread("thread-b", "/repo");
    setWarpThread("thread-b", "/repo/worktree");
    onMessage({ source: contentWindow, origin: ORIGIN, data: { type: "warp-ready" } });

    expect(posted.filter((message) => message.type === "warp-thread")).toEqual([
      { type: "warp-thread", key: "thread-a", cwd: "/repo" },
      { type: "warp-thread", key: "thread-b", cwd: "/repo" },
      { type: "warp-thread", key: "thread-b", cwd: "/repo/worktree" },
      { type: "warp-thread", key: "thread-b", cwd: "/repo/worktree" },
    ]);
  });
});
