import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { msg, T, useMessages } from "gt-react";
import { TerminalSquare } from "lucide-react";
import { use, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";

import { observeResize } from "../../lib/observeResize";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import {
  ensureWarpFrame,
  getWarpFrameStatus,
  presentWarpFrame,
  setWarpFileOpener,
  setWarpRoutedKeys,
  setWarpThread,
  subscribeWarpFrame,
  type WarpBox,
  type WarpFrameStatus,
} from "./warpFrameHost";
import { warpRoutedShortcuts } from "./warpSurface.logic";
import { openFile } from "../files/openFile";

const STATUS_MESSAGES: Partial<Record<WarpFrameStatus, string>> = {
  "not-configured": msg("This server has no Warp bundle configured."),
  "not-allowed": msg("This session cannot open Warp. It needs terminal access."),
  failed: msg("Could not reach Warp on this server."),
};
// The sheet's slide-in moves the slot without resizing anything, so follow it frame by frame
const FOLLOW_SETTLED_FRAMES = 4;
const FOLLOW_MAX_FRAMES = 90;

const rounded = (rect: DOMRect): WarpBox => ({
  x: Math.round(rect.x),
  y: Math.round(rect.y),
  width: Math.max(1, Math.round(rect.width)),
  height: Math.max(1, Math.round(rect.height)),
});

function intersect(a: WarpBox, b: WarpBox): WarpBox {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
  };
}

export default function WarpSurface(props: {
  readonly threadRef: ScopedThreadRef;
  readonly isDraft: boolean;
  /** The thread's workspace root, which the file surface also opens relative paths against */
  readonly cwd: string | null;
  readonly visible: boolean;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly disabledReason: string | null;
}) {
  const { threadRef, isDraft, cwd, keybindings, disabledReason } = props;
  const threadKey = threadRef.threadId;
  const messages = useMessages();
  const background = use(BackgroundThreadContext);
  const status = useSyncExternalStore(subscribeWarpFrame, getWarpFrameStatus);
  const shown = props.visible && !background && disabledReason === null && status === "ready";
  const shownRef = useRef(shown);
  const updateRef = useRef<((follow: boolean) => void) | null>(null);

  // The iframe lives on document.body for the whole tab, so this slot only reports its place
  const attachSlot = (element: HTMLDivElement) => {
    const owner = Symbol("warp-slot");
    const shell = element.closest<HTMLElement>("[data-preview-panel-mode]");
    let frameId = 0;
    let last = "";
    const measure = () => {
      const rect = shownRef.current ? element.getBoundingClientRect() : null;
      if (!rect || rect.width === 0 || rect.height === 0) {
        presentWarpFrame(owner, null);
        return "";
      }
      let box = rounded(rect);
      // The resize handle straddles the panel's edge, and a frame over it would take the press
      // (only where it overlaps the slot's edge: while the panel opens, the clip below hides it)
      const handleRect = shell
        ?.querySelector(':scope > [role="separator"]')
        ?.getBoundingClientRect();
      if (handleRect && handleRect.left <= box.x && handleRect.right > box.x) {
        const right = Math.round(handleRect.right);
        box = { ...box, x: right, width: Math.max(1, box.x + box.width - right) };
      }
      presentWarpFrame(owner, {
        rect: box,
        clip: shell ? intersect(box, rounded(shell.getBoundingClientRect())) : box,
        zIndex: shell?.dataset.previewPanelMode === "sheet" ? 47 : 30,
        // useResizableWidth turns transitions off on the shell for the length of a drag
        keepSize: shell?.style.transitionProperty === "none",
      });
      return `${box.x},${box.y},${box.width},${box.height}`;
    };
    const follow = (frames: number, settled: number) => {
      const key = measure();
      const nextSettled = key === last ? settled + 1 : 0;
      last = key;
      frameId =
        nextSettled < FOLLOW_SETTLED_FRAMES && frames < FOLLOW_MAX_FRAMES
          ? requestAnimationFrame(() => follow(frames + 1, nextSettled))
          : 0;
    };
    const update = (startFollowing = false) => {
      if (startFollowing) {
        cancelAnimationFrame(frameId);
        follow(0, 0);
      } else if (frameId === 0) {
        measure();
      }
    };
    updateRef.current = update;
    update(true);
    const onChange = () => update();
    const observed: Element[] = [element];
    if (shell) observed.push(shell);
    observed.push(...document.querySelectorAll('[data-slot="sidebar-gap"]'));
    const stopObserving = observeResize(observed, onChange);
    // A drag ends by clearing the shell's transition-property, which resizes nothing
    const styleObserver = new MutationObserver(onChange);
    if (shell) styleObserver.observe(shell, { attributes: true, attributeFilter: ["style"] });
    window.addEventListener("resize", onChange);
    window.addEventListener("scroll", onChange, true);
    return () => {
      cancelAnimationFrame(frameId);
      stopObserving();
      styleObserver.disconnect();
      window.removeEventListener("resize", onChange);
      window.removeEventListener("scroll", onChange, true);
      if (updateRef.current === update) updateRef.current = null;
      presentWarpFrame(owner, null);
    };
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shows or hides the iframe on document.body, which React does not render
  useLayoutEffect(() => {
    const becameShown = shown && !shownRef.current;
    shownRef.current = shown;
    updateRef.current?.(becameShown);
  }, [shown]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates the shared iframe the first time Warp opens, after the server check
  useEffect(() => {
    if (disabledReason === null) ensureWarpFrame();
  }, [disabledReason]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells Warp's page which thread's tabs to show and where new tabs start, also before it first shows, since its first tab starts there
  useEffect(() => {
    if (disabledReason === null) setWarpThread(threadKey, cwd, isDraft);
  }, [threadKey, isDraft, cwd, disabledReason]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- file links clicked in the shared iframe open in this thread's file surface
  useEffect(() => {
    if (disabledReason !== null) return;
    return setWarpFileOpener((target, line) => openFile(threadRef, target, line));
  }, [threadRef, disabledReason]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells Warp's page which chords to send back to T3
  useEffect(() => {
    setWarpRoutedKeys(warpRoutedShortcuts(keybindings, navigator.platform));
  }, [keybindings]);

  const statusMessage = STATUS_MESSAGES[status];
  const message = disabledReason ?? (statusMessage ? messages(statusMessage) : undefined);
  return (
    <div ref={attachSlot} data-warp-slot data-testid="warp-slot" className="flex min-h-0 flex-1">
      {message ? (
        <Empty className="min-h-0 justify-center-safe">
          <EmptyMedia variant="icon">
            <TerminalSquare />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              <T>Warp unavailable</T>
            </EmptyTitle>
            <EmptyDescription>{message}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
    </div>
  );
}
