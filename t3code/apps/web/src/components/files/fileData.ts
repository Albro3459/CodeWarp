import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, useMessages } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type FileHostId,
  type FileRef,
  FilesError,
  type FilesListResult,
  type FilesReadResult,
  type FilesSearchContentsInput,
} from "@t3tools/contracts/files";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useEffectEvent, useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { filesEnvironment } from "~/state/files";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { useDebouncedValue } from "~/state/queries";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";

import { joinFilePath, relativeFilePath } from "./filePath";

/** Every file the panel shows goes through here, keyed by `FileRef`, on any host */

const EMPTY_FILE_QUERY_ATOM = Atom.make(AsyncResult.initial<FilesReadResult, never>(false)).pipe(
  Atom.withLabel("file-query:empty"),
);
const EMPTY_LIST_QUERY_ATOM = Atom.make(AsyncResult.initial<FilesListResult, never>(false));
const NO_OVERLAY_ATOM = Atom.make(null);

const isFilesError = Schema.is(FilesError);

export const fileRefEquals = (left: FileRef, right: FileRef) =>
  left.host === right.host && left.path === right.path;

export function fileQueryAtom(environmentId: EnvironmentId, ref: FileRef) {
  return filesEnvironment.read({ environmentId, input: { ref } });
}

export function optimisticFileAtom(environmentId: EnvironmentId, ref: FileRef) {
  return filesEnvironment.optimisticFile(environmentId, ref);
}

// Dirty contents must survive a closed preview, including failed or unauthorized saves.
const unsavedFileMounts = new Map<ReturnType<typeof optimisticFileAtom>, () => void>();

function releaseUnsavedFile(atom: ReturnType<typeof optimisticFileAtom>): void {
  const unmount = unsavedFileMounts.get(atom);
  unsavedFileMounts.delete(atom);
  unmount?.();
}

function readFileQueryData(environmentId: EnvironmentId, ref: FileRef): FilesReadResult | null {
  const result = appAtomRegistry.get(fileQueryAtom(environmentId, ref));
  return Option.getOrNull(AsyncResult.value(result));
}

/** What the editor shows: unsaved or just-saved text, else the last read */
export function getFileData(environmentId: EnvironmentId, ref: FileRef): FilesReadResult | null {
  return (
    appAtomRegistry.get(optimisticFileAtom(environmentId, ref))?.data ??
    readFileQueryData(environmentId, ref)
  );
}

/** The overlays of every file given unsaved text, saved since or not */
export function unsavedFileOverlays() {
  return [...unsavedFileMounts.keys()].map((atom) => appAtomRegistry.get(atom));
}

/** Shows `contents` over the read, still based on the version shown before */
export function setFileQueryData(environmentId: EnvironmentId, ref: FileRef, contents: string) {
  const atom = optimisticFileAtom(environmentId, ref);
  if (!unsavedFileMounts.has(atom)) unsavedFileMounts.set(atom, appAtomRegistry.mount(atom));
  const shown = getFileData(environmentId, ref);
  appAtomRegistry.set(atom, {
    saved: false,
    data: {
      contents,
      version: shown?.version ?? "",
      byteLength: new TextEncoder().encode(contents).byteLength,
      truncated: false,
      writable: shown?.writable ?? true,
    },
  });
}

/** Shows the file's own text at `version`, as after a conflict, with nothing left to save */
export function replaceFileQueryData(
  environmentId: EnvironmentId,
  ref: FileRef,
  contents: string,
  version: string,
) {
  setFileQueryData(environmentId, ref, contents);
  setFileBaseVersion(environmentId, ref, version);
}

export function getUnsavedFileContents(environmentId: EnvironmentId, ref: FileRef): string | null {
  const optimistic = appAtomRegistry.get(optimisticFileAtom(environmentId, ref));
  return optimistic && !optimistic.saved ? optimistic.data.contents : null;
}

/** Moves the shown text onto the version a save or conflict reported */
export function setFileBaseVersion(environmentId: EnvironmentId, ref: FileRef, version: string) {
  const atom = optimisticFileAtom(environmentId, ref);
  const optimistic = appAtomRegistry.get(atom);
  if (optimistic)
    appAtomRegistry.set(atom, { ...optimistic, data: { ...optimistic.data, version } });
}

/**
 * Marks `contents` saved once the file holds them, so the next read replaces them. False when
 * newer unsaved text is shown
 */
export function confirmFileQueryData(
  environmentId: EnvironmentId,
  ref: FileRef,
  contents: string,
): boolean {
  const atom = optimisticFileAtom(environmentId, ref);
  const optimistic = appAtomRegistry.get(atom);
  if (optimistic?.data.contents !== contents) return false;
  const queryAtom = fileQueryAtom(environmentId, ref);
  appAtomRegistry.set(atom, { ...optimistic, saved: true, confirmingQuery: queryAtom });
  // Refresh first: it restarts the idle read's TTL, so the read never outlives this overlay.
  appAtomRegistry.refresh(queryAtom);
  releaseUnsavedFile(atom);
  return true;
}

/** Drops unsaved text */
export function clearFileQueryData(environmentId: EnvironmentId, ref: FileRef): void {
  const atom = optimisticFileAtom(environmentId, ref);
  appAtomRegistry.set(atom, null);
  releaseUnsavedFile(atom);
}

/** Starts a new read even when one is running, since it may have started before a change */
export function refreshFile(environmentId: EnvironmentId, ref: FileRef): void {
  const query = fileQueryAtom(environmentId, ref);
  appAtomRegistry.refresh(query);
  void executeAtomQuery(appAtomRegistry, query, { reportFailure: false, reportDefect: false });
}

export function writeFile(
  environmentId: EnvironmentId,
  ref: FileRef,
  contents: string,
  expectedVersion: string,
) {
  return runAtomCommand(
    appAtomRegistry,
    filesEnvironment.write,
    { environmentId, input: { ref, contents, expectedVersion } },
    { reportFailure: false },
  );
}

function failureCause<A>(result: AsyncResult.AsyncResult<A, unknown>): unknown {
  return result._tag === "Failure" ? Cause.squash(result.cause) : null;
}

function errorMessage(cause: unknown, m: MessageResolver): string | null {
  if (cause === null) return null;
  return thrownErrorMessage(cause, m) ?? m(msg("Couldn't read the file."));
}

export interface FileQueryState {
  readonly data: FilesReadResult | null;
  readonly error: string | null;
  readonly readError: FilesError | null;
  /** Why the host won't take the unsaved draft in `data`, after a refused or truncated read */
  readonly draftRefusal: FilesError | null;
  readonly isPending: boolean;
  /** A folder or special file */
  readonly isNotFile: boolean;
  readonly isFile: boolean;
  readonly refresh: () => void;
}

export function useFileQuery(
  environmentId: EnvironmentId,
  ref: FileRef | null,
  enabled = true,
): FileQueryState {
  const m = useMessages();
  const fileAccess = useFilesystemReadAccess(environmentId, m);
  const { canReadFiles } = fileAccess;
  const atom =
    enabled && canReadFiles && ref !== null
      ? fileQueryAtom(environmentId, ref)
      : EMPTY_FILE_QUERY_ATOM;
  const result = useAtomValue(atom);
  const refreshAtom = useAtomRefresh(atom);
  const optimistic = useAtomValue(
    ref === null ? NO_OVERLAY_ATOM : optimisticFileAtom(environmentId, ref),
  );
  const cause = failureCause(result);
  const readError = isFilesError(cause) ? cause : null;
  // A file the host now rejects keeps only a draft, or its live editor would autosave old text back
  const isRejected =
    readError !== null && ["missing", "binary", "too-large", "denied"].includes(readError.reason);
  const readData = isRejected ? null : AsyncResult.getOrElse(result, () => null);
  // Saved text waits out the read its save asked for, which still holds the old refusal
  const overlay = isRejected && !result.waiting && optimistic?.saved !== false ? null : optimistic;
  const data = canReadFiles ? (overlay?.data ?? readData) : null;
  const refusal = isRejected
    ? readError
    : result._tag === "Success" && result.value.truncated && ref !== null
      ? new FilesError({ reason: "too-large", path: ref.path })
      : null;
  const isNotFile = readError?.reason === "not-file";
  return {
    data,
    error:
      !enabled || fileAccess.isPending
        ? null
        : canReadFiles
          ? errorMessage(cause, m)
          : (fileAccess.error ?? m(msg("This connection cannot read host files."))),
    readError,
    draftRefusal: optimistic?.saved === false ? refusal : null,
    isPending: enabled && (fileAccess.isPending || result.waiting),
    isNotFile,
    // A folder error overrides cached contents retained across failed refreshes.
    isFile: !isNotFile && (data !== null || readError?.reason === "binary"),
    refresh: () => refreshAtom(),
  };
}

/** Lists folders in one request; one answer per path, in order */
export async function listFolders(
  environmentId: EnvironmentId,
  host: FileHostId,
  paths: ReadonlyArray<string>,
  limit?: number,
) {
  const atom = filesEnvironment.list({
    environmentId,
    input: { host, paths, ...(limit === undefined ? {} : { limit }) },
  });
  const listing = appAtomRegistry
    .getNodes()
    .get(atom.initialValueTarget ?? atom)
    ?.valueOption();
  // A listing already on its way, as one a closed explorer asked for, may predate the latest write
  const joined = listing?._tag === "Some" && listing.value.waiting;
  const result = await executeAtomQuery(appAtomRegistry, atom, {
    refresh: true,
    reportFailure: false,
    reportDefect: false,
  });
  return { result, joined };
}

/** Whether each path is a file, a folder or missing, in order */
export function statPaths(
  environmentId: EnvironmentId,
  host: FileHostId,
  paths: ReadonlyArray<string>,
) {
  return executeAtomQuery(
    appAtomRegistry,
    filesEnvironment.stat({ environmentId, input: { host, paths } }),
    { refresh: true, reportFailure: false, reportDefect: false },
  );
}

/** One folder's entries, for menus. `revision` re-reads it, as a workspace mutation id does */
export function useFolderListing(
  environmentId: EnvironmentId,
  folder: FileRef,
  revision: string | null,
) {
  const m = useMessages();
  const fileAccess = useFilesystemReadAccess(environmentId, m);
  const atom = fileAccess.canReadFiles
    ? filesEnvironment.list({ environmentId, input: { host: folder.host, paths: [folder.path] } })
    : EMPTY_LIST_QUERY_ATOM;
  const result = useAtomValue(
    revisionedQuery(atom, fileAccess.canReadFiles ? revision : undefined),
  );
  const refreshAtom = useAtomRefresh(atom);
  const listed = AsyncResult.getOrElse(result, () => null)?.folders[0] ?? null;
  return {
    folder: listed,
    error: fileAccess.isPending
      ? null
      : fileAccess.canReadFiles
        ? errorMessage(failureCause(result), m)
        : (fileAccess.error ?? m(msg("This connection cannot read host files."))),
    isPending: fileAccess.isPending || result.waiting,
    refresh: () => refreshAtom(),
  };
}

const NAME_SEARCH_DEBOUNCE_MS = 120;

/** Lets the server search the thread's project index for a folder inside it, warm or cold */
const searchWorkspace = (root: FileRef, workspaceRoot: string | null) =>
  root.host === "local" &&
  workspaceRoot !== null &&
  relativeFilePath(root.path, workspaceRoot) !== null
    ? { workspaceRoot }
    : {};

/** Paths under `root` whose name matches `query` */
export function useFileNameSearch(
  environmentId: EnvironmentId,
  root: FileRef,
  workspaceRoot: string | null,
  rawQuery: string,
  limit: number,
) {
  const query = rawQuery.trim().slice(0, 256);
  const debouncedQuery = useDebouncedValue(query, NAME_SEARCH_DEBOUNCE_MS);
  const m = useMessages();
  const fileAccess = useFilesystemReadAccess(environmentId, m);
  const result = useEnvironmentQuery(
    fileAccess.canReadFiles && debouncedQuery.length > 0
      ? filesEnvironment.searchNames({
          environmentId,
          input: {
            host: root.host,
            root: root.path,
            query: debouncedQuery,
            limit,
            ...searchWorkspace(root, workspaceRoot),
          },
        })
      : null,
    m,
  );
  return {
    matches: result.data?.matches ?? [],
    truncated: result.data?.truncated ?? false,
    error: query.length === 0 ? null : result.error,
    isPending: query !== debouncedQuery || (debouncedQuery.length > 0 && result.isPending),
    refresh: result.refresh,
  };
}

const CONTENT_SEARCH_DEBOUNCE_MS = 120;
const CONTENT_SEARCH_LIMIT = 500;
const CONTENT_SEARCH_QUERY_MAX_LENGTH = 256;

/** Matching lines under `root`, with absolute paths */
export function useFileContentSearch(
  environmentId: EnvironmentId,
  root: FileRef,
  workspaceRoot: string | null,
  options: Pick<FilesSearchContentsInput, "query" | "caseSensitive" | "wholeWord" | "useRegex">,
) {
  const m = useMessages();
  const fileAccess = useFilesystemReadAccess(environmentId, m);
  const { canReadFiles } = fileAccess;
  const isCheckingAccess = fileAccess.isPending;
  // Preserve query whitespace; trim only to detect blank input.
  const { query } = options;
  const hasQuery = query.trim().length > 0;
  const queryTooLong = query.length > CONTENT_SEARCH_QUERY_MAX_LENGTH;
  const debouncedQuery = useDebouncedValue(query, CONTENT_SEARCH_DEBOUNCE_MS);
  const result = useEnvironmentQuery(
    canReadFiles &&
      hasQuery &&
      !queryTooLong &&
      debouncedQuery.trim().length > 0 &&
      debouncedQuery.length <= CONTENT_SEARCH_QUERY_MAX_LENGTH
      ? filesEnvironment.searchContents({
          environmentId,
          input: {
            host: root.host,
            root: root.path,
            query: debouncedQuery,
            limit: CONTENT_SEARCH_LIMIT,
            caseSensitive: options.caseSensitive,
            wholeWord: options.wholeWord,
            useRegex: options.useRegex,
            ...searchWorkspace(root, workspaceRoot),
          },
        })
      : null,
    m,
  );
  // A longer query keeps showing the last matches for the same folder and options until it answers.
  const sourceKey = JSON.stringify([
    environmentId,
    root.host,
    root.path,
    options.caseSensitive,
    options.wholeWord,
    options.useRegex,
  ]);
  const [settled, setSettled] = useState<{
    readonly sourceKey: string;
    readonly data: NonNullable<typeof result.data>;
  } | null>(null);
  if (result.data !== null && settled?.data !== result.data) {
    setSettled({ sourceKey, data: result.data });
  }
  const shownData =
    result.data ??
    (result.isPending && !result.error && settled?.sourceKey === sourceKey ? settled.data : null);
  return {
    canReadFiles,
    isCheckingAccess,
    matches: shownData?.matches ?? [],
    error: isCheckingAccess
      ? null
      : !canReadFiles
        ? (fileAccess.error ?? m(msg("This connection cannot search host files.")))
        : queryTooLong
          ? m(msg`Search is limited to ${{ count: CONTENT_SEARCH_QUERY_MAX_LENGTH }} characters.`)
          : result.error,
    isPending:
      isCheckingAccess ||
      (canReadFiles && hasQuery && !queryTooLong && (query !== debouncedQuery || result.isPending)),
    hasQuery,
    truncated: shownData?.truncated ?? false,
    invalidRegex: options.useRegex && shownData?.regexFallbackError !== undefined,
  };
}

/** The asset for a file's bytes. `download` serves any type, for viewers that read bytes */
export function hostFileResource(
  ref: FileRef,
  download = false,
): Extract<AssetResource, { _tag: "host-file" }> {
  return {
    _tag: "host-file",
    host: ref.host,
    path: ref.path,
    ...(download ? { disposition: "attachment" as const } : {}),
  };
}

export function t3ProjectFileRef(workspaceRoot: string): FileRef {
  return { host: "local", path: joinFilePath(workspaceRoot, T3_PROJECT_FILE_NAME) };
}

/** `t3.json`'s text, following unsaved edits in the panel. A missing file has none */
export function t3ProjectFileContents(
  result: AsyncResult.AsyncResult<FilesReadResult, unknown>,
  optimistic: FilesReadResult | null,
): string | null {
  const data = optimistic ?? AsyncResult.getOrElse(result, () => null);
  return data && !data.truncated ? data.contents : null;
}

/** `t3.json` at a workspace root */
export function useT3ProjectFileContents(
  environmentId: EnvironmentId,
  workspaceRoot: string | null,
) {
  const m = useMessages();
  const fileAccess = useFilesystemReadAccess(environmentId, m);
  const ref = workspaceRoot === null ? null : t3ProjectFileRef(workspaceRoot);
  const result = useAtomValue(
    ref !== null && fileAccess.canReadFiles
      ? fileQueryAtom(environmentId, ref)
      : EMPTY_FILE_QUERY_ATOM,
  );
  const optimistic = useAtomValue(
    ref === null ? NO_OVERLAY_ATOM : optimisticFileAtom(environmentId, ref),
  );
  const contents = t3ProjectFileContents(result, optimistic?.data ?? null);
  return {
    contents,
    isPending: ref !== null && contents === null && (fileAccess.isPending || result.waiting),
  };
}

/** Re-reads on window focus, for files outside a workspace that no workspace mutation covers */
export function useWindowFocusRefresh(enabled: boolean, refresh: () => void) {
  const onFocus = useEffectEvent(refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the window regaining focus, when files outside a workspace may have changed
  useEffect(() => {
    if (!enabled) return;
    const listener = () => onFocus();
    window.addEventListener("focus", listener);
    return () => window.removeEventListener("focus", listener);
  }, [enabled]);
}
