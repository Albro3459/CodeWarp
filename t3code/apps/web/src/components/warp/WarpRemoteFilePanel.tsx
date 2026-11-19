import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { FileIcon, FolderIcon, RefreshCwIcon } from "lucide-react";
import { useEffect } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import type { DraftId } from "~/composerDraftStore";

import { remoteFileLabel, type RemoteFileHost, useRightPanelStore } from "../../rightPanelStore";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";
import { EditableFileSurface, useFileLineReveal } from "../files/FilePreviewPanel";
import { fileSaveKey } from "../files/fileSaveSessions";
import {
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
} from "../files/fileSurfaceChrome";
import { optimisticFileAtom } from "../files/projectFilesQueryState";
import { Button } from "../ui/button";
import {
  discardWarpRemoteEdits,
  discardWarpRemoteEditsHere,
  loadWarpRemoteFile,
  overwriteWarpRemoteFile,
  warpRemoteFileAtom,
  warpRemoteFileSaveSessions,
  saveWarpRemoteEditsHere,
  warpRemoteMovedAtom,
  warpRemoteSaveErrorAtom,
  warpRemoteSaveTarget,
} from "./warpRemoteFile";
import { warpRemoteChild, warpRemoteParent } from "./warpRemoteFile.logic";

const ROW_CLASS =
  "flex w-full items-center gap-2 px-3 py-1 text-left text-xs hover:bg-accent focus-visible:bg-accent focus-visible:outline-none";

/** A file or folder on the other end of a Warpified SSH session, read and saved over SSH */
export default function WarpRemoteFilePanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly surfaceId: string;
  readonly remote: RemoteFileHost;
  readonly path: string;
  readonly revealLine: number | null;
  readonly revealRequestId: number;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
}) {
  const { environmentId, threadRef, remote, path, surfaceId } = props;
  const target = warpRemoteSaveTarget(environmentId, remote, path);
  const key = fileSaveKey(target);
  const label = remoteFileLabel(remote, path);
  const state = useAtomValue(warpRemoteFileAtom(key));
  const shown = useAtomValue(optimisticFileAtom(environmentId, target.cwd, path));
  const saveError = useAtomValue(warpRemoteSaveErrorAtom(key));
  const moved = useAtomValue(warpRemoteMovedAtom(key));
  const { resolvedTheme } = useTheme();
  const wordWrap = useClientSettings((settings) => settings.wordWrap);
  const onPostRender = useFileLineReveal(path, props.revealLine, props.revealRequestId);
  // ChatView marks pending saves by surface id, and a remote tab's id is its label
  const onPendingChange = useStableCallback((_path: string, pending: boolean) =>
    props.onPendingChange(label, pending),
  );
  const reload = () => void loadWarpRemoteFile(target, remote.socketPath);
  const open = (nextPath: string, inPlace: boolean) =>
    useRightPanelStore
      .getState()
      .openRemoteFile(threadRef, remote, nextPath, undefined, inPlace ? surfaceId : undefined);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the remote file over SSH each time the tab shows, so it doesn't show text that changed since
  useEffect(() => {
    void loadWarpRemoteFile(warpRemoteSaveTarget(environmentId, remote, path), remote.socketPath);
  }, [environmentId, remote, path]);

  const parent = warpRemoteParent(path);
  // A failed read, like after the session ended, keeps unsaved edits on screen to copy or save
  // after a reconnect
  const hasKeptEdits = state.kind === "error" && shown !== null && !shown.saved;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={FILE_SURFACE_SUBHEADER_CLASS}>
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{label}</span>
        <FileSurfaceAction label="Reload from the remote machine" onPress={reload}>
          <RefreshCwIcon className="size-3.5" />
        </FileSurfaceAction>
      </div>
      {moved ? (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground"
        >
          <span className="min-w-0 flex-1">
            These edits were made over an earlier SSH session, maybe to another machine with the
            same name. Save them over this one?
          </span>
          <Button
            variant="warning-outline"
            size="micro"
            onClick={() => saveWarpRemoteEditsHere(target, remote.socketPath)}
          >
            Save here
          </Button>
          <Button
            variant="warning-outline"
            size="micro"
            onClick={() => discardWarpRemoteEditsHere(target, remote.socketPath)}
          >
            Discard my edits
          </Button>
        </div>
      ) : null}
      {saveError && !moved ? (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground"
        >
          {saveError.reason === "conflict" ? (
            <>
              <span className="min-w-0 flex-1">
                Not saved: this file changed since you started editing.
              </span>
              <Button
                variant="warning-outline"
                size="micro"
                onClick={() => void discardWarpRemoteEdits(target, remote)}
              >
                Discard my edits
              </Button>
              <Button
                variant="warning-outline"
                size="micro"
                onClick={() => overwriteWarpRemoteFile(target, saveError)}
              >
                Save mine over it
              </Button>
            </>
          ) : (
            <span className="min-w-0 flex-1 break-words">Not saved: {saveError.message}</span>
          )}
        </div>
      ) : null}
      {hasKeptEdits ? (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-destructive/20 px-3 py-1.5 text-2xs text-destructive"
        >
          <span className="min-w-0 flex-1 break-words">{state.message}</span>
          <Button variant="outline" size="micro" onClick={reload}>
            Try again
          </Button>
        </div>
      ) : null}
      {state.kind === "error" && !hasKeptEdits ? (
        <FileSurfaceFailure message={state.message} onRetry={reload} />
      ) : state.kind === "folder" ? (
        <div role="list" aria-label={label} className="min-h-0 flex-1 overflow-auto py-1">
          {parent !== null ? (
            <button type="button" className={ROW_CLASS} onClick={() => open(parent, true)}>
              <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
              ..
            </button>
          ) : null}
          {state.entries.map((entry) => (
            <button
              key={entry.name}
              type="button"
              role="listitem"
              className={ROW_CLASS}
              onClick={() => open(warpRemoteChild(path, entry.name), entry.isDir)}
            >
              {entry.isDir ? (
                <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{entry.name}</span>
            </button>
          ))}
          {state.entries.length === 0 ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">This folder is empty.</p>
          ) : null}
        </div>
      ) : (state.kind === "file" || hasKeptEdits) && shown !== null ? (
        <DiffWorkerPoolProvider>
          <EditableFileSurface
            key={`${key}:${resolvedTheme}`}
            environmentId={environmentId}
            cwd={target.cwd}
            relativePath={path}
            composerDraftTarget={props.composerDraftTarget}
            contents={shown.data.contents}
            resolvedTheme={resolvedTheme}
            revealRequestId={props.revealRequestId}
            wordWrap={wordWrap}
            onPostRender={onPostRender}
            onPendingChange={onPendingChange}
            saveSessions={warpRemoteFileSaveSessions}
            commentFilePath={label}
            onEditorChange={() => undefined}
          />
        </DiffWorkerPoolProvider>
      ) : (
        <FileSurfaceLoading />
      )}
    </div>
  );
}
