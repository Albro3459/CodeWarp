import type { ScopedThreadRef } from "@t3tools/contracts";

import { selectThreadRightPanelState, threadFileRoot, useRightPanelStore } from "~/rightPanelStore";

import { moveUnsavedFileEdits } from "./fileSaveSessions";
import { rebaseFileSurface } from "./fileSurfaces.logic";
import { resolveFileTarget } from "./openFile.logic";

/**
 * Opens a path in the thread's panel: relative to the thread's folder, absolute, `~/`, or a
 * `t3-ssh://` URL. The only place a path becomes a `FileRef`. False when it names no file
 */
export function openFile(threadRef: ScopedThreadRef, target: string, line?: number): boolean {
  const root = threadFileRoot(threadRef);
  const ref = resolveFileTarget(target, root);
  if (ref === null) return false;
  const isFolder =
    target === "." || target.endsWith("/") || (ref.host === "local" && ref.path === root);
  useRightPanelStore.getState().openFileRef(threadRef, ref, {
    ...(line === undefined ? {} : { line }),
    ...(isFolder ? { isFolder } : {}),
  });
  return true;
}

/** Records the thread's folder, moving local tabs and their unsaved edits when it changes */
export function followThreadFolder(threadRef: ScopedThreadRef, root: string | null): void {
  const panels = useRightPanelStore.getState();
  const { fileRoot, surfaces } = selectThreadRightPanelState(panels.byThreadKey, threadRef);
  if (root !== null && fileRoot !== undefined && fileRoot !== root) {
    for (const surface of surfaces) {
      const moved = rebaseFileSurface(surface, fileRoot, root);
      if (moved === surface || surface.kind !== "file" || moved.kind !== "file") continue;
      if (surface.ref && moved.ref && moved.ref.path !== surface.ref.path) {
        moveUnsavedFileEdits(threadRef.environmentId, surface.ref, moved.ref);
      }
    }
  }
  panels.reconcileFileSurfaces(threadRef, root);
}
