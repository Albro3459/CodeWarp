import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { AnyRouter } from "@tanstack/react-router";

import { DraftId, type DraftThreadState, useComposerDraftStore } from "../../composerDraftStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { keepFocusOnNavigation } from "../../lib/terminalFocus";
import { buildThreadRouteParams } from "../../threadRoutes";
import { isWarpDraft } from "./warpDrafts";
import { requestWarpFocusForThread, setWarpOpenThreadHandler } from "./warpFrameHost";

export type WarpThreadTarget =
  | { kind: "server"; threadRef: ScopedThreadRef }
  | { kind: "draft"; threadRef: ScopedThreadRef; draftId: DraftId };

/**
 * The thread or draft whose Warp tabs have the key: a thread of the environment serving this page
 * that isn't archived, or a draft of that environment in this page's list. Null for any other
 * key, since Warp runs only on that environment.
 */
export function resolveWarpThread(input: {
  readonly key: string;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly readThread: (ref: ScopedThreadRef) => { readonly archivedAt: string | null } | null;
  readonly draftSessions: Readonly<Record<string, DraftThreadState>>;
  readonly isListedDraft: (threadId: string) => boolean;
}): WarpThreadTarget | null {
  const { key, primaryEnvironmentId } = input;
  if (primaryEnvironmentId === null) return null;
  const threadRef = scopeThreadRef(primaryEnvironmentId, ThreadId.make(key));
  const thread = input.readThread(threadRef);
  if (thread) return thread.archivedAt === null ? { kind: "server", threadRef } : null;
  if (!input.isListedDraft(key)) return null;
  // A draft keeps its thread id when its environment changes
  const draft = Object.entries(input.draftSessions).find(
    ([, session]) => session.threadId === key && session.environmentId === primaryEnvironmentId,
  );
  return draft ? { kind: "draft", threadRef, draftId: DraftId.make(draft[0]) } : null;
}

export function resolveWarpKey(key: string): WarpThreadTarget | null {
  return resolveWarpThread({
    key,
    primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
    readThread: readThreadShell,
    draftSessions: useComposerDraftStore.getState().draftThreadsByThreadKey,
    isListedDraft: isWarpDraft,
  });
}

/** Opens the thread of a clicked Warp notification, with Warp shown in the right panel and focused. */
export function startWarpOpenThread(router: AnyRouter): () => void {
  setWarpOpenThreadHandler((key) => {
    const target = resolveWarpKey(key);
    if (!target) return false;
    const route =
      target.kind === "server"
        ? ({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(target.threadRef),
          } as const)
        : ({ to: "/draft/$draftId", params: { draftId: target.draftId } } as const);
    const opensRoute = router.buildLocation(route).pathname !== router.state.location.pathname;
    useRightPanelStore.getState().open(target.threadRef, "warp");
    // Typing meant for the notified shell, like a password, must never reach the agent
    keepFocusOnNavigation(target.threadRef);
    requestWarpFocusForThread(key);
    void window.desktopBridge?.revealWindow().catch(() => undefined);
    if (opensRoute) void router.navigate(route);
    return true;
  });
  return () => setWarpOpenThreadHandler(null);
}
