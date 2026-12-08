import { useAtomValue } from "@effect/atom-react";
import { T, Var } from "gt-react";

import { Button } from "../ui/button";
import {
  discardFileEdits,
  fileSaveErrorAtom,
  fileSaveKey,
  type FileSaveTarget,
  saveFileOver,
  useFileSaveStatusView,
} from "./fileSaveSessions";

/** Why the file's last save failed, with a way out of a conflict */
export default function FileSaveStatus({ target }: { readonly target: FileSaveTarget }) {
  useFileSaveStatusView(target);
  const error = useAtomValue(fileSaveErrorAtom(fileSaveKey(target)));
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
