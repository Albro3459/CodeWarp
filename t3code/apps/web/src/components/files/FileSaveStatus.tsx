import { useAtomValue } from "@effect/atom-react";
import type { FilesError } from "@t3tools/contracts/files";
import { T, Var } from "gt-react";
import { useEffect } from "react";

import { Button } from "../ui/button";
import {
  discardFileEdits,
  dropStaleFileConflict,
  fileSaveErrorAtom,
  fileSaveKey,
  type FileSaveTarget,
  saveFileOver,
  useFileSaveStatusView,
} from "./fileSaveSessions";

/** Why the host won't take the draft or the last save failed, with a way out */
export default function FileSaveStatus({
  target,
  draftRefusal,
}: {
  readonly target: FileSaveTarget;
  /** Why the host won't take the unsaved draft the editor shows */
  readonly draftRefusal: FilesError | null;
}) {
  useFileSaveStatusView(target);
  const error = useAtomValue(fileSaveErrorAtom(fileSaveKey(target)));
  const conflict = error?.reason === "conflict" ? error : null;
  const isStaleConflict = draftRefusal !== null && conflict !== null && conflict.current !== null;
  const {
    environmentId,
    ref: { host, path },
  } = target;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops a conflict over text the host no longer serves, which would block every save once the file is readable again
  useEffect(() => {
    if (isStaleConflict) dropStaleFileConflict({ environmentId, ref: { host, path } });
  }, [isStaleConflict, environmentId, host, path]);
  if (draftRefusal !== null) {
    return (
      <div
        role="status"
        className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground"
      >
        <span className="min-w-0 flex-1 break-words">
          <T>
            <Var>{draftRefusal.message}</Var> Your unsaved edits are kept.
          </T>
        </span>
        <Button variant="warning-outline" size="micro" onClick={() => discardFileEdits(target)}>
          <T>Discard my edits</T>
        </Button>
        {/* Only a binary file takes a write over text the conflict couldn't show */}
        {draftRefusal.reason === "binary" && conflict !== null && conflict.current === null ? (
          <Button
            variant="warning-outline"
            size="micro"
            onClick={() => saveFileOver(target, conflict)}
          >
            <T>Save mine over it</T>
          </Button>
        ) : null}
      </div>
    );
  }
  if (error === null) return null;
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground"
    >
      {error.reason === "conflict" ? (
        <>
          <span className="min-w-0 flex-1">
            <T>Not saved: this file changed since you started editing.</T>
          </span>
          <Button
            variant="warning-outline"
            size="micro"
            onClick={() => discardFileEdits(target, error)}
          >
            <T>Discard my edits</T>
          </Button>
          <Button
            variant="warning-outline"
            size="micro"
            onClick={() => saveFileOver(target, error)}
          >
            <T>Save mine over it</T>
          </Button>
        </>
      ) : (
        <span className="min-w-0 flex-1 break-words">
          <T>
            Not saved: <Var>{error.message}</Var>
          </T>
        </span>
      )}
    </div>
  );
}
