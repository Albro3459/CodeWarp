import { getMessages, msg } from "gt-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { FileRef } from "@t3tools/contracts/files";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { selectThreadRightPanelState, threadFileRoot, useRightPanelStore } from "~/rightPanelStore";
import { readEnvironmentHome } from "~/state/entities";

import { cachedFileHost } from "./fileHosts";
import { moveUnsavedFileEdits } from "./fileSaveSessions";
import { rebaseFileSurface } from "./fileSurfaces.logic";
import { resolveFileTarget } from "./openFile.logic";
import { parseSshFileLink } from "./sshFileLink";

/** A file a caller already resolved, like a Warp link on an SSH host, with the host's label */
export interface ResolvedFileTarget {
  readonly ref: FileRef;
  readonly label?: string;
}

/**
 * The file a path names: relative to the thread's folder, absolute, `~/`, or a `t3-ssh://` URL. The
 * only place a path becomes a `FileRef`. Null when it names no file
 */
export function resolveOpenTarget(
  threadRef: ScopedThreadRef,
  target: string | ResolvedFileTarget,
): (ResolvedFileTarget & { readonly isFolder: boolean }) | null {
  const root = threadFileRoot(threadRef);
  const ref =
    typeof target === "string"
      ? resolveFileTarget(target, root, readEnvironmentHome(threadRef.environmentId))
      : target.ref;
  if (ref === null) return null;
  // A link's label may predate the session; a live one names the machine as it is now
  const label =
    ref.host === "local"
      ? undefined
      : (cachedFileHost(threadRef.environmentId, ref.host)?.label ??
        (typeof target === "string" ? parseSshFileLink(target)?.label : target.label));
  const isFolder =
    typeof target === "string"
      ? target === "." || target.endsWith("/") || (ref.host === "local" && ref.path === root)
      : false;
  return { ref, isFolder, ...(label === undefined ? {} : { label }) };
}

/** Opens a path in the thread's panel. False when it names no file */
export function openFile(
  threadRef: ScopedThreadRef,
  target: string | ResolvedFileTarget,
  line?: number,
): boolean {
  const file = resolveOpenTarget(threadRef, target);
  if (file === null) return false;
  useRightPanelStore.getState().openFileRef(threadRef, file.ref, {
    ...(line === undefined ? {} : { line }),
    ...(file.isFolder ? { isFolder: true } : {}),
    ...(file.label === undefined ? {} : { label: file.label }),
  });
  return true;
}

/** Records the thread's folder, moving local tabs and their unsaved edits when it changes */
export function followThreadFolder(threadRef: ScopedThreadRef, root: string | null): void {
  const panels = useRightPanelStore.getState();
  const { fileRoot, surfaces } = selectThreadRightPanelState(panels.byThreadKey, threadRef);
  // A tab whose edits can't move stays on the old path, so they keep a tab and the unsaved guard
  const keep = new Set<string>();
  if (root !== null && fileRoot !== undefined && fileRoot !== root) {
    for (const surface of surfaces) {
      const moved = rebaseFileSurface(surface, fileRoot, root);
      if (moved === surface || surface.kind !== "file" || moved.kind !== "file") continue;
      if (
        surface.ref &&
        moved.ref &&
        moved.ref.path !== surface.ref.path &&
        !moveUnsavedFileEdits(threadRef.environmentId, surface.ref, moved.ref)
      ) {
        keep.add(surface.id);
      }
    }
  }
  if (keep.size > 0) {
    void getMessages().then((m) =>
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Edits kept on the old path")),
          description: m(
            msg(
              "The thread's new folder already has unsaved edits to the same files, so their tabs stay on the old path with yours.",
            ),
          ),
        }),
      ),
    );
  }
  panels.reconcileFileSurfaces(threadRef, root, keep);
}
