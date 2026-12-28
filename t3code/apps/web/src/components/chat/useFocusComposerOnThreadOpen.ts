import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { restoreFocusOnThreadEnter } from "../../lib/terminalFocus";
import { canReturnFocusTo, requestWorkspaceFocus } from "../../lib/workspaceFocus";

/** Restores thread focus as soon as the composer mounts. */
export function useFocusComposerOnThreadOpen(
  threadRef: ScopedThreadRef | null,
  root: HTMLElement | null,
  enabled: boolean,
  terminalOpen: boolean,
  focusComposer: () => void,
  /** Asks Warp for the thread's focus, and returns a cancel for the request */
  focusWarp: (threadRef: ScopedThreadRef) => () => void,
  /** Read as focus is restored, so a change alone never moves the focus */
  warpAvailable: boolean,
) {
  const isWarpAvailable = useStableCallback(() => warpAvailable);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restores DOM focus on thread entry and after the drawer opens or closes
  useEffect(() => {
    if (!threadRef || !enabled || !root) return;
    let frame: number | undefined;
    let cancelWarpFocus: (() => void) | undefined;
    // Keep focus on a sidebar rename input or the draft project picker trigger.
    const keepsFocus = () =>
      root.ownerDocument.activeElement?.matches(
        "[data-sidebar-row] input, [data-draft-project-trigger]",
      ) === true;
    const leave = restoreFocusOnThreadEnter(threadRef, {
      root,
      focusComposer: (sideChatId) => {
        if (keepsFocus()) return;
        // Thread pop-outs leave conversation tabs in the main window.
        if (sideChatId && root.ownerDocument === document) {
          if (window.matchMedia("(pointer: coarse)").matches) return;
          const selector = `[data-side-chat-pane="${CSS.escape(sideChatId)}"] [data-workspace-area="composer"] [contenteditable="true"]`;
          const editor = document.querySelector<HTMLElement>(selector);
          if (editor && canReturnFocusTo(editor)) {
            editor.focus({ preventScroll: true });
            if (document.activeElement === editor) return;
          }
          requestWorkspaceFocus({ area: "panel", selector });
          return;
        }
        focusComposer();
      },
      focusWarp: () => {
        if (!isWarpAvailable()) return false;
        frame = window.requestAnimationFrame(() => {
          if (!keepsFocus()) cancelWarpFocus = focusWarp(threadRef);
        });
        return true;
      },
    });
    return () => {
      leave();
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      cancelWarpFocus?.();
    };
  }, [
    threadRef,
    root,
    enabled,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Drawer visibility changes also restore focus after explicit open/close actions.
    terminalOpen,
    focusComposer,
    focusWarp,
    isWarpAvailable,
  ]);
}
