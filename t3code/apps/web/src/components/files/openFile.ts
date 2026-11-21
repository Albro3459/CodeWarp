import type { ScopedThreadRef } from "@t3tools/contracts";

import { threadFileRoot, useRightPanelStore } from "~/rightPanelStore";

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
