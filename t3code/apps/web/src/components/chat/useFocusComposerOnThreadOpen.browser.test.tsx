import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { useFocusComposerOnThreadOpen } from "./useFocusComposerOnThreadOpen";

const threadRef = (threadId: string) =>
  scopeThreadRef(EnvironmentId.make("rename"), ThreadId.make(threadId));

function ThreadProbe(props: {
  threadId: string;
  focusWarp?: () => () => void;
  warpAvailable?: boolean;
}) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  // The React Compiler keeps this ref while the thread stays the same
  const ref = threadRef(props.threadId);
  useFocusComposerOnThreadOpen(
    ref,
    root,
    true,
    false,
    () => composerRef.current?.focus(),
    props.focusWarp ?? (() => () => {}),
    props.warpAvailable ?? false,
  );
  return (
    <div ref={setRoot}>
      <div data-sidebar-row="thread:beta">
        <input aria-label="Thread title" />
      </div>
      <input aria-label="Search" />
      <textarea aria-label="Message" ref={composerRef} />
    </div>
  );
}

// Warp's iframe sits on document.body, outside the thread's root
function mountWarpFrame() {
  const frame = document.createElement("iframe");
  frame.setAttribute("data-warp-frame", "");
  document.body.append(frame);
  return { frame, [Symbol.dispose]: () => frame.remove() };
}

// regression: #27195 double-clicking another thread's row lost its rename field to the composer
it("keeps the sidebar rename input when a double-click opens another thread", async () => {
  // Focus lands immediately on mount and must not steal a rename input on the next frame either.
  using _frames = fakeTimers();
  await using screen = await render(<ThreadProbe threadId="alpha" />, {
    // A bare hook probe; nothing here navigates.
    router: false,
  });
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }).element());

  const renameInput = screen.getByRole("textbox", { name: "Thread title" });
  renameInput.element().focus();
  await screen.rerender(<ThreadProbe threadId="beta" />);
  await act(() => vi.advanceTimersToNextFrame());
  await expect.element(renameInput).toHaveFocus();
});

it("keeps the sidebar rename input when a double-click returns to a thread typing in Warp", async () => {
  using _frames = fakeTimers();
  using warp = mountWarpFrame();
  useRightPanelStore.getState().open(threadRef("warp-alpha"), "warp");
  using _panel = {
    [Symbol.dispose]: () => useRightPanelStore.getState().removeThread(threadRef("warp-alpha")),
  };
  const focusWarp = vi.fn(() => () => {});
  await using screen = await render(
    <ThreadProbe threadId="warp-alpha" focusWarp={focusWarp} warpAvailable />,
    { router: false },
  );
  await act(() => vi.advanceTimersToNextFrame());
  warp.frame.focus();
  await screen.rerender(<ThreadProbe threadId="warp-beta" focusWarp={focusWarp} warpAvailable />);
  await act(() => vi.advanceTimersToNextFrame());

  const renameInput = screen.getByRole("textbox", { name: "Thread title" });
  renameInput.element().focus();
  await screen.rerender(<ThreadProbe threadId="warp-alpha" focusWarp={focusWarp} warpAvailable />);
  await act(() => vi.advanceTimersToNextFrame());

  expect(focusWarp).not.toHaveBeenCalled();
  await expect.element(renameInput).toHaveFocus();

  // Without the rename field, Warp gets the request
  warp.frame.focus();
  await screen.rerender(<ThreadProbe threadId="warp-beta" focusWarp={focusWarp} warpAvailable />);
  await act(() => vi.advanceTimersToNextFrame());
  await screen.rerender(<ThreadProbe threadId="warp-alpha" focusWarp={focusWarp} warpAvailable />);
  await act(() => vi.advanceTimersToNextFrame());
  expect(focusWarp).toHaveBeenCalledTimes(1);
});

it("leaves the focus alone when Warp becomes unavailable or available again", async () => {
  using _frames = fakeTimers();
  await using screen = await render(<ThreadProbe threadId="toggle" warpAvailable />, {
    router: false,
  });
  await act(() => vi.advanceTimersToNextFrame());
  const search = screen.getByRole("textbox", { name: "Search" });
  search.element().focus();

  // A failed session fetch, during a server restart, briefly takes terminal access away
  await screen.rerender(<ThreadProbe threadId="toggle" warpAvailable={false} />);
  await act(() => vi.advanceTimersToNextFrame());
  await screen.rerender(<ThreadProbe threadId="toggle" warpAvailable />);
  await act(() => vi.advanceTimersToNextFrame());

  await expect.element(search).toHaveFocus();
});
