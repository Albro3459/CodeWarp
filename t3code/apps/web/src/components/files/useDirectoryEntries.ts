import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useMessages, msg } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type FileRef,
  FILES_LIST_MAX_LIMIT,
  FilesError,
  type FilesErrorReason,
  type FilesListFolder,
} from "@t3tools/contracts/files";
import type { ProjectEntry } from "@t3tools/contracts/project";
import { useAtomMount, useAtomSubscribe } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";

import { listFolders } from "./fileData";
import { joinFilePath } from "./filePath";

const isFilesError = Schema.is(FilesError);

// The server's cap on folders per request
const LIST_BATCH_LIMIT = 64;
// The server's default cap on entries per folder
const FOLDER_ENTRIES_STEP = 5000;

/** `symlink` marks a link to a folder, which expand all leaves closed since links can loop */
export type DirectoryEntry = ProjectEntry & { readonly symlink?: true };

type FolderError = { readonly message: string; readonly reason: FilesErrorReason | null };
type FolderAnswer = { readonly joined: boolean } & (
  | { readonly folder: FilesListFolder }
  | { readonly error: FolderError }
);

/**
 * Folders under `root` by path relative to it, "" for the root. Folders asked for in the same
 * task share one request, so expanding every folder lists one depth per call
 */
export function useDirectoryEntries(environmentId: EnvironmentId, root: FileRef) {
  const m = useMessages();
  const [directories, setDirectories] = useState(new Map<string, readonly DirectoryEntry[]>());
  // Folders whose listing stopped at its cap
  const [truncated, setTruncated] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState(new Map<string, FolderError>());
  const [pending, setPending] = useState(1);
  const [loadingDirectories, setLoadingDirectories] = useState<ReadonlySet<string>>(
    () => new Set([""]),
  );
  // Source of truth for `directories`, so a listing can purge folders it no longer holds.
  const listings = useRef(new Map<string, readonly DirectoryEntry[]>());
  // Raised caps, for folders where someone asked for more entries
  const limits = useRef(new Map<string, number>());
  const requests = useRef(new Map<string, Promise<void>>());
  const followUpRefreshes = useRef(new Map<string, Promise<void>>());
  const loaded = useRef(new Set<string>());
  const requested = useRef(new Set<string>());
  // Listed folders a refresh has not read again yet. `revalidate` reads one once it is on screen.
  const stale = useRef(new Set<string>());
  const active = useRef(true);
  const queued = useRef(new Map<string, (answer: FolderAnswer) => void>());

  const listBatch = (
    batch: ReadonlyArray<[string, (answer: FolderAnswer) => void]>,
    limit: number | undefined,
  ) => {
    for (let start = 0; start < batch.length; start += LIST_BATCH_LIMIT) {
      const chunk = batch.slice(start, start + LIST_BATCH_LIMIT);
      void listFolders(
        environmentId,
        root.host,
        chunk.map(([directoryPath]) => joinFilePath(root.path, directoryPath)),
        limit,
      ).then(({ result, joined }) => {
        chunk.forEach(([, answer], index) => {
          const folder = result._tag === "Success" ? result.value.folders[index] : undefined;
          if (folder) {
            answer({ joined, folder });
            return;
          }
          const cause = result._tag === "Success" ? null : Cause.squash(result.cause);
          answer({
            joined,
            error: {
              message: thrownErrorMessage(cause, m) ?? m(msg("Unable to load folder.")),
              reason: isFilesError(cause) ? cause.reason : null,
            },
          });
        });
      });
    }
  };

  // Folders at the default cap share requests, and one with a raised cap goes alone
  const flush = () => {
    const batch = [...queued.current];
    queued.current.clear();
    const raised = batch.filter(([directoryPath]) => limits.current.has(directoryPath));
    listBatch(
      batch.filter(([directoryPath]) => !limits.current.has(directoryPath)),
      undefined,
    );
    for (const entry of raised) listBatch([entry], limits.current.get(entry[0]));
  };

  const list = (directoryPath: string) =>
    new Promise<FolderAnswer>((resolve) => {
      if (queued.current.size === 0) queueMicrotask(flush);
      queued.current.set(directoryPath, resolve);
    });

  const fail = (directoryPath: string, error: FolderError) => {
    loaded.current.delete(directoryPath);
    setErrors((previous) => new Map(previous).set(directoryPath, error));
  };

  const apply = (directoryPath: string, answer: FolderAnswer) => {
    if ("error" in answer) return fail(directoryPath, answer.error);
    const { folder } = answer;
    if (folder._tag === "failed") {
      return fail(directoryPath, {
        message:
          folder.reason === "missing"
            ? m(msg("This folder doesn't exist."))
            : folder.reason === "denied"
              ? m(msg("Permission denied."))
              : m(msg("Unable to load folder.")),
        reason: folder.reason,
      });
    }
    const prefix = directoryPath === "" ? "" : `${directoryPath}/`;
    const children = folder.entries.map((entry): DirectoryEntry => ({
      path: `${prefix}${entry.name}`,
      kind: entry.kind,
      ...(entry.ignored ? { ignored: true } : {}),
      ...(entry.symlink ? { symlink: true } : {}),
    }));
    const listed = listings.current.get(directoryPath);
    const next = new Map(listings.current).set(directoryPath, children);
    const childDirectories = new Set(
      children.filter((entry) => entry.kind === "directory").map((entry) => entry.path),
    );
    const removed = [...requested.current].filter((path) => {
      if (path === directoryPath || !path.startsWith(prefix)) return false;
      const slash = path.indexOf("/", prefix.length);
      return !childDirectories.has(slash === -1 ? path : path.slice(0, slash));
    });
    for (const path of removed) {
      next.delete(path);
      limits.current.delete(path);
      loaded.current.delete(path);
      requested.current.delete(path);
      stale.current.delete(path);
      requests.current.delete(path);
      followUpRefreshes.current.delete(path);
    }
    // A refresh that finds a folder as it was publishes nothing, so the tree is not rebuilt.
    const unchanged =
      removed.length === 0 &&
      listed?.length === children.length &&
      children.every((entry, index) => {
        const known = listed[index]!;
        return (
          entry.path === known.path &&
          entry.kind === known.kind &&
          entry.ignored === known.ignored &&
          entry.symlink === known.symlink
        );
      });
    if (!unchanged) {
      listings.current = next;
      setDirectories(next);
    }
    setTruncated((previous) => {
      const stale = removed.filter((path) => previous.has(path));
      if (previous.has(directoryPath) === folder.truncated && stale.length === 0) return previous;
      const remaining = new Set(previous);
      for (const path of stale) remaining.delete(path);
      if (folder.truncated) remaining.add(directoryPath);
      else remaining.delete(directoryPath);
      return remaining;
    });
    if (removed.length > 0)
      setLoadingDirectories((previous) => {
        const remaining = new Set(previous);
        for (const path of removed) remaining.delete(path);
        return remaining;
      });
    setErrors((previous) => {
      const cleared = [directoryPath, ...removed].filter((path) => previous.has(path));
      if (cleared.length === 0) return previous;
      const remaining = new Map(previous);
      for (const path of cleared) remaining.delete(path);
      return remaining;
    });
  };

  const startRequest = (directoryPath: string, refresh: boolean): Promise<void> => {
    loaded.current.add(directoryPath);
    requested.current.add(directoryPath);
    stale.current.delete(directoryPath);
    const request = list(directoryPath)
      .then((answer) => {
        // A request is dropped from `requests` when its folder disappears, so its read is stale.
        if (active.current && requests.current.get(directoryPath) === request) {
          // One fresh read follows, queued now so it shares a refresh already waiting on this one
          if (!refresh && answer.joined) void load(directoryPath, true);
          apply(directoryPath, answer);
        }
      })
      .finally(() => {
        const current = requests.current.get(directoryPath) === request;
        if (current) requests.current.delete(directoryPath);
        if (!active.current) return;
        setPending((count) => count - 1);
        if (!refresh && current)
          setLoadingDirectories((previous) => {
            const next = new Set(previous);
            next.delete(directoryPath);
            return next;
          });
      });
    requests.current.set(directoryPath, request);
    return request;
  };

  const load = function loadDirectory(directoryPath: string, refresh = false): Promise<void> {
    const existing = requests.current.get(directoryPath);
    if (existing) {
      if (!refresh) return existing;
      let followUp = followUpRefreshes.current.get(directoryPath);
      if (!followUp) {
        followUp = existing.then(() => {
          if (followUpRefreshes.current.get(directoryPath) !== followUp) return;
          followUpRefreshes.current.delete(directoryPath);
          if (active.current && requested.current.has(directoryPath))
            return loadDirectory(directoryPath, true);
        });
        followUpRefreshes.current.set(directoryPath, followUp);
      }
      return followUp;
    }
    if (!refresh && loaded.current.has(directoryPath)) return Promise.resolve();
    setPending((count) => count + 1);
    if (!refresh) setLoadingDirectories((previous) => new Set(previous).add(directoryPath));
    return startRequest(directoryPath, refresh);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the root directory read on mount and marks the hook inactive so late reads are ignored
  useEffect(() => {
    active.current = true;
    if (!requests.current.has("") && !loaded.current.has("")) void startRequest("", false);
    return () => {
      active.current = false;
    };
  }, [startRequest]);

  // A folder read fails at once while its environment is unreachable; read it again once a new
  // session is up rather than leaving the error until someone retries by hand.
  const sessionGeneration = environmentCatalog.sessionGenerationAtom(environmentId);
  // A listener alone does not compute the atom, so nothing would follow the connection.
  useAtomMount(sessionGeneration);
  useAtomSubscribe(sessionGeneration, () => {
    for (const path of errors.keys()) void load(path);
  });

  const entries: DirectoryEntry[] = [];
  const visit = (path: string) => {
    for (const entry of directories.get(path) ?? []) {
      entries.push(entry);
      if (entry.kind === "directory") visit(entry.path);
    }
  };
  visit("");

  const reachableDirectories = new Set([
    "",
    ...entries.filter((entry) => entry.kind === "directory").map((entry) => entry.path),
  ]);

  // Reads the root and every failed folder with its ancestors, so Retry reaches collapsed folders.
  // Every other listed folder waits for `revalidate`, so a refresh costs what is on screen.
  const refresh = () => {
    if (!active.current) return;
    for (const path of requested.current) if (path !== "") stale.current.add(path);
    void load("", true);
    for (const path of errors.keys()) revalidate(path);
  };

  /** Reads again the stale listings that put a row on screen: `directoryPath` and its ancestors. */
  const revalidate = (directoryPath: string) => {
    if (!active.current) return;
    for (
      let end = directoryPath.length;
      end > 0 && stale.current.size > 0;
      end = directoryPath.lastIndexOf("/", end - 1)
    ) {
      const path = directoryPath.slice(0, end);
      if (stale.current.delete(path)) void load(path, true);
    }
  };

  /** Lists more of a folder its cap cut short */
  const showMore = (directoryPath: string) => {
    limits.current.set(
      directoryPath,
      Math.min(
        (limits.current.get(directoryPath) ?? FOLDER_ENTRIES_STEP) + FOLDER_ENTRIES_STEP,
        FILES_LIST_MAX_LIMIT,
      ),
    );
    void load(directoryPath, true);
  };

  return {
    entries,
    load,
    refresh,
    revalidate,
    showMore,
    /** Listed folders on the tree that hold more entries than it shows, with how many it shows */
    truncatedDirectories: [...truncated]
      .filter((path) => reachableDirectories.has(path))
      .toSorted()
      .map((path) => ({ path, count: directories.get(path)?.length ?? 0 })),
    isPending: pending > 0,
    loadingDirectories,
    ready: directories.has(""),
    error: [...errors].find(([path]) => reachableDirectories.has(path))?.[1].message ?? null,
    rootMissing: errors.get("")?.reason === "missing",
    hostEnded: [...errors.values()].some((error) => error.reason === "host-ended"),
  };
}
