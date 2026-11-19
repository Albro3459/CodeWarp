import { AuthTerminalOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "~/state/session";

import { remoteFileLabel, type RemoteFileHost } from "../../rightPanelStore";
import {
  createFileSaveSessions,
  fileSaveKey,
  type FileSaveSessions,
  type FileSaveTarget,
} from "../files/fileSaveSessions";
import {
  clearProjectFileQueryData,
  getProjectFileContents,
  getUnsavedProjectFileQueryData,
  optimisticFileAtom,
} from "../files/projectFilesQueryState";
import {
  type WarpRemoteError,
  type WarpRemoteRead,
  warpRemoteEditsOnRead,
  warpRemoteReadResult,
  warpRemoteSaveResult,
} from "./warpRemoteFile.logic";

type WarpRemoteFileState = { readonly kind: "loading" } | WarpRemoteRead | WarpRemoteError;

export type WarpRemoteSaveError =
  | { readonly reason: "conflict"; readonly version: string; readonly current: string | null }
  | { readonly reason: "failed"; readonly message: string };

export const warpRemoteFileAtom = Atom.family((key: string) =>
  Atom.make<WarpRemoteFileState>({ kind: "loading" }).pipe(
    Atom.keepAlive,
    Atom.withLabel(`warp-remote-file:${key}`),
  ),
);

export const warpRemoteSaveErrorAtom = Atom.family((key: string) =>
  Atom.make<WarpRemoteSaveError | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`warp-remote-save-error:${key}`),
  ),
);

type WarpRemoteBase = {
  readonly version: string;
  /** null when unknown, like a conflict over a file too large to send back */
  readonly contents: string | null;
  readonly socketPath: string;
  readonly connection: string;
};

/** A read over another SSH connection than unsaved edits were made over, waiting for the user */
export const warpRemoteMovedAtom = Atom.family((key: string) =>
  Atom.make<WarpRemoteBase | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`warp-remote-moved:${key}`),
  ),
);

// The workspace read query never answers for a remote file, so a saved copy stays until replaced
const NO_QUERY = Atom.make(null).pipe(Atom.withLabel("warp-remote-file:no-query"));

// What each open file's edits are based on: the version a save must find, and the connection it
// was read over, which saves go through
const bases = new Map<string, WarpRemoteBase>();
// Bumped by each click on a conflict button, so a save that started before it shows no error
const resolutions = new Map<string, number>();

/**
 * The save target of a remote file, keyed by host and path like its tab, so unsaved edits outlive
 * the SSH session. They only move to another connection when the user says so
 */
export function warpRemoteSaveTarget(
  environmentId: EnvironmentId,
  remote: RemoteFileHost,
  path: string,
): FileSaveTarget {
  return { environmentId, cwd: `ssh:${remoteFileLabel(remote, "")}`, relativePath: path };
}

/** Shows `contents` as the file's saved text in the editor, which reads it from the file cache */
function showWarpRemoteContents(target: FileSaveTarget, contents: string): void {
  appAtomRegistry.set(optimisticFileAtom(target.environmentId, target.cwd, target.relativePath), {
    saved: true,
    confirmingQuery: NO_QUERY,
    data: {
      relativePath: target.relativePath,
      contents,
      byteLength: new TextEncoder().encode(contents).byteLength,
      truncated: false,
    },
  });
}

const post = async (url: string, method: string, body: unknown) => {
  try {
    const response = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    return { status: response.status, body: await response.text() };
  } catch {
    return {
      status: 0,
      body: JSON.stringify({ reason: "failed", message: "Couldn't reach the server." }),
    };
  }
};

/** Reads a remote file or folder. Unsaved edits stay, with the base they were made on */
export async function loadWarpRemoteFile(
  target: FileSaveTarget,
  socketPath: string,
): Promise<void> {
  const key = fileSaveKey(target);
  const { status, body } = await post("/api/warp/ssh/read", "POST", {
    socketPath,
    path: target.relativePath,
  });
  const read = warpRemoteReadResult(status, body);
  appAtomRegistry.set(warpRemoteFileAtom(key), read);
  if (read.kind !== "file") return;
  const unsaved = getUnsavedProjectFileQueryData(
    target.environmentId,
    target.cwd,
    target.relativePath,
  );
  const base = {
    version: read.version,
    contents: read.contents,
    socketPath,
    connection: read.connection,
  };
  switch (
    warpRemoteEditsOnRead(bases.get(key)?.connection ?? null, read.connection, unsaved !== null)
  ) {
    case "show":
      bases.set(key, base);
      appAtomRegistry.set(warpRemoteMovedAtom(key), null);
      showWarpRemoteContents(target, read.contents);
      return;
    case "keep":
      // The same connection is back, so a save it couldn't make goes out now
      if (appAtomRegistry.get(warpRemoteSaveErrorAtom(key))?.reason === "failed") {
        appAtomRegistry.set(warpRemoteSaveErrorAtom(key), null);
        sessions.change(target, unsaved!.contents);
      }
      return;
    case "confirm":
      appAtomRegistry.set(warpRemoteMovedAtom(key), base);
  }
}

const canSave = (environmentId: EnvironmentId) =>
  readEnvironmentScope(environmentId, AuthTerminalOperateScope);

const saveFailed = (message: string): AtomCommandResult<void, WarpRemoteSaveError> =>
  AsyncResult.failure(Cause.fail({ reason: "failed", message } as const));

const sessions = createFileSaveSessions({
  debounceMs: 500,
  canPersist: ({ environmentId }) => canSave(environmentId),
  subscribeWritable: ({ environmentId }, onWritable) => {
    let writable = canSave(environmentId);
    return appAtomRegistry.subscribe(
      environmentSession.sessionStateAtom(environmentId),
      (state) => {
        const next = sessionHasScope(state, AuthTerminalOperateScope);
        if (next && !writable) onWritable();
        writable = next;
      },
    );
  },
  persist: async (target, contents) => {
    const key = fileSaveKey(target);
    const resolution = resolutions.get(key);
    const errorAtom = warpRemoteSaveErrorAtom(key);
    const shown = appAtomRegistry.get(errorAtom);
    // Each save would find the same change until the user picks a way out of the conflict
    if (shown?.reason === "conflict") return AsyncResult.failure(Cause.fail(shown));
    if (appAtomRegistry.get(warpRemoteMovedAtom(key))) {
      return saveFailed("Choose whether to save these edits over this SSH session.");
    }
    const base = bases.get(key);
    if (!base) return saveFailed("Reopen the file to save it.");
    // The file's own text, like after discarding edits, needs no write
    if (base.contents !== null && contents === base.contents) {
      appAtomRegistry.set(errorAtom, null);
      return AsyncResult.success(undefined);
    }
    const { status, body } = await post("/api/warp/ssh/file", "PUT", {
      socketPath: base.socketPath,
      path: target.relativePath,
      version: base.version,
      connection: base.connection,
      contents,
    });
    const result = warpRemoteSaveResult(status, body);
    if (result.kind === "saved") {
      bases.set(key, { ...base, version: result.version, contents });
      appAtomRegistry.set(errorAtom, null);
      return AsyncResult.success(undefined);
    }
    // A new master at the socket, like an ssh to another host from the same pane: reading again
    // over it asks the user
    if (result.kind === "error" && result.reason === "moved") {
      void loadWarpRemoteFile(target, base.socketPath);
    }
    const error: WarpRemoteSaveError =
      result.kind === "conflict"
        ? { reason: "conflict", version: result.version, current: result.current }
        : { reason: "failed", message: result.message };
    if (resolutions.get(key) === resolution) appAtomRegistry.set(errorAtom, error);
    return AsyncResult.failure(Cause.fail(error));
  },
  confirm: (target, contents) => {
    if (
      getProjectFileContents(target.environmentId, target.cwd, target.relativePath) !== contents
    ) {
      return false;
    }
    clearProjectFileQueryData(target.environmentId, target.cwd, target.relativePath);
    showWarpRemoteContents(target, contents);
    return true;
  },
  readUnsaved: ({ environmentId, cwd, relativePath }) =>
    getUnsavedProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? null,
});

/** Saves remote files over SSH, refusing a file changed since it was read */
export const warpRemoteFileSaveSessions: FileSaveSessions = {
  acquire: sessions.acquire,
  change: (target, contents) => sessions.change(target, contents),
};

const settleConflict = (key: string) => {
  resolutions.set(key, (resolutions.get(key) ?? 0) + 1);
  appAtomRegistry.set(warpRemoteSaveErrorAtom(key), null);
};

/** Drops the edits a conflict refused and shows the file as it is now */
export async function discardWarpRemoteEdits(
  target: FileSaveTarget,
  remote: RemoteFileHost,
): Promise<void> {
  const key = fileSaveKey(target);
  settleConflict(key);
  clearProjectFileQueryData(target.environmentId, target.cwd, target.relativePath);
  await loadWarpRemoteFile(target, remote.socketPath);
  const base = bases.get(key);
  // Saving the file's own text writes nothing and ends the pending save
  if (base?.contents != null) sessions.change(target, base.contents);
}

/** Saves the edits over the change a conflict refused */
export function overwriteWarpRemoteFile(
  target: FileSaveTarget,
  conflict: { readonly version: string; readonly current: string | null },
): void {
  const key = fileSaveKey(target);
  const contents = getProjectFileContents(target.environmentId, target.cwd, target.relativePath);
  settleConflict(key);
  if (contents === undefined) return;
  const base = bases.get(key);
  if (base) bases.set(key, { ...base, version: conflict.version, contents: conflict.current });
  sessions.change(target, contents);
}

/**
 * Saves edits made over an earlier SSH session through the one that just read the file. The
 * version check still refuses a file that changed since the edits' own read
 */
export function saveWarpRemoteEditsHere(target: FileSaveTarget): void {
  const key = fileSaveKey(target);
  const moved = appAtomRegistry.get(warpRemoteMovedAtom(key));
  const base = bases.get(key);
  const unsaved = getUnsavedProjectFileQueryData(
    target.environmentId,
    target.cwd,
    target.relativePath,
  );
  appAtomRegistry.set(warpRemoteMovedAtom(key), null);
  if (!moved || !base || !unsaved) return;
  bases.set(key, { ...base, socketPath: moved.socketPath, connection: moved.connection });
  appAtomRegistry.set(warpRemoteSaveErrorAtom(key), null);
  sessions.change(target, unsaved.contents);
}

/** Drops edits made over an earlier SSH session and shows the file this one read */
export function discardWarpRemoteEditsHere(target: FileSaveTarget): void {
  const key = fileSaveKey(target);
  const moved = appAtomRegistry.get(warpRemoteMovedAtom(key));
  appAtomRegistry.set(warpRemoteMovedAtom(key), null);
  if (!moved || moved.contents === null) return;
  bases.set(key, moved);
  settleConflict(key);
  clearProjectFileQueryData(target.environmentId, target.cwd, target.relativePath);
  showWarpRemoteContents(target, moved.contents);
  // Saving the file's own text writes nothing and ends the pending save
  sessions.change(target, moved.contents);
}
