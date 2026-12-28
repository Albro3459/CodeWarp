import type { KeybindingShortcut } from "@t3tools/contracts/keybindings";
import {
  getWarpSettingsFiles,
  refreshWarpSettingsFiles,
  setWarpSettingsFiles,
} from "./warpSettingsFile";
import { parseWarpSettingsFiles, warpSettingsFileNameOf } from "./warpSettingsFile.logic";
import { hasDraftSession, listWarpDraft, reportWarpTabId } from "./warpDraftCleanup";
import type { ResolvedFileTarget } from "../files/openFile";
import { warpFileTarget, warpRemoteFileTarget, warpRoutedKeyEvent } from "./warpSurface.logic";
import { type WarpNotifyEvent, warpNotifyEvent } from "./warpNotifications.logic";

// One Warp runtime per T3 tab: a single iframe on document.body, never moved, so moving it would
// not reload Warp. Slots report where it should sit, and only "Reload Warp" replaces it.

const WARP_URL = "/api/warp/";
const HIDDEN_OFFSET = -100_000;
const OPEN_LAYERS = ["menu-popup", "popover-popup", "select-popup", "combobox-popup"]
  .map((slot) => `[data-slot="${slot}"][data-open]`)
  .join(",");

export type WarpFrameStatus =
  | "idle"
  | "checking"
  | "ready"
  | "not-configured"
  | "not-allowed"
  | "failed";

export interface WarpBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Opens a workspace-relative or host path, or a file on an SSH host, in the current thread's file surface. */
export type WarpFileOpener = (
  target: string | ResolvedFileTarget,
  line: number | undefined,
) => void;

export interface WarpPresentation {
  readonly rect: WarpBox;
  /** The part of rect the panel shows; the shell clips its content while it animates. */
  readonly clip: WarpBox;
  readonly zIndex: number;
  /** Set during a drag resize, so Warp relays out once at the end instead of every frame. */
  readonly keepSize: boolean;
}

interface WarpFrameState {
  frame: HTMLIFrameElement | null;
  status: WarpFrameStatus;
  checkId: number;
  threadKey: string | null;
  threadIsDraft: boolean;
  /** Whether this frame got the current key. A `warp-thread` with no key would start Warp */
  threadPosted: boolean;
  /** Every key posted, and whether it was a draft's, so `warp-thread-shown` knows what to list */
  postedKeys: Map<string, boolean>;
  cwd: string | null;
  openFile: WarpFileOpener | null;
  routed: Map<string, KeybindingShortcut>;
  hidden: boolean;
  size: { width: number; height: number } | null;
  focusPending: boolean;
  /** When set, the pending focus waits until Warp is told to show this thread */
  focusThreadKey: string | null;
  owners: Map<symbol, { presentation: WarpPresentation; order: number }>;
  nextOrder: number;
  listeners: Set<() => void>;
  /** Opens the thread whose Warp tabs have the key for a notification click. False when it can't */
  openThread: ((key: string) => boolean) | null;
  notify: ((event: WarpNotifyEvent) => void) | null;
  /** Runs when the browser window gets focus back with Warp focused, which T3's window doesn't hear */
  windowFocus: (() => void) | null;
  onMessage: ((event: MessageEvent) => void) | null;
  onBlur: (() => void) | null;
  /** Drops a waiting focus request on a click or key in T3, while one waits */
  onUserInput: ((event: Event) => void) | null;
}

// Kept on window so a dev hot reload of this module keeps the same iframe and listeners
const STATE_KEY = Symbol.for("t3code.warpFrameHost");
const state: WarpFrameState = ((globalThis as { [STATE_KEY]?: WarpFrameState })[STATE_KEY] ??= {
  frame: null,
  status: "idle",
  checkId: 0,
  threadKey: null,
  threadIsDraft: false,
  threadPosted: false,
  postedKeys: new Map(),
  cwd: null,
  openFile: null,
  routed: new Map(),
  hidden: true,
  size: null,
  focusPending: false,
  focusThreadKey: null,
  owners: new Map(),
  nextOrder: 0,
  listeners: new Set(),
  openThread: null,
  notify: null,
  windowFocus: null,
  onMessage: null,
  onBlur: null,
  onUserInput: null,
});

function setStatus(status: WarpFrameStatus) {
  if (state.status === status) return;
  state.status = status;
  for (const listener of state.listeners) listener();
}

export function subscribeWarpFrame(listener: () => void): () => void {
  state.listeners.add(listener);
  return () => state.listeners.delete(listener);
}

export function getWarpFrameStatus(): WarpFrameStatus {
  return state.status;
}

function post(message: object) {
  state.frame?.contentWindow?.postMessage(message, location.origin);
}

function postThread() {
  post({ type: "warp-thread", key: state.threadKey, cwd: state.cwd });
  state.threadPosted = true;
  if (state.threadKey) state.postedKeys.set(state.threadKey, state.threadIsDraft);
}

function postRoutedKeys() {
  post({ type: "warp-routed-keys", keys: [...state.routed.keys()] });
}

function postVisibility() {
  post({ type: "warp-visibility", hidden: state.hidden });
}

function onMessage(event: MessageEvent) {
  const frame = state.frame;
  if (!frame || event.source !== frame.contentWindow || event.origin !== location.origin) return;
  const message = event.data as {
    type?: unknown;
    spec?: unknown;
    key?: unknown;
    tabId?: unknown;
  } | null;
  switch (message?.type) {
    case "warp-ready":
      if (typeof message.tabId === "string") reportWarpTabId(message.tabId);
      setWarpSettingsFiles(
        parseWarpSettingsFiles((message as { settingsFiles?: unknown }).settingsFiles),
      );
      // Sent again after any reload inside the frame. The key outlives its surface, and showing a
      // discarded draft again would start a shell for it
      if (!state.threadIsDraft || !state.threadKey || hasDraftSession(state.threadKey)) {
        postThread();
      } else {
        state.threadPosted = false;
      }
      postRoutedKeys();
      postVisibility();
      break;
    case "warp-thread-shown":
      // The host page made a set for the key, so its draft now has shells to close
      if (typeof message.key === "string" && state.postedKeys.get(message.key)) {
        listWarpDraft(message.key);
      }
      break;
    case "warp-open-thread":
      if (typeof message.key === "string") state.openThread?.(message.key);
      break;
    case "warp-notify": {
      const notifyEvent = warpNotifyEvent(message);
      if (notifyEvent) state.notify?.(notifyEvent);
      break;
    }
    case "warp-window-focus":
      state.windowFocus?.();
      break;
    case "warp-loaded":
      if (document.activeElement === frame) post({ type: "warp-focus" });
      break;
    case "warp-routed-key": {
      const shortcut = typeof message.spec === "string" ? state.routed.get(message.spec) : null;
      // T3's shortcut handlers listen on window and document, and none checks isTrusted
      if (shortcut) {
        frame.dispatchEvent(
          new KeyboardEvent("keydown", warpRoutedKeyEvent(shortcut, navigator.platform)),
        );
      }
      break;
    }
    case "warp-open-file":
    case "warp-reveal-file": {
      const target = warpFileTarget(message, state.cwd);
      if (target) state.openFile?.(target.path, target.line);
      break;
    }
    case "warp-open-remote-file": {
      const target = warpRemoteFileTarget(message);
      if (target) state.openFile?.({ ref: target.ref, label: target.label }, target.line);
      break;
    }
    case "warp-open-settings-file": {
      // One of the files the page reported with warp-ready, which saves through Warp's settings
      const { name, path } = message as { name?: unknown; path?: unknown };
      if (typeof path !== "string") break;
      const fileName = warpSettingsFileNameOf(getWarpSettingsFiles(), path);
      if (fileName !== null && fileName === name) state.openFile?.(path, undefined);
      break;
    }
    case "warp-settings-changed":
      refreshWarpSettingsFiles();
      break;
  }
}

// A click into the frame never reaches T3's document, so menus that close on an outside press
// stay open. The parent window blurs as focus enters the frame
function onBlur() {
  setTimeout(() => {
    const frame = state.frame;
    if (!frame || state.hidden || document.activeElement !== frame) return;
    if (!document.querySelector(OPEN_LAYERS)) return;
    frame.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    frame.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function listen() {
  if (state.onMessage) window.removeEventListener("message", state.onMessage);
  if (state.onBlur) window.removeEventListener("blur", state.onBlur);
  state.onMessage = onMessage;
  state.onBlur = onBlur;
  window.addEventListener("message", onMessage);
  window.addEventListener("blur", onBlur);
}

// A hot reload brings new handlers; swap them in for the old module's
if (state.onMessage) listen();

function createFrame() {
  const frame = document.createElement("iframe");
  frame.src = WARP_URL;
  frame.title = "Warp";
  frame.setAttribute("data-testid", "warp-frame");
  // Lets T3 remember Warp as a thread's last focus
  frame.setAttribute("data-warp-frame", "");
  Object.assign(frame.style, {
    position: "fixed",
    left: `${HIDDEN_OFFSET}px`,
    top: `${HIDDEN_OFFSET}px`,
    width: "800px",
    height: "600px",
    border: "0",
    margin: "0",
    padding: "0",
    display: "block",
    visibility: "hidden",
    pointerEvents: "none",
  });
  // A proxy can pass the probe with its own fallback page, or block the frame, and a reload inside
  // the frame can hit an error page, so only Warp's host page counts
  frame.onload = () => {
    if (frame.contentDocument?.getElementById("warp-t3-config")) return;
    if (document.activeElement === frame) moveFocusOut();
    frame.remove();
    state.frame = null;
    setStatus("failed");
  };
  state.frame = frame;
  state.threadPosted = false;
  state.hidden = true;
  state.size = null;
  document.body.append(frame);
  apply();
}

/** Checks the server once, then creates the iframe. A no-op while one exists or a check runs. */
export function ensureWarpFrame() {
  if (state.status === "checking" || state.status === "ready") return;
  setStatus("checking");
  listen();
  const checkId = ++state.checkId;
  void fetch(WARP_URL, { method: "HEAD", credentials: "same-origin", cache: "no-store" })
    .then((response) => response.status)
    .catch(() => 0)
    .then((status) => {
      if (checkId !== state.checkId) return;
      if (status >= 200 && status < 300) {
        createFrame();
        setStatus("ready");
      } else {
        // The server answers 503 without a bundle. A 404 comes from something in front of it
        setStatus(
          status === 401 || status === 403
            ? "not-allowed"
            : status === 503
              ? "not-configured"
              : "failed",
        );
      }
    });
}

/** Replaces the iframe. Removing the old one unloads its page, which closes its PTY sockets. */
export function reloadWarpFrame() {
  const frame = state.frame;
  if (frame && document.activeElement === frame) moveFocusOut();
  frame?.remove();
  state.frame = null;
  state.status = "idle";
  ensureWarpFrame();
}

export interface SavedWarpLayout {
  readonly tabId: string;
  readonly updatedAt: number;
}

/**
 * Warp layouts other browser tabs saved, newest first. Tabs open in this browser hold their
 * layout's lock (the host page's `warp-tab:<id>`), so only closed ones are listed. Web Locks
 * exist only on https and localhost, so elsewhere every layout is listed. The menu waits on this,
 * so a slow server gets 800 ms.
 */
export async function listSavedWarpLayouts(): Promise<readonly SavedWarpLayout[]> {
  try {
    const [response, locks] = await Promise.all([
      fetch("/api/warp/layout/", {
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.timeout(800),
      }),
      navigator.locks?.query() ?? { held: [] },
    ]);
    if (!response.ok) return [];
    const held = new Set((locks.held ?? []).map((lock) => lock.name));
    const layouts = (await response.json()) as SavedWarpLayout[];
    return layouts.filter((layout) => !held.has(`warp-tab:${layout.tabId}`)).slice(0, 5);
  } catch {
    return [];
  }
}

/** Restarts Warp on a saved layout. The host page reads its tab id from sessionStorage. */
export async function restoreWarpLayout(sourceTabId: string): Promise<void> {
  const response = await fetch(`/api/warp/layout/${encodeURIComponent(sourceTabId)}/restore`, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Unable to restore Warp tabs.");
  const { tabId } = (await response.json()) as { tabId: string };
  sessionStorage.setItem("warp:tab-id", tabId);
  reloadWarpFrame();
}

/** Shows the thread's own Warp tabs. New tabs start in cwd. A draft's shells close when it goes. */
export function setWarpThread(threadKey: string, cwd: string | null, isDraft: boolean) {
  state.threadIsDraft = isDraft;
  if (state.threadKey === threadKey && state.cwd === cwd && state.threadPosted) return;
  state.threadKey = threadKey;
  state.cwd = cwd;
  postThread();
  if (state.focusPending) apply();
}

/** Returns a cleanup that unregisters the opener unless a newer one replaced it */
export function setWarpFileOpener(openFile: WarpFileOpener): () => void {
  state.openFile = openFile;
  return () => {
    if (state.openFile === openFile) state.openFile = null;
  };
}

export function setWarpRoutedKeys(routed: Map<string, KeybindingShortcut>) {
  const keys = [...routed.keys()].join("\n");
  if (keys === [...state.routed.keys()].join("\n")) return;
  state.routed = routed;
  postRoutedKeys();
}

export function setWarpOpenThreadHandler(openThread: ((key: string) => boolean) | null) {
  state.openThread = openThread;
}

export function setWarpNotifyHandler(notify: ((event: WarpNotifyEvent) => void) | null) {
  state.notify = notify;
}

export function setWarpWindowFocusHandler(windowFocus: (() => void) | null) {
  state.windowFocus = windowFocus;
}

export function isWarpShowingThread(threadKey: string): boolean {
  return !state.hidden && state.threadKey === threadKey;
}

/** Opens the thread with Warp focused, and has Warp focus the pane once it shows that thread. */
export function openWarpPane(threadKey: string, paneId: string) {
  if (!state.openThread?.(threadKey)) return;
  post({ type: "warp-focus-pane", key: threadKey, pane: paneId });
}

// You moved on when you click or type in T3 before Warp shows, so the request is dropped. A focusin
// can't tell: T3 moves the focus itself on the way to a thread, like to the panel toggle. Input in
// Warp never reaches this window, and the routed keys and menu clicks sent for Warp target its frame
function onUserInput(event: Event) {
  if (event.target !== state.frame) dropFocusRequest();
}

function requestFocus(threadKey: string | null) {
  state.focusPending = true;
  state.focusThreadKey = threadKey;
  if (!state.onUserInput) {
    state.onUserInput = onUserInput;
    window.addEventListener("pointerdown", onUserInput, true);
    window.addEventListener("keydown", onUserInput, true);
  }
  apply();
}

function dropFocusRequest() {
  state.focusPending = false;
  state.focusThreadKey = null;
  if (!state.onUserInput) return;
  window.removeEventListener("pointerdown", state.onUserInput, true);
  window.removeEventListener("keydown", state.onUserInput, true);
  state.onUserInput = null;
}

/** Focuses Warp the next time it shows, or now if it shows already. */
export function requestWarpFocus() {
  requestFocus(null);
}

/**
 * Focuses Warp once it shows the thread's tabs, so typing never reaches another thread's shell.
 * Returns a cancel for the request, while it waits.
 */
export function requestWarpFocusForThread(threadKey: string): () => void {
  requestFocus(threadKey);
  return () => {
    if (state.focusPending && state.focusThreadKey === threadKey) dropFocusRequest();
  };
}

export function presentWarpFrame(owner: symbol, presentation: WarpPresentation | null) {
  const current = state.owners.get(owner);
  if (presentation === null) state.owners.delete(owner);
  else state.owners.set(owner, { presentation, order: current?.order ?? state.nextOrder++ });
  apply();
}

function activePresentation(): WarpPresentation | null {
  let active: { presentation: WarpPresentation; order: number } | null = null;
  for (const entry of state.owners.values()) {
    if (!active || entry.order > active.order) active = entry;
  }
  return active?.presentation ?? null;
}

function moveFocusOut() {
  const toggle = document.querySelector<HTMLElement>("[data-right-panel-toggle]");
  if (toggle) toggle.focus({ preventScroll: true });
  else state.frame?.blur();
}

function setHidden(hidden: boolean) {
  if (state.hidden === hidden) return;
  state.hidden = hidden;
  postVisibility();
}

function apply() {
  const frame = state.frame;
  if (!frame) return;
  const presentation = activePresentation();
  const style = frame.style;
  if (presentation === null) {
    if (document.activeElement === frame) moveFocusOut();
    // Keep the last size: 0 by 0 or display: none would make Warp resize every shell
    style.left = `${HIDDEN_OFFSET}px`;
    style.top = `${HIDDEN_OFFSET}px`;
    style.visibility = "hidden";
    style.pointerEvents = "none";
    style.clipPath = "";
    setHidden(true);
    return;
  }
  const { rect, clip, zIndex, keepSize } = presentation;
  const size = keepSize && state.size ? state.size : { width: rect.width, height: rect.height };
  state.size = size;
  const top = Math.max(0, clip.y - rect.y);
  const left = Math.max(0, clip.x - rect.x);
  const right = Math.max(0, rect.x + size.width - (clip.x + clip.width));
  const bottom = Math.max(0, rect.y + size.height - (clip.y + clip.height));
  style.left = `${rect.x}px`;
  style.top = `${rect.y}px`;
  style.width = `${size.width}px`;
  style.height = `${size.height}px`;
  style.zIndex = String(zIndex);
  style.clipPath =
    top || right || bottom || left ? `inset(${top}px ${right}px ${bottom}px ${left}px)` : "";
  style.visibility = "visible";
  style.pointerEvents = "auto";
  setHidden(false);
  // A focus for a thread waits until Warp is told that thread. Until then the frame can still sit
  // in the old route's slot, which moves the focus out when it goes
  if (state.focusPending && (state.focusThreadKey ?? state.threadKey) === state.threadKey) {
    dropFocusRequest();
    frame.focus({ preventScroll: true });
    post({ type: "warp-focus" });
  }
}
