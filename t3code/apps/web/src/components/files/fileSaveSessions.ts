import {
  AuthFilesystemWriteScope,
  type EnvironmentId,
  type FileRef,
  type FilesWriteResult,
} from "@t3tools/contracts";
import { fileRefKey } from "@t3tools/client-runtime/state/files";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "~/state/session";

import {
  clearFileQueryData,
  confirmFileQueryData,
  getFileData,
  getUnsavedFileContents,
  refreshFile,
  replaceFileQueryData,
  setFileBaseVersion,
  setFileQueryData,
  writeFile,
} from "./fileData";
import { FileSaveCoordinator } from "./fileSaveCoordinator";
import {
  type FileEdit,
  type FileEditEvent,
  type FileSaveError,
  fileSaveError,
  fileSaveFollowUp,
  nextFileEdit,
} from "./fileSaveState.logic";

export interface FileSaveTarget {
  readonly environmentId: EnvironmentId;
  readonly ref: FileRef;
}

export type FilePendingListener = (ref: FileRef, pending: boolean) => void;

export interface FileSaveSessionDeps {
  readonly debounceMs: number;
  readonly canPersist: (target: FileSaveTarget) => boolean;
  /** Calls `onWritable` each time the target environment regains write access. */
  readonly subscribeWritable: (target: FileSaveTarget, onWritable: () => void) => () => void;
  readonly persist: (
    target: FileSaveTarget,
    contents: string,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly confirm: (target: FileSaveTarget, contents: string) => boolean;
  readonly readUnsaved: (target: FileSaveTarget) => string | null;
}

interface FileSaveSession {
  readonly target: FileSaveTarget;
  readonly coordinator: FileSaveCoordinator;
  /** Lease count per listener; surfaces may share one listener. */
  readonly listeners: Map<FilePendingListener, number>;
  readonly unsubscribeWritable: () => void;
  leases: number;
  /** The last release flushed, and the session stays open until that settles. */
  flushingOnRelease: boolean;
}

export const fileSaveKey = ({ environmentId, ref }: FileSaveTarget) =>
  fileRefKey(environmentId, ref);

/**
 * One save session, so one ordered write queue, per file. A released session
 * stays open until its flush settles, so a surface rejoining meanwhile reuses
 * it instead of racing the flush. A session that cannot write closes at once,
 * and the next one, or regained write access, resumes the unsaved draft.
 */
export function createFileSaveSessions(deps: FileSaveSessionDeps) {
  const sessions = new Map<string, FileSaveSession>();

  const recover = (target: FileSaveTarget, coordinator: FileSaveCoordinator) => {
    if (!deps.canPersist(target)) return;
    const unsaved = deps.readUnsaved(target);
    if (unsaved !== null) coordinator.change(unsaved);
  };

  const create = (key: string, target: FileSaveTarget): FileSaveSession => {
    const listeners = new Map<FilePendingListener, number>();
    const coordinator: FileSaveCoordinator = new FileSaveCoordinator({
      debounceMs: deps.debounceMs,
      canPersist: () => deps.canPersist(target),
      // The last surface's listeners outlive it: a flush that settles after
      // the session is released still has to clear the pending marker.
      onPendingChange: (pending) => {
        for (const listener of listeners.keys()) listener(target.ref, pending);
      },
      persist: (contents) => deps.persist(target, contents),
      onConfirmed: (contents) => deps.confirm(target, contents),
      onSettled: () => {
        if (!session.flushingOnRelease) return;
        session.flushingOnRelease = false;
        if (session.leases === 0) {
          if (sessions.get(key) === session) sessions.delete(key);
          session.unsubscribeWritable();
        } else if (coordinator.unconfirmedContents !== null) {
          // A surface rejoined while the release flush failed; retry it once.
          recover(target, coordinator);
        }
      },
    });
    const unsubscribeWritable = deps.subscribeWritable(target, () => recover(target, coordinator));
    const session: FileSaveSession = {
      target,
      coordinator,
      listeners,
      unsubscribeWritable,
      leases: 0,
      flushingOnRelease: false,
    };
    return session;
  };

  const acquire = (target: FileSaveTarget, onPendingChange: FilePendingListener): (() => void) => {
    const key = fileSaveKey(target);
    const existing = sessions.get(key);
    const session = existing ?? create(key, target);
    sessions.set(key, session);
    session.leases += 1;
    session.listeners.set(onPendingChange, (session.listeners.get(onPendingChange) ?? 0) + 1);
    if (!existing) recover(target, session.coordinator);
    else if (session.coordinator.unconfirmedContents !== null) {
      onPendingChange(target.ref, true);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      session.leases -= 1;
      if (session.leases > 0) {
        const count = (session.listeners.get(onPendingChange) ?? 1) - 1;
        if (count > 0) session.listeners.set(onPendingChange, count);
        else session.listeners.delete(onPendingChange);
        return;
      }
      session.flushingOnRelease = true;
      session.coordinator.flush();
    };
  };

  return {
    /** Holds the file's session open until the returned release runs. */
    acquire,
    /** Edits for a file nobody holds open are dropped, so retired editors stay inert. */
    change(target: FileSaveTarget, contents: string): void {
      const session = sessions.get(fileSaveKey(target));
      if (session && session.leases > 0) session.coordinator.change(contents);
    },
    /** Forgets unsaved edits, which the caller has dropped */
    reset(target: FileSaveTarget): void {
      sessions.get(fileSaveKey(target))?.coordinator.reset();
    },
    /** Files a surface holds open */
    openTargets(): FileSaveTarget[] {
      return [...sessions.values()].flatMap((session) =>
        session.leases > 0 ? [session.target] : [],
      );
    },
  };
}

const edits = new Map<string, FileEdit>();
// Bumped by each click on a conflict button, so a save that started before it shows no error
const resolutions = new Map<string, number>();
// The text of saves whose answer never came, one of which the file may hold
const unanswered = new Map<string, ReadonlyArray<string>>();

/** Why the file's last save failed, until a later save or a way out of a conflict */
export const fileSaveErrorAtom = Atom.family((key: string) =>
  Atom.make<FileSaveError | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`file-save-error:${key}`),
  ),
);

const updateEdit = (key: string, event: FileEditEvent) => {
  const edit = nextFileEdit(edits.get(key) ?? null, event);
  if (edit) edits.set(key, edit);
  else edits.delete(key);
  return edit;
};

const succeeded = (version: string): AtomCommandResult<FilesWriteResult, never> =>
  AsyncResult.success({ version });

const saveError = (result: AtomCommandResult<unknown, unknown>) =>
  result._tag === "Success" ? null : fileSaveError(Cause.squash(result.cause));

const putEdit = async (
  target: FileSaveTarget,
  contents: string,
  expectedVersion: string,
  unansweredContents: ReadonlyArray<string>,
): Promise<AtomCommandResult<FilesWriteResult, unknown>> => {
  const key = fileSaveKey(target);
  const result = await writeFile(target.environmentId, target.ref, contents, expectedVersion);
  const { unanswered: next, landed } = fileSaveFollowUp(
    unansweredContents,
    contents,
    saveError(result),
  );
  if (landed === null) {
    if (next.length === 0) unanswered.delete(key);
    else unanswered.set(key, next);
    return result;
  }
  // The save whose answer was lost landed, so the edits move onto it and save once more
  updateEdit(key, { type: "saved", ...landed });
  if (landed.contents === contents) return succeeded(landed.version);
  return putEdit(target, contents, landed.version, []);
};

const persist = async (target: FileSaveTarget, contents: string) => {
  const key = fileSaveKey(target);
  const errorAtom = fileSaveErrorAtom(key);
  const resolution = resolutions.get(key);
  const shown = appAtomRegistry.get(errorAtom);
  // Each save would find the same change until the user picks a way out of the conflict
  if (shown?.reason === "conflict") {
    return AsyncResult.failure<FilesWriteResult, FileSaveError>(Cause.fail(shown));
  }
  const edit = edits.get(key);
  const version = edit?.version ?? getFileData(target.environmentId, target.ref)?.version ?? "";
  // The file already holds its own text
  const result =
    edit?.base === contents
      ? succeeded(edit.version)
      : await putEdit(target, contents, version, unanswered.get(key) ?? []);
  if (result._tag === "Success") {
    updateEdit(key, { type: "saved", contents, version: result.value.version });
    setFileBaseVersion(target.environmentId, target.ref, result.value.version);
    appAtomRegistry.set(errorAtom, null);
    return result;
  }
  if (resolutions.get(key) === resolution) appAtomRegistry.set(errorAtom, saveError(result));
  return result;
};

const fileSaveSessions = createFileSaveSessions({
  debounceMs: 500,
  canPersist: ({ environmentId }) => readEnvironmentScope(environmentId, AuthFilesystemWriteScope),
  subscribeWritable: ({ environmentId }, onWritable) => {
    let writable = readEnvironmentScope(environmentId, AuthFilesystemWriteScope);
    return appAtomRegistry.subscribe(
      environmentSession.sessionStateAtom(environmentId),
      (state) => {
        const next = sessionHasScope(state, AuthFilesystemWriteScope);
        if (next && !writable) onWritable();
        writable = next;
      },
    );
  },
  persist,
  confirm: ({ environmentId, ref }, contents) => confirmFileQueryData(environmentId, ref, contents),
  readUnsaved: ({ environmentId, ref }) => getUnsavedFileContents(environmentId, ref),
});

/** Holds the file's save session while the surface is mounted; the last surface to leave flushes. */
export function useFileSaveSession(target: FileSaveTarget, onPendingChange: FilePendingListener) {
  const { environmentId, ref } = target;
  const { host, path } = ref;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the lease is a mount-scoped external resource; React runs every unmount cleanup before mount setups, so a surface switch flushes before the next surface recovers.
  useEffect(() => {
    const release = fileSaveSessions.acquire(
      { environmentId, ref: { host, path } },
      onPendingChange,
    );
    // The read stays fresh for a while, and the file may have changed since, as Warp's settings do
    refreshFile(environmentId, { host, path });
    return release;
  }, [environmentId, host, path, onPendingChange]);
}

/** Shows `contents` in the editor and saves them. `previous` is the text it showed before */
export function changeFile(target: FileSaveTarget, contents: string, previous: string): void {
  const key = fileSaveKey(target);
  const version = getFileData(target.environmentId, target.ref)?.version ?? "";
  setFileQueryData(target.environmentId, target.ref, contents);
  updateEdit(key, { type: "edited", previous, version, contents });
  fileSaveSessions.change(target, contents);
}

const settleConflict = (key: string) => {
  resolutions.set(key, (resolutions.get(key) ?? 0) + 1);
  appAtomRegistry.set(fileSaveErrorAtom(key), null);
};

/** Drops the edits a conflict refused and shows the file's current text */
export function discardFileEdits(
  target: FileSaveTarget,
  conflict: Extract<FileSaveError, { reason: "conflict" }>,
): void {
  const key = fileSaveKey(target);
  settleConflict(key);
  edits.delete(key);
  fileSaveSessions.reset(target);
  if (conflict.current === null) {
    clearFileQueryData(target.environmentId, target.ref);
    refreshFile(target.environmentId, target.ref);
    return;
  }
  replaceFileQueryData(target.environmentId, target.ref, conflict.current, conflict.version);
  confirmFileQueryData(target.environmentId, target.ref, conflict.current);
}

/** Saves the editor's text over the change a conflict refused */
export function saveFileOver(
  target: FileSaveTarget,
  conflict: Extract<FileSaveError, { reason: "conflict" }>,
): void {
  const key = fileSaveKey(target);
  settleConflict(key);
  const contents = getFileData(target.environmentId, target.ref)?.contents;
  if (contents === undefined) return;
  updateEdit(key, {
    type: "overwritten",
    current: conflict.current,
    version: conflict.version,
    contents,
  });
  setFileBaseVersion(target.environmentId, target.ref, conflict.version);
  fileSaveSessions.change(target, contents);
}

/** Files open in a surface */
export function openFileSaveTargets(): FileSaveTarget[] {
  return fileSaveSessions.openTargets();
}
