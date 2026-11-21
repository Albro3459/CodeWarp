import { useAtomValue } from "@effect/atom-react";
import { T, Var } from "gt-react";

import { fileSaveKey, type FileSaveTarget } from "../files/fileSaveSessions";
import { Button } from "../ui/button";
import {
  overwriteWarpSettingsFile,
  reloadWarpSettingsFile,
  warpSettingsSaveErrorAtom,
} from "./warpSettingsFile";

/**
 * Why the last save of one of Warp's settings files failed, with a way out of a conflict, or that
 * the file can't be edited until Warp loads
 */
export default function WarpSettingsFileStatus({
  target,
  isWaitingForWarp,
}: {
  readonly target: FileSaveTarget;
  readonly isWaitingForWarp: boolean;
}) {
  const error = useAtomValue(warpSettingsSaveErrorAtom(fileSaveKey(target)));
  if (isWaitingForWarp) {
    return (
      <div role="status" className="shrink-0 border-b px-3 py-1.5 text-2xs text-muted-foreground">
        <T>Open Warp in this tab to edit this file.</T>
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
            onClick={() => reloadWarpSettingsFile(target, error.current)}
          >
            <T>Discard my edits</T>
          </Button>
          <Button
            variant="warning-outline"
            size="micro"
            onClick={() => overwriteWarpSettingsFile(target, error.current)}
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
