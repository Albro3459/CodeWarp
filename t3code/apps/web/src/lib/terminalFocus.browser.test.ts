import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";

import {
  consumePendingTerminalFocus,
  focusTerminal,
  focusTerminalOnNavigation,
  focusTerminalViewport,
  registerTerminalFocusTarget,
  restoreFocusOnThreadEnter,
} from "./terminalFocus";

// The drawer's collapsed shape: a 0fr grid row that clips the viewport, which
// stays focusable, around a surface whose input refuses focus while hidden.
function mountClippedViewport() {
  const drawer = document.createElement("div");
  drawer.style.cssText = "display:grid;grid-template-rows:0fr;overflow:clip";
  const clip = document.createElement("div");
  clip.style.cssText = "min-height:0;overflow:clip";
  const mount = document.createElement("div");
  mount.tabIndex = -1;
  const input = document.createElement("textarea");
  mount.append(input);
  clip.append(mount);
  drawer.append(clip);
  document.body.append(drawer);
  const state = { visible: false };
  const surface = {
    focus() {
      if (state.visible) input.focus({ preventScroll: true });
    },
  };
  const focus = () =>
    focusTerminalViewport({ mount, surface, canOperate: true, visible: state.visible });
  return {
    input,
    state,
    focus,
    [Symbol.dispose]: () => drawer.remove(),
  };
}

describe("focusTerminalViewport", () => {
  it("keeps a request made while the drawer is hidden until it shows", () => {
    const ref = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("hidden-drawer"));
    using viewport = mountClippedViewport();
    const unregister = registerTerminalFocusTarget({
      threadRef: ref,
      terminalId: "a",
      focus: viewport.focus,
    });
    using _unregister = { [Symbol.dispose]: unregister };

    focusTerminal(ref, "a");
    viewport.state.visible = true;
    consumePendingTerminalFocus(ref, "a");

    expect(document.activeElement).toBe(viewport.input);
  });
});

function enterOtherThread(threadId: string) {
  restoreFocusOnThreadEnter(scopeThreadRef(EnvironmentId.make("env"), ThreadId.make(threadId)), {
    root: document.createElement("div"),
    focusComposer: () => {},
  })();
}

function mountThread(threadId: string, environmentId = "env") {
  const ref = scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId));
  const root = document.createElement("div");
  const composer = document.createElement("textarea");
  composer.ariaLabel = "Composer";
  composer.dataset.workspaceArea = "composer";
  root.append(composer);
  document.body.append(root);
  const drawerState = { visible: true };
  const mountTerminal = (id: string) => {
    const input = document.createElement("textarea");
    input.ariaLabel = id;
    root.append(input);
    const unregister = registerTerminalFocusTarget({
      threadRef: ref,
      terminalId: id,
      element: input,
      focus: () => {
        if (id === "drawer" && !drawerState.visible) return false;
        input.focus();
        return document.activeElement === input;
      },
    });
    return {
      input,
      [Symbol.dispose]() {
        unregister();
        input.remove();
      },
    };
  };
  useTerminalUiStateStore.getState().ensureTerminal(ref, "drawer", { open: true, active: true });
  useRightPanelStore.getState().openTerminal(ref, "panel");
  return {
    ref,
    root,
    composer,
    drawerState,
    mountTerminal,
    enter: (focusWarp: (() => boolean) | null = null) =>
      restoreFocusOnThreadEnter(ref, { root, focusComposer: () => composer.focus(), focusWarp }),
    [Symbol.dispose]: () => root.remove(),
  };
}

describe("thread focus restoration", () => {
  it.each(["composer", "drawer", "panel", "remounted composer"] as const)(
    "restores %s focus when returning to a thread with both terminals open",
    (control) => {
      using thread = mountThread(`return-${control}`);
      using drawer = thread.mountTerminal("drawer");
      using panel = thread.mountTerminal("panel");
      const leave = thread.enter();
      if (control === "panel") document.body.append(panel.input);
      const remount = control === "remounted composer";
      const initial =
        control === "composer" || remount
          ? thread.composer
          : control === "drawer"
            ? drawer.input
            : panel.input;
      initial.focus();
      expect(document.activeElement).toBe(initial);
      if (remount) focusTerminal(thread.ref, "not-ready");
      leave();
      thread.root.hidden = true;
      if (!remount) enterOtherThread("other-thread");
      drawer[Symbol.dispose]();
      panel[Symbol.dispose]();
      if (remount) thread.root.remove();
      using remountedThread = remount ? mountThread(`return-${control}`) : undefined;
      const returnedThread = remountedThread ?? thread;
      returnedThread.root.hidden = false;
      using remountedDrawer = returnedThread.mountTerminal("drawer");
      using remountedPanel = returnedThread.mountTerminal("panel");
      if (control === "panel") document.body.append(remountedPanel.input);
      using _leave = { [Symbol.dispose]: returnedThread.enter() };
      const expected =
        control === "composer" || remount
          ? returnedThread.composer
          : control === "drawer"
            ? remountedDrawer.input
            : remountedPanel.input;

      expect(document.activeElement).toBe(expected);
    },
  );

  it("keeps an explicit terminal navigation request ahead of remembered composer focus", () => {
    using thread = mountThread("explicit-reveal");
    using _drawer = thread.mountTerminal("drawer");
    using panel = thread.mountTerminal("panel");
    const leave = thread.enter();
    thread.composer.focus();
    leave();
    enterOtherThread("before-reveal");

    focusTerminalOnNavigation(thread.ref, "panel");
    using _leave = { [Symbol.dispose]: thread.enter() };

    expect(document.activeElement).toBe(panel.input);
  });

  // Warp's iframe sits on document.body, outside the thread's root
  async function mountWarpFrame() {
    const frame = document.createElement("iframe");
    frame.setAttribute("data-warp-frame", "");
    frame.srcdoc = '<textarea style="width:100%;height:100%"></textarea>';
    const loaded = new Promise((resolve) =>
      frame.addEventListener("load", resolve, { once: true }),
    );
    document.body.append(frame);
    await loaded;
    return { frame, [Symbol.dispose]: () => frame.remove() };
  }

  it("asks Warp for the focus when returning to a thread that was typing in it", async () => {
    using thread = mountThread("return-warp");
    using _drawer = thread.mountTerminal("drawer");
    using warp = await mountWarpFrame();
    useRightPanelStore.getState().open(thread.ref, "warp");
    const leave = thread.enter();
    // A click into the frame fires no focusin on this document, only a blur on its window
    await userEvent.click(warp.frame);
    await expect.poll(() => document.activeElement).toBe(warp.frame);
    leave();
    enterOtherThread("away-from-warp");
    thread.composer.focus();

    let warpRequests = 0;
    const requestWarp = () => {
      warpRequests++;
      return true;
    };
    using _leave = { [Symbol.dispose]: thread.enter(requestWarp) };

    expect(warpRequests).toBe(1);
    expect(document.activeElement).toBe(thread.composer);
  });

  it.each(["hidden", "unavailable"] as const)(
    "focuses the drawer instead when Warp was last focused but is %s",
    async (reason) => {
      using thread = mountThread(`return-warp-${reason}`);
      using drawer = thread.mountTerminal("drawer");
      using warp = await mountWarpFrame();
      useRightPanelStore.getState().open(thread.ref, "warp");
      const leave = thread.enter();
      await userEvent.click(warp.frame);
      await expect.poll(() => document.activeElement).toBe(warp.frame);
      leave();
      enterOtherThread(`away-from-warp-${reason}`);
      if (reason === "hidden") useRightPanelStore.getState().close(thread.ref);

      let warpRequests = 0;
      const requestWarp = () => {
        warpRequests++;
        return true;
      };
      using _leave = {
        // An unavailable Warp turns the request down
        [Symbol.dispose]: thread.enter(reason === "hidden" ? requestWarp : () => false),
      };

      expect(warpRequests).toBe(0);
      expect(document.activeElement).toBe(drawer.input);
    },
  );

  it("falls back to the composer when the remembered drawer terminal was closed", () => {
    using thread = mountThread("closed-remembered");
    using drawer = thread.mountTerminal("drawer");
    const leave = thread.enter();
    expect(document.activeElement).toBe(drawer.input);
    leave();
    useTerminalUiStateStore.getState().setTerminalOpen(thread.ref, false);
    thread.drawerState.visible = false;
    using _leave = { [Symbol.dispose]: thread.enter() };

    expect(document.activeElement).toBe(thread.composer);
  });

  it.each(["focus", "keydown", "pointerdown"] as const)(
    "cancels a waiting terminal focus request on composer %s before mount",
    (interaction) => {
      using thread = mountThread(`cancel-pending-${interaction}`);
      using _leave = { [Symbol.dispose]: thread.enter() };
      if (interaction !== "focus") thread.composer.focus();

      focusTerminal(thread.ref, "drawer");
      if (interaction === "focus") {
        thread.composer.focus();
      } else if (interaction === "keydown") {
        thread.composer.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      } else {
        thread.composer.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      }

      using drawer = thread.mountTerminal("drawer");
      expect(document.activeElement).toBe(thread.composer);
      expect(document.activeElement).not.toBe(drawer.input);
    },
  );
});
