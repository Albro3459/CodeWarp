import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type FileRef,
  fileRefLabel,
  FilesError,
  type FilesWriteResult,
} from "@t3tools/contracts/files";
import { fileRefKey } from "@t3tools/client-runtime/state/files";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";

import { toastManager } from "~/components/ui/toast";
import { isElectron } from "~/env";
import type { MessageResolver } from "~/i18n/messages";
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
  unsavedFileOverlays,
  writeFile,
} from "./fileData";
import { FileSaveCoordinator } from "./fileSaveCoordinator";
import {
  type FileEdit,
  type FileEditEvent,
  type FileSaveError,
  fileEditsWouldBeLost,
  fileSaveError,
  fileSaveFollowUp,
  nextFileEdit,
} from "./fileSaveState.logic";

export interface FileSaveTarget {
  readonly environmentId: EnvironmentId;
  readonly ref: FileRef;
  /** The tab's `user@hostname` for an SSH file, which a failure after the tab closes still shows */
  readonly hostLabel?: string | undefined;
}

export interface FileSaveSessionDeps {
  readonly debounceMs: number;
  /** A file has edits not yet saved, whichever surface made them */
  readonly onPendingChange: (target: FileSaveTarget, pending: boolean) => void;
  readonly canPersist: (target: FileSaveTarget) => boolean;
  /** Calls `onWritable` each time the target environment regains write access. */
  readonly subscribeWritable: (target: FileSaveTarget, onWritable: () => void) => () => void;
  readonly persist: (
    target: FileSaveTarget,
    contents: string,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly confirm: (target: FileSaveTarget, contents: string) => boolean;
  /**
   * Shows a failed write until the user or a timeout dismisses it, then calls `onDismissed`.
   * Returns a function that dismisses it early.
   */
  readonly reportFailure: (
    target: FileSaveTarget,
    result: AtomCommandResult<unknown, unknown>,
    onDismissed: () => void,
  ) => () => void;
  readonly readUnsaved: (target: FileSaveTarget) => string | null;
}

interface FileSaveSession {
  /** The target a failure shows: the first surface's, or a later one's that has a host label */
  target: FileSaveTarget;
  readonly coordinator: FileSaveCoordinator;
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
  /** Dismisses each file's visible failure; it outlives the session that reported it. */
  const visibleFailures = new Map<string, () => void>();
  const dismissFailure = (key: string) => {
    const dismiss = visibleFailures.get(key);
    visibleFailures.delete(key);
    dismiss?.();
  };
  /** How many views show each file's save status */
  const statusViews = new Map<string, number>();

  const recover = (target: FileSaveTarget, coordinator: FileSaveCoordinator) => {
    if (!deps.canPersist(target)) return;
    const unsaved = deps.readUnsaved(target);
    if (unsaved !== null) coordinator.change(unsaved);
  };

  const create = (key: string, target: FileSaveTarget): FileSaveSession => {
    const coordinator: FileSaveCoordinator = new FileSaveCoordinator({
      debounceMs: deps.debounceMs,
      canPersist: () => deps.canPersist(target),
      onPendingChange: (pending) => deps.onPendingChange(target, pending),
      persist: (contents) => deps.persist(target, contents),
      // A successful write means the file saves again, so an earlier failure is outdated.
      onConfirmed: (contents) => {
        dismissFailure(key);
        return deps.confirm(target, contents);
      },
      // One visible error per file: a draft that keeps failing while the user types does not stack errors.
      onFailed: (result) => {
        if (visibleFailures.has(key)) return;
        const dismiss = deps.reportFailure(session.target, result, () => {
          if (visibleFailures.get(key) === dismiss) visibleFailures.delete(key);
        });
        visibleFailures.set(key, dismiss);
      },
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
      unsubscribeWritable,
      leases: 0,
      flushingOnRelease: false,
    };
    return session;
  };

  const acquire = (target: FileSaveTarget): (() => void) => {
    const key = fileSaveKey(target);
    const existing = sessions.get(key);
    if (existing && target.hostLabel !== undefined) existing.target = target;
    const session = existing ?? create(key, target);
    sessions.set(key, session);
    session.leases += 1;
    if (!existing) recover(target, session.coordinator);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      session.leases -= 1;
      if (session.leases > 0) return;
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
    /** Saves `contents` even when no surface holds the file open */
    save(target: FileSaveTarget, contents: string): void {
      const release = acquire(target);
      sessions.get(fileSaveKey(target))?.coordinator.change(contents);
      release();
    },
    /** Saves every open file's edits now instead of after the debounce */
    flushAll(): void {
      for (const session of sessions.values()) session.coordinator.flush();
    },
    /** Forgets unsaved edits, which the caller has dropped, and their visible failure */
    discard(target: FileSaveTarget): void {
      const key = fileSaveKey(target);
      const session = sessions.get(key);
      // A session that closed on a failed save left the file pending
      if (session) session.coordinator.discard();
      else deps.onPendingChange(target, false);
      dismissFailure(key);
    },
    /** Files a surface holds open */
    openTargets(): FileSaveTarget[] {
      return [...sessions.values()].flatMap((session) =>
        session.leases > 0 ? [session.target] : [],
      );
    },
    /**
     * Counts a view that shows the file's save status until the returned release runs. The view
     * shows a failure in place of its toast, which would cover the conflict buttons
     */
    showStatus(target: FileSaveTarget): () => void {
      const key = fileSaveKey(target);
      statusViews.set(key, (statusViews.get(key) ?? 0) + 1);
      dismissFailure(key);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const views = (statusViews.get(key) ?? 1) - 1;
        if (views > 0) statusViews.set(key, views);
        else statusViews.delete(key);
      };
    },
    /** Whether a view shows the file's save status */
    statusShown(target: FileSaveTarget): boolean {
      return statusViews.has(fileSaveKey(target));
    },
  };
}

const edits = new Map<string, FileEdit>();
// Bumped by each click on a conflict button, so a save that started before it shows no error
const resolutions = new Map<string, number>();
// The text of saves whose answer never came, one of which the file may hold
const unanswered = new Map<string, ReadonlyArray<string>>();

/** Files with edits not yet saved, by `fileSaveKey` */
export const pendingFileSavesAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("pending-file-saves"),
);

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

const saveError = (
  result: AtomCommandResult<unknown, unknown>,
  resolve: MessageResolver,
): FileSaveError | null => {
  if (result._tag === "Success") return null;
  // An interrupted write may still have landed, and Effect's message for it means nothing to a user
  if (isAtomCommandInterrupted(result)) {
    return { reason: "unanswered", message: resolve(msg("Please try again.")) };
  }
  return fileSaveError(Cause.squash(result.cause), resolve);
};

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
    result._tag === "Success" ? null : saveError(result, await getMessages()),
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
    return AsyncResult.failure<FilesWriteResult, FilesError>(
      Cause.fail(
        new FilesError({ reason: "conflict", current: shown.current, version: shown.version }),
      ),
    );
  }
  const edit = edits.get(key);
  const version = edit?.version ?? getFileData(target.environmentId, target.ref)?.version ?? "";
  const lost = unanswered.get(key) ?? [];
  // The file already holds its own text, unless a save whose answer never came changed it
  const result =
    edit?.base === contents && lost.length === 0
      ? succeeded(edit.version)
      : await putEdit(target, contents, version, lost);
  if (result._tag === "Success") {
    updateEdit(key, { type: "saved", contents, version: result.value.version });
    setFileBaseVersion(target.environmentId, target.ref, result.value.version);
    appAtomRegistry.set(errorAtom, null);
    return result;
  }
  const m = await getMessages();
  if (resolutions.get(key) === resolution) appAtomRegistry.set(errorAtom, saveError(result, m));
  return result;
};

const fileSaveSessions = createFileSaveSessions({
  debounceMs: 500,
  onPendingChange: (target, pending) => {
    const key = fileSaveKey(target);
    const current = appAtomRegistry.get(pendingFileSavesAtom);
    if (current.has(key) === pending) return;
    const next = new Set(current);
    if (pending) next.add(key);
    else next.delete(key);
    appAtomRegistry.set(pendingFileSavesAtom, next);
  },
  canPersist: ({ environmentId }) => readEnvironmentScope(environmentId, AuthFilesystemWriteScope),
  subscribeWritable: ({ environmentId }, onWritable) => {
    const sessionStateAtom = environmentSession.sessionStateAtom(environmentId);
    // A dropped connection keeps the stale grant while waiting, and reconnecting
    // resolves the same grant, so only a settled grant counts as regained access.
    const settledWritable = (state: Parameters<typeof sessionHasScope>[0]) =>
      !state.waiting && sessionHasScope(state, AuthFilesystemWriteScope);
    let writable = settledWritable(appAtomRegistry.get(sessionStateAtom));
    return appAtomRegistry.subscribe(sessionStateAtom, (state) => {
      const next = settledWritable(state);
      if (next && !writable) onWritable();
      writable = next;
    });
  },
  persist,
  confirm: ({ environmentId, ref }, contents) => confirmFileQueryData(environmentId, ref, contents),
  // A shown save status says why a save failed, so only a file whose status isn't shown gets a toast
  reportFailure: (target, result, onDismissed) => {
    if (result._tag === "Success" || fileSaveSessions.statusShown(target)) {
      // Nothing shows, so a failure after its status goes still gets a toast
      queueMicrotask(onDismissed);
      return () => {};
    }
    let closed = false;
    let dismiss: (() => void) | undefined;
    void getMessages().then((m) => {
      if (closed) return;
      const error = saveError(result, m);
      if (error === null) return onDismissed();
      const file = fileRefLabel(target.ref, target.hostLabel);
      const reason =
        error.reason === "conflict"
          ? m(msg("Not saved: this file changed since you started editing."))
          : error.message;
      const { path } = target.ref;
      const toastId = toastManager.add({
        type: "error",
        title: m(msg("Could not save file")),
        // Most server errors name the file by its path alone, so the host's label goes there
        description: reason.includes(path)
          ? reason.replace(path, () => file)
          : `${file}: ${reason}`,
        onRemove: onDismissed,
      });
      dismiss = () => toastManager.close(toastId);
    });
    return () => {
      closed = true;
      dismiss?.();
    };
  },
  readUnsaved: ({ environmentId, ref }) => getUnsavedFileContents(environmentId, ref),
});

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", (event) => {
    fileSaveSessions.flushAll();
    // Electron's window has no unload prompt, so a refused unload there would only block quitting
    if (isElectron) return;
    if (!fileEditsWouldBeLost(appAtomRegistry.get(pendingFileSavesAtom), unsavedFileOverlays())) {
      return;
    }
    event.preventDefault();
    // Older browsers show their prompt only for a returnValue
    event.returnValue = "";
  });
}

/** Holds the file's save session while the surface is mounted; the last surface to leave flushes. */
export function useFileSaveSession(target: FileSaveTarget) {
  const { environmentId, ref, hostLabel } = target;
  const { host, path } = ref;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the lease is a mount-scoped external resource; React runs every unmount cleanup before mount setups, so a surface switch flushes before the next surface recovers.
  useEffect(() => {
    return fileSaveSessions.acquire({ environmentId, ref: { host, path }, hostLabel });
  }, [environmentId, host, path, hostLabel]);
}

/** Marks the file's save status as shown while the view is mounted */
export function useFileSaveStatusView({ environmentId, ref }: FileSaveTarget) {
  const { host, path } = ref;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the count is a mount-scoped external resource that decides whether a failed save shows a toast.
  useEffect(
    () => fileSaveSessions.showStatus({ environmentId, ref: { host, path } }),
    [environmentId, host, path],
  );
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

/**
 * Drops a conflict over text the host no longer serves, so the next save asks the host again. The
 * file is read again, since the conflict may be newer than the read that refused it
 */
export function dropStaleFileConflict(target: FileSaveTarget): void {
  settleConflict(fileSaveKey(target));
  refreshFile(target.environmentId, target.ref);
}

/** Drops the unsaved edits and shows the file's current text, from the conflict when it has it */
export function discardFileEdits(
  target: FileSaveTarget,
  conflict?: Extract<FileSaveError, { reason: "conflict" }>,
): void {
  const key = fileSaveKey(target);
  settleConflict(key);
  edits.delete(key);
  fileSaveSessions.discard(target);
  if (conflict === undefined || conflict.current === null) {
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
  // The status shows in views that have no editor, like a CSV's table
  fileSaveSessions.save(target, contents);
}

/** Files open in a surface */
export function openFileSaveTargets(): FileSaveTarget[] {
  return fileSaveSessions.openTargets();
}

/**
 * Moves unsaved edits to where a moved tab now points, as on a worktree handoff, so they never
 * land in the old place. They stay a draft on the version they started from, so the first save
 * there runs the usual conflict check. False, moving nothing, when the target has unsaved edits
 * or a conflict of its own
 */
export function moveUnsavedFileEdits(
  environmentId: EnvironmentId,
  from: FileRef,
  to: FileRef,
): boolean {
  const contents = getUnsavedFileContents(environmentId, from);
  if (contents === null) return true;
  const source = { environmentId, ref: from };
  const target = { environmentId, ref: to };
  const sourceKey = fileSaveKey(source);
  const targetKey = fileSaveKey(target);
  if (
    getUnsavedFileContents(environmentId, to) !== null ||
    appAtomRegistry.get(fileSaveErrorAtom(targetKey))?.reason === "conflict"
  ) {
    return false;
  }
  const edit = edits.get(sourceKey);
  const version = edit?.version ?? getFileData(environmentId, from)?.version ?? "";
  fileSaveSessions.discard(source);
  edits.delete(sourceKey);
  unanswered.delete(sourceKey);
  settleConflict(sourceKey);
  clearFileQueryData(environmentId, from);
  replaceFileQueryData(environmentId, to, contents, version);
  edits.set(targetKey, { base: edit?.base ?? null, version, latest: contents });
  // A tab already open there never recovers the draft on its own
  fileSaveSessions.change(target, contents);
  return true;
}
