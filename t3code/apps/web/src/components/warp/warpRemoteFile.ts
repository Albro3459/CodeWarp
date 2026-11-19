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
// The socket of the tab that read each file last, which is the tab showing it: tabs share a file
// by label, and each reads when it shows. Saves and banner choices only act through it
const showingSockets = new Map<string, string>();
// The latest read of each file, so a slow one from another tab can't land over it
const latestReads = new Map<string, number>();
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
  showingSockets.set(key, socketPath);
  const readId = (latestReads.get(key) ?? 0) + 1;
  latestReads.set(key, readId);
  const { status, body } = await post("/api/warp/ssh/read", "POST", {
    socketPath,
    path: target.relativePath,
  });
  if (latestReads.get(key) !== readId) return;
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
      // A banner another tab's read raised doesn't apply to this connection
      appAtomRegistry.set(warpRemoteMovedAtom(key), null);
      // The same connection is back, so a save it couldn't make goes out now. That includes one
      // refused while another tab showed the file, which records no error
      if (appAtomRegistry.get(warpRemoteSaveErrorAtom(key))?.reason !== "conflict") {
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
    // The edits' base came from another tab's connection, which this tab never read over
    const showingSocket = showingSockets.get(key);
    if (showingSocket !== undefined && showingSocket !== base.socketPath) {
      void loadWarpRemoteFile(target, showingSocket);
      return saveFailed("Reading the file over this tab's SSH session first.");
    }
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
    // over the showing tab's socket asks the user
    if (result.kind === "error" && result.reason === "moved") {
      void loadWarpRemoteFile(target, showingSockets.get(key) ?? base.socketPath);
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
 * The waiting read when the tab at `socketPath` made it and still shows the file. Else that tab
 * reads again, which raises or clears the banner for its own connection
 */
function movedForTab(target: FileSaveTarget, socketPath: string): WarpRemoteBase | null {
  const key = fileSaveKey(target);
  const moved = appAtomRegistry.get(warpRemoteMovedAtom(key));
  if (moved?.socketPath === socketPath && showingSockets.get(key) === socketPath) return moved;
  void loadWarpRemoteFile(target, socketPath);
  return null;
}

/**
 * Saves edits made over an earlier SSH session through the one the tab at `socketPath` just read
 * the file over. The version check still refuses a file that changed since the edits' own read
 */
export function saveWarpRemoteEditsHere(target: FileSaveTarget, socketPath: string): void {
  const key = fileSaveKey(target);
  const moved = movedForTab(target, socketPath);
  if (!moved) return;
  const base = bases.get(key);
  const unsaved = getUnsavedProjectFileQueryData(
    target.environmentId,
    target.cwd,
    target.relativePath,
  );
  appAtomRegistry.set(warpRemoteMovedAtom(key), null);
  if (!base || !unsaved) return;
  bases.set(key, { ...base, socketPath: moved.socketPath, connection: moved.connection });
  appAtomRegistry.set(warpRemoteSaveErrorAtom(key), null);
  sessions.change(target, unsaved.contents);
}

/** Drops edits made over an earlier SSH session and shows the file the tab at `socketPath` read */
export function discardWarpRemoteEditsHere(target: FileSaveTarget, socketPath: string): void {
  const key = fileSaveKey(target);
  const moved = movedForTab(target, socketPath);
  if (!moved) return;
  appAtomRegistry.set(warpRemoteMovedAtom(key), null);
  if (moved.contents === null) return;
  bases.set(key, moved);
  settleConflict(key);
  clearProjectFileQueryData(target.environmentId, target.cwd, target.relativePath);
  showWarpRemoteContents(target, moved.contents);
  // Saving the file's own text writes nothing and ends the pending save
  sessions.change(target, moved.contents);
}
