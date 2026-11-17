import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { type AtomCommandResult, executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { usePrimaryEnvironmentId } from "~/state/environments";
import {
  environmentSession,
  readEnvironmentScope,
  sessionHasScope,
  useEnvironmentScope,
} from "~/state/session";

import {
  createFileSaveSessions,
  fileSaveKey,
  type FileSaveSessions,
  type FileSaveTarget,
} from "../files/fileSaveSessions";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getProjectFileContents,
  getProjectFileQueryAtom,
  getUnsavedProjectFileQueryData,
  optimisticFileAtom,
  setProjectFileQueryData,
} from "../files/projectFilesQueryState";
import {
  isWarpSettingsFilePath,
  nextWarpSettingsFileEdit,
  type WarpSettingsFileEdit,
  type WarpSettingsFileEvent,
  type WarpSettingsFileName,
  type WarpSettingsFiles,
  type WarpSettingsSaveError,
  warpSettingsFileNameOf,
  warpSettingsSaveFollowUp,
  warpSettingsSaveResult,
} from "./warpSettingsFile.logic";
import { warpDisabledReason } from "./warpSurface.logic";

const edits = new Map<string, WarpSettingsFileEdit>();
// Bumped by each click on a conflict button, so a save that started before it shows no error
const resolutions = new Map<string, number>();
// Settings files open for editing in this tab, so a change from Warp re-reads them
const targets = new Map<string, { readonly target: FileSaveTarget; leases: number }>();
// The text of saves whose answer never came, one of which the file may hold
const unanswered = new Map<string, ReadonlyArray<string>>();

// Set by the Warp page's `warp-ready`, undefined until then. Until then no file is one of Warp's
// settings files
const warpSettingsFilesAtom = Atom.make<WarpSettingsFiles | null | undefined>(undefined).pipe(
  Atom.keepAlive,
  Atom.withLabel("warp-settings-files"),
);

export const warpSettingsSaveErrorAtom = Atom.family((key: string) =>
  Atom.make<WarpSettingsSaveError | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`warp-settings-save-error:${key}`),
  ),
);

export function setWarpSettingsFiles(files: WarpSettingsFiles | null): void {
  appAtomRegistry.set(warpSettingsFilesAtom, files);
}

export function getWarpSettingsFiles(): WarpSettingsFiles | null {
  return appAtomRegistry.get(warpSettingsFilesAtom) ?? null;
}

const updateEdit = (key: string, event: WarpSettingsFileEvent) => {
  const edit = nextWarpSettingsFileEdit(edits.get(key) ?? null, event);
  if (edit) edits.set(key, edit);
  else edits.delete(key);
  return edit;
};

/** Re-reads a settings file; a buffer without edits shows the new text */
const refreshTarget = ({ environmentId, cwd, relativePath }: FileSaveTarget) => {
  const optimistic = optimisticFileAtom(environmentId, cwd, relativePath);
  const saved = appAtomRegistry.get(optimistic);
  const query = getProjectFileQueryAtom(environmentId, cwd, relativePath);
  // A read already running may have started before the change, so this one always starts anew
  appAtomRegistry.refresh(query);
  void executeAtomQuery(appAtomRegistry, query, {
    reportFailure: false,
    reportDefect: false,
  }).then((result) => {
    // A saved copy whose own re-read failed would keep showing over the new text
    if (
      result._tag === "Success" &&
      saved?.confirmedAgainst !== undefined &&
      appAtomRegistry.get(optimistic) === saved
    ) {
      clearProjectFileQueryData(environmentId, cwd, relativePath);
    }
  });
};

const canSave = (environmentId: EnvironmentId) =>
  readEnvironmentScope(environmentId, AuthTerminalOperateScope) &&
  readEnvironmentScope(environmentId, AuthSettingsWriteScope);

const saveFailed = (error: WarpSettingsSaveError) =>
  AsyncResult.failure<void, WarpSettingsSaveError>(Cause.fail(error));

type WarpSettingsFilePut = {
  readonly name: WarpSettingsFileName;
  readonly path: string;
  readonly expected: string;
  readonly contents: string;
};

const putFile = async (
  edit: WarpSettingsFilePut,
): Promise<AtomCommandResult<void, WarpSettingsSaveError>> => {
  try {
    const response = await fetch("/api/warp/settings/file", {
      method: "PUT",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(edit),
    });
    return warpSettingsSaveResult(response.status, await response.text());
  } catch {
    return saveFailed({ reason: "unanswered", message: "Couldn't reach the server." });
  }
};

const putEdit = async (
  key: string,
  edit: WarpSettingsFilePut,
  unansweredContents: ReadonlyArray<string>,
): Promise<AtomCommandResult<void, WarpSettingsSaveError>> => {
  const result = await putFile(edit);
  const { unanswered: next, landed } = warpSettingsSaveFollowUp(
    unansweredContents,
    edit.contents,
    result,
  );
  if (landed === null) {
    if (next.length === 0) unanswered.delete(key);
    else unanswered.set(key, next);
    return result;
  }
  // The save whose answer was lost landed, so the edits move onto it and save once more
  updateEdit(key, { type: "saved", contents: landed });
  return putEdit(key, { ...edit, expected: landed }, []);
};

const sessions = createFileSaveSessions({
  debounceMs: 500,
  canPersist: ({ environmentId }) => canSave(environmentId),
  subscribeWritable: ({ environmentId }, onWritable) => {
    let writable = canSave(environmentId);
    return appAtomRegistry.subscribe(
      environmentSession.sessionStateAtom(environmentId),
      (state) => {
        const next =
          sessionHasScope(state, AuthTerminalOperateScope) &&
          sessionHasScope(state, AuthSettingsWriteScope);
        if (next && !writable) onWritable();
        writable = next;
      },
    );
  },
  persist: async (target, contents) => {
    const key = fileSaveKey(target);
    const resolution = resolutions.get(key);
    const shown = appAtomRegistry.get(warpSettingsSaveErrorAtom(key));
    // Each save would find the same change until the user picks a way out of the conflict
    if (shown?.reason === "conflict") return saveFailed(shown);
    const name = warpSettingsFileNameOf(getWarpSettingsFiles(), target.relativePath);
    const result =
      name === null
        ? saveFailed({ reason: "failed", message: "Reload Warp to save this file." })
        : await putEdit(
            key,
            {
              name,
              path: target.relativePath,
              // Without edits the editor shows the file's text, so the file must still hold it
              expected: edits.get(key)?.base ?? contents,
              contents,
            },
            unanswered.get(key) ?? [],
          );
    if (result._tag === "Success") {
      updateEdit(key, { type: "saved", contents });
      appAtomRegistry.set(warpSettingsSaveErrorAtom(key), null);
      return result;
    }
    if (resolutions.get(key) !== resolution) return result;
    const error = Cause.squash(result.cause) as WarpSettingsSaveError;
    // A buffer with no edits of its own, like one just discarded, takes the newer text instead
    if (error.reason === "conflict" && edits.get(key)?.base === contents) {
      reloadWarpSettingsFile(target, error.current);
      return result;
    }
    appAtomRegistry.set(warpSettingsSaveErrorAtom(key), error);
    return result;
  },
  confirm: ({ environmentId, cwd, relativePath }, contents) =>
    confirmProjectFileQueryData(environmentId, cwd, relativePath, contents),
  readUnsaved: ({ environmentId, cwd, relativePath }) =>
    getUnsavedProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? null,
});

/** Saves Warp's settings files through Warp's settings store, refusing a file changed since */
const warpSettingsFileSaveSessions: FileSaveSessions = {
  acquire: (target, onPendingChange) => {
    const key = fileSaveKey(target);
    const open = targets.get(key) ?? { target, leases: 0 };
    open.leases += 1;
    targets.set(key, open);
    // The read query stays fresh for a while, so a file reopened after Warp changed it would show
    // the old text
    if (open.leases === 1) refreshTarget(target);
    const release = sessions.acquire(target, onPendingChange);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      open.leases -= 1;
      if (open.leases === 0) targets.delete(key);
    };
  },
  change: (target, contents, previous) => {
    updateEdit(fileSaveKey(target), { type: "edited", previous, contents });
    sessions.change(target, contents);
  },
};

/**
 * Save sessions for one of Warp's settings files that this session can edit, else null. Warp's
 * save route is on the server serving this page, so only the files its Warp page reported qualify.
 * `isWaitingForWarp` marks a file that looks like one while no Warp page has reported them yet.
 */
export function useWarpSettingsFile(
  environmentId: EnvironmentId,
  hostPath: string | null,
): { readonly saveSessions: FileSaveSessions | null; readonly isWaitingForWarp: boolean } {
  const files = useAtomValue(warpSettingsFilesAtom);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canEdit =
    hostPath !== null &&
    canWriteSettings &&
    warpDisabledReason({
      threadEnvironmentId: environmentId,
      primaryEnvironmentId,
      canOperateTerminal,
    }) === null;
  return {
    saveSessions:
      canEdit && warpSettingsFileNameOf(files ?? null, hostPath) !== null
        ? warpSettingsFileSaveSessions
        : null,
    isWaitingForWarp: canEdit && files === undefined && isWarpSettingsFilePath(hostPath),
  };
}

const settleConflict = (key: string) => {
  resolutions.set(key, (resolutions.get(key) ?? 0) + 1);
  appAtomRegistry.set(warpSettingsSaveErrorAtom(key), null);
};

/** Replaces the buffer with the file's current text, dropping the edits a conflict refused */
export function reloadWarpSettingsFile(target: FileSaveTarget, current: string): void {
  const key = fileSaveKey(target);
  settleConflict(key);
  updateEdit(key, { type: "discarded", current });
  setProjectFileQueryData(target.environmentId, target.cwd, target.relativePath, current);
  // Saving the file's own text writes nothing and ends the pending save
  sessions.change(target, current);
}

/** Saves the buffer over the change a conflict refused */
export function overwriteWarpSettingsFile(target: FileSaveTarget, current: string): void {
  const key = fileSaveKey(target);
  settleConflict(key);
  const contents = getProjectFileContents(target.environmentId, target.cwd, target.relativePath);
  if (contents === undefined) return;
  updateEdit(key, { type: "overwritten", current, contents });
  sessions.change(target, contents);
}

/** Re-reads every settings file open for editing */
export function refreshWarpSettingsFiles(): void {
  for (const { target } of targets.values()) refreshTarget(target);
}
