// @effect-diagnostics nodeBuiltinImport:off - native realpath and access, as the workspace reads use
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  AuthFilesystemWriteScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  type EnvironmentAuthorizationError,
  type FileHostId,
  FilesError,
  type FilesErrorReason,
  type FilesHostsResult,
  type FilesListInput,
  type FilesListResult,
  type FilesReadInput,
  type FilesReadResult,
  type FilesSearchContentsInput,
  type FilesSearchContentsResult,
  type FilesSearchNamesInput,
  type FilesSearchNamesResult,
  type FilesStatInput,
  type FilesStatResult,
  type FilesWriteInput,
  type FilesWriteResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import { isCommandAvailable } from "@t3tools/shared/shell";

import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as WarpSettings from "../warp/WarpSettings.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import type { WorkspacePathOutsideRootError } from "../workspace/WorkspacePaths.ts";
import * as FilesScript from "./FilesScript.ts";

const LIST_CONCURRENCY = 4;
const STAT_CONCURRENCY = 16;
/** fff's caps, asked for in full when the root is below the indexed workspace and gets filtered */
const INDEX_NAMES_MAX = 200;
const INDEX_CONTENTS_MAX = 500;

export class Files extends Context.Service<
  Files,
  {
    /** Live SSH hosts. None until the SSH backend lands */
    readonly hosts: Effect.Effect<FilesHostsResult>;
    readonly list: (
      input: FilesListInput,
      scopes: ReadonlyArray<AuthEnvironmentScope>,
    ) => Effect.Effect<FilesListResult, FilesError>;
    readonly stat: (input: FilesStatInput) => Effect.Effect<FilesStatResult, FilesError>;
    readonly read: (
      input: FilesReadInput,
      scopes: ReadonlyArray<AuthEnvironmentScope>,
    ) => Effect.Effect<FilesReadResult, FilesError>;
    /** Saves an existing file in place only while it still has `expectedVersion` */
    readonly write: (
      input: FilesWriteInput,
      scopes: ReadonlyArray<AuthEnvironmentScope>,
    ) => Effect.Effect<FilesWriteResult, FilesError | EnvironmentAuthorizationError>;
    readonly searchNames: (
      input: FilesSearchNamesInput,
    ) => Effect.Effect<FilesSearchNamesResult, FilesError>;
    readonly searchContents: (
      input: FilesSearchContentsInput,
    ) => Effect.Effect<FilesSearchContentsResult, FilesError>;
  }
>()("t3/files/Files") {}

const errnoReason = (cause: unknown): FilesErrorReason => {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return "missing";
  if (code === "EACCES" || code === "EPERM") return "denied";
  return "failed";
};

/** Maps the workspace reader's failures to the file panel's reasons */
const readFailure =
  (path: string) =>
  (error: WorkspaceFileSystem.WorkspaceFileSystemError | WorkspacePathOutsideRootError) => {
    switch (error._tag) {
      case "WorkspaceFileSystemOperationError":
        return new FilesError({ reason: errnoReason(error.cause), path, cause: error });
      case "WorkspacePathNotFileError":
        return new FilesError({ reason: "not-file", path });
      case "WorkspaceBinaryFileError":
        return new FilesError({ reason: "binary", path });
      // The server's own state, which reads refuse
      case "WorkspacePathOutsideRootError":
      case "WorkspaceFilePathEscapeError":
        return new FilesError({ reason: "denied", path });
    }
  };

const scriptFailure = (path: string) => (error: FilesScript.FilesScriptError) =>
  new FilesError({ reason: error.code, path, cause: error });

const escapeRegExp = (value: string) => value.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
const WORD_CHARACTER = /[\p{L}\p{N}_]/u;

/** Only compiles the pattern, to report one that can't parse */
const regexSyntaxError = (query: string) => {
  try {
    RegExp(query);
    return undefined;
  } catch (cause) {
    return cause instanceof Error ? cause.message : "Invalid regex";
  }
};

/**
 * Ranges for the lines grep found. A user's regex never runs here: one like `(a+)+b` backtracks
 * for hours and blocks the server. rg reports its own ranges; grep's regex hits get none
 */
const makeLineMatcher = (input: FilesSearchContentsInput) => {
  const regexFallbackError = input.useRegex ? regexSyntaxError(input.query) : undefined;
  const isRegex = input.useRegex && regexFallbackError === undefined;
  const literal = new RegExp(escapeRegExp(input.query), input.caseSensitive ? "g" : "gi");
  const isWholeWord = (line: string, start: number, end: number) =>
    !WORD_CHARACTER.test(line.charAt(start - 1)) && !WORD_CHARACTER.test(line.charAt(end));
  const ranges = (line: string) =>
    isRegex
      ? []
      : Array.from(line.matchAll(literal), (match) => ({
          start: match.index,
          end: match.index + match[0].length,
        })).filter(
          (range) =>
            range.end > range.start &&
            (!input.wholeWord || isWholeWord(line, range.start, range.end)),
        );
  return { regexFallbackError, isRegex, ranges };
};

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const warpSettings = yield* WarpSettings.WarpSettings;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const isServerInternalPath = yield* makeIsServerInternalPath;

  const realPathOrNull = (value: string) =>
    Effect.promise(() => NodeFSP.realpath(value).catch(() => null));

  const runScript = (input: Uint8Array) =>
    FilesScript.runLocal(input, FilesScript.SEARCH_TIMEOUT).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  const fileSystem = yield* FileSystem.FileSystem;
  const hasRg = yield* Effect.cached(
    isCommandAvailable("rg").pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.orElseSucceed(() => false),
    ),
  );

  // SSH hosts arrive with the SSH backend
  const sshHostEnded = (_host: FileHostId, filePath?: string) =>
    new FilesError({ reason: "host-ended", ...(filePath ? { path: filePath } : {}) });

  /** Warp's settings file at this real path, if it's one */
  const warpSettingsFileName = Effect.fnUntraced(function* (realPath: string) {
    for (const name of WarpSettings.SETTINGS_FILE_NAMES) {
      const settingsPath = WarpSettings.settingsFilePath(path, config.stateDir, name);
      if ((yield* realPathOrNull(settingsPath)) === realPath) return name;
    }
    return null;
  });

  /**
   * Scopes a save needs past the payload's: terminal access outside the workspace rules. Checks
   * the real path the save writes, and the path as named for Git's folders
   */
  const writeScopes = Effect.fnUntraced(function* (
    namedPath: string,
    realPath: string,
    kind: "file" | "directory",
  ) {
    if (kind === "file" && (yield* warpSettingsFileName(realPath)) !== null) {
      return [AuthFilesystemWriteScope, AuthTerminalOperateScope, AuthSettingsWriteScope];
    }
    return (yield* workspaceFileSystem.isWorkspaceWritable({ namedPath, realPath, kind }))
      ? [AuthFilesystemWriteScope]
      : [AuthFilesystemWriteScope, AuthTerminalOperateScope];
  });

  const isWritable = Effect.fnUntraced(function* (
    absolutePath: string,
    realPath: string,
    kind: "file" | "directory",
    scopes: ReadonlyArray<AuthEnvironmentScope>,
  ) {
    if (!scopes.includes(AuthFilesystemWriteScope)) return false;
    // Terminal access, with the settings scope for Warp's files, saves anywhere
    const isUnrestricted =
      scopes.includes(AuthTerminalOperateScope) &&
      (kind === "directory" || scopes.includes(AuthSettingsWriteScope));
    if (!isUnrestricted) {
      const required = yield* writeScopes(absolutePath, realPath, kind);
      if (!required.every((scope) => scopes.includes(scope))) return false;
    }
    if (kind === "directory") return true;
    return yield* Effect.promise(() =>
      NodeFSP.access(realPath, NodeFS.constants.W_OK).then(
        () => true,
        () => false,
      ),
    );
  });

  const hosts: Files["Service"]["hosts"] = Effect.succeed({ hosts: [] }).pipe(
    Effect.withSpan("Files.hosts"),
  );

  const listFolder = Effect.fnUntraced(function* (
    folderPath: string,
    scopes: ReadonlyArray<AuthEnvironmentScope>,
  ) {
    const failed = (reason: FilesErrorReason) => ({
      _tag: "failed" as const,
      path: folderPath,
      reason,
    });
    if (yield* isServerInternalPath(folderPath)) return failed("denied");
    const listed = yield* workspaceEntries.listFolder(folderPath).pipe(Effect.result);
    if (listed._tag === "Failure") return failed(errnoReason(listed.failure.cause));
    const { realPath, truncated } = listed.success;
    // Only the server's state folders hold its databases and secrets
    const stateFolders = yield* Effect.forEach(
      [config.stateDir, path.dirname(config.secretsDir)],
      realPathOrNull,
    );
    const entries = stateFolders.includes(realPath)
      ? yield* Effect.filter(listed.success.entries, (entry) =>
          Effect.map(isServerInternalPath(path.join(realPath, entry.name)), (is) => !is),
        )
      : listed.success.entries;
    return {
      _tag: "listed" as const,
      path: folderPath,
      entries,
      truncated,
      writable: yield* isWritable(folderPath, realPath, "directory", scopes),
    };
  });

  const list: Files["Service"]["list"] = Effect.fn("Files.list")(function* (input, scopes) {
    if (input.host !== "local") return yield* sshHostEnded(input.host);
    const folders = yield* Effect.forEach(
      input.paths,
      (folderPath) => listFolder(folderPath, scopes),
      {
        concurrency: LIST_CONCURRENCY,
      },
    );
    return { folders };
  });

  const stat: Files["Service"]["stat"] = Effect.fn("Files.stat")(function* (input) {
    if (input.host !== "local") return yield* sshHostEnded(input.host);
    const kinds = yield* Effect.forEach(
      input.paths,
      (filePath) =>
        Effect.gen(function* () {
          const info = yield* Effect.promise(() => NodeFSP.stat(filePath).catch(() => null));
          // Server state files answer like missing paths, as reads refuse them.
          if (info === null || (yield* isServerInternalPath(filePath))) return "missing" as const;
          return info.isDirectory() ? ("directory" as const) : ("file" as const);
        }),
      { concurrency: STAT_CONCURRENCY },
    );
    return { kinds };
  });

  const read: Files["Service"]["read"] = Effect.fn("Files.read")(function* (input, scopes) {
    const { host, path: filePath } = input.ref;
    if (host !== "local") return yield* sshHostEnded(host, filePath);
    const file = yield* workspaceFileSystem
      .readHostFile(filePath)
      .pipe(Effect.mapError(readFailure(filePath)));
    return {
      contents: file.contents,
      version: file.version,
      byteLength: file.byteLength,
      truncated: file.truncated,
      // Saving a partial read always fails as too large
      writable: !file.truncated && (yield* isWritable(filePath, file.realPath, "file", scopes)),
    };
  });

  const write: Files["Service"]["write"] = Effect.fn("Files.write")(function* (input, scopes) {
    const { host, path: filePath } = input.ref;
    if (host !== "local") return yield* sshHostEnded(host, filePath);
    const readCurrent = workspaceFileSystem
      .readHostFile(filePath)
      .pipe(Effect.mapError(readFailure(filePath)));
    const current = yield* readCurrent;
    const missingScope = (yield* writeScopes(filePath, current.realPath, "file")).find(
      (scope) => !scopes.includes(scope),
    );
    if (missingScope !== undefined) return yield* rpcAuthorizationError(missingScope);
    const conflict = (file: WorkspaceFileSystem.HostFileRead) =>
      new FilesError({
        reason: "conflict",
        path: filePath,
        current: file.truncated ? null : file.contents,
        version: file.version,
      });
    if (current.version !== input.expectedVersion) return yield* conflict(current);
    // A truncated read can't stand in for the whole file
    if (current.truncated) return yield* new FilesError({ reason: "too-large", path: filePath });

    const settingsName = yield* warpSettingsFileName(current.realPath);
    if (settingsName === null) {
      const version = yield* workspaceFileSystem
        .replaceHostFile(current.realPath, input.contents)
        .pipe(Effect.mapError(readFailure(filePath)));
      return { version };
    }
    // Warp checks the TOML and updates running Warps; it writes only over the text checked above
    const written = yield* warpSettings
      .writeFile({
        name: settingsName,
        path: WarpSettings.settingsFilePath(path, config.stateDir, settingsName),
        expected: current.contents,
        contents: input.contents,
      })
      .pipe(
        Effect.mapError((cause) => new FilesError({ reason: "failed", path: filePath, cause })),
      );
    switch (written.status) {
      case "saved":
        return { version: (yield* readCurrent).version };
      case "conflict":
        return yield* conflict(yield* readCurrent);
      case "invalid":
        return yield* new FilesError({
          reason: "invalid",
          path: filePath,
          detail: written.message,
        });
    }
  });

  /** Search hits in T3's secrets and databases are dropped, wherever the root was */
  const dropInternal = <A extends { readonly path: string }>(hits: ReadonlyArray<A>) =>
    Effect.filter(hits, (hit) => Effect.map(isServerInternalPath(hit.path), (is) => !is), {
      concurrency: STAT_CONCURRENCY,
    });

  const checkSearchRoot = Effect.fnUntraced(function* (host: FileHostId, root: string) {
    if (host !== "local") return yield* sshHostEnded(host, root);
    if (yield* isServerInternalPath(root)) {
      return yield* new FilesError({ reason: "denied", path: root });
    }
    // The script takes one value per line
    if (root.includes("\n")) return yield* new FilesError({ reason: "failed", path: root });
  });

  const underRoot = (root: string, indexedRoot: string, relativePath: string) => {
    const prefix = path.relative(indexedRoot, root);
    return prefix === "" || relativePath.startsWith(`${prefix}/`);
  };

  /**
   * fff caps hits across the whole workspace before they're narrowed to a subfolder, so a capped
   * answer short of the limit may have missed some there; the script searches it instead
   */
  const isIndexAnswer = (
    input: { readonly root: string; readonly limit: number },
    indexedRoot: string,
    found: number,
    truncated: boolean,
  ) => indexedRoot === input.root || found >= input.limit || !truncated;

  const searchNames: Files["Service"]["searchNames"] = Effect.fn("Files.searchNames")(
    function* (input) {
      yield* checkSearchRoot(input.host, input.root);
      const indexedRoot = yield* workspaceEntries.indexedRootFor(input.root, "paths");
      if (indexedRoot !== null) {
        const result = yield* workspaceEntries
          .search({
            cwd: indexedRoot,
            query: input.query,
            limit: indexedRoot === input.root ? input.limit : INDEX_NAMES_MAX,
          })
          .pipe(
            Effect.mapError(
              (cause) => new FilesError({ reason: "failed", path: input.root, cause }),
            ),
          );
        const matches = result.entries
          .filter((entry) => underRoot(input.root, indexedRoot, entry.path))
          .map((entry) => ({ path: path.join(indexedRoot, entry.path), kind: entry.kind }));
        if (isIndexAnswer(input, indexedRoot, matches.length, result.truncated)) {
          return {
            matches: yield* dropInternal(matches.slice(0, input.limit)),
            truncated: result.truncated || matches.length > input.limit,
          };
        }
      }
      // The script reads one value per line, and no name holds a newline it lists
      if (input.query.includes("\n")) return { matches: [], truncated: false };
      const output = yield* runScript(
        FilesScript.findRequest({ root: input.root, query: input.query, max: input.limit }),
      ).pipe(Effect.flatMap(FilesScript.parseFind), Effect.mapError(scriptFailure(input.root)));
      const query = input.query.toLowerCase();
      // The walk finds them in folder order; a name that starts with the query comes first
      const rank = (found: FilesScript.FoundPath) =>
        path.basename(found.path).toLowerCase().startsWith(query) ? 0 : 1;
      const matches = output.found
        .toSorted((left, right) => rank(left) - rank(right) || left.path.length - right.path.length)
        .map((found) => ({
          path: path.join(input.root, found.path),
          kind: found.isDir ? ("directory" as const) : ("file" as const),
        }));
      return { matches: yield* dropInternal(matches), truncated: output.truncated };
    },
  );

  const searchContents: Files["Service"]["searchContents"] = Effect.fn("Files.searchContents")(
    function* (input) {
      yield* checkSearchRoot(input.host, input.root);
      const indexedRoot = yield* workspaceEntries.indexedRootFor(input.root, "content");
      if (indexedRoot !== null) {
        const result = yield* workspaceEntries
          .searchContents({
            cwd: indexedRoot,
            query: input.query,
            limit: indexedRoot === input.root ? input.limit : INDEX_CONTENTS_MAX,
            caseSensitive: input.caseSensitive,
            wholeWord: input.wholeWord,
            useRegex: input.useRegex,
          })
          .pipe(
            Effect.mapError(
              (cause) => new FilesError({ reason: "failed", path: input.root, cause }),
            ),
          );
        const matches = result.matches
          .filter((match) => underRoot(input.root, indexedRoot, match.path))
          .map((match) => ({ ...match, path: path.join(indexedRoot, match.path) }));
        if (isIndexAnswer(input, indexedRoot, matches.length, result.truncated)) {
          return {
            matches: yield* dropInternal(matches.slice(0, input.limit)),
            truncated: result.truncated || matches.length > input.limit,
            ...(result.regexFallbackError === undefined
              ? {}
              : { regexFallbackError: result.regexFallbackError }),
          };
        }
      }
      // grep reads one line per value, and matches never span lines
      if (input.query.includes("\n")) return { matches: [], truncated: false };
      const matcher = makeLineMatcher(input);
      const output = yield* runScript(
        FilesScript.grepRequest({
          root: input.root,
          query: input.query,
          caseSensitive: input.caseSensitive,
          wholeWord: input.wholeWord,
          useRegex: matcher.isRegex,
          useRg: yield* hasRg,
          max: input.limit,
        }),
      ).pipe(
        Effect.flatMap((bytes) => FilesScript.parseGrep(bytes, input.limit)),
        Effect.mapError(scriptFailure(input.root)),
      );
      // A match past a line's cut keeps no range
      const matches = output.matches.map((line) => ({
        path: path.join(input.root, line.path),
        lineNumber: line.lineNumber,
        lineContent: line.text,
        matchRanges: line.ranges ?? matcher.ranges(line.text),
      }));
      return {
        matches: yield* dropInternal(matches),
        truncated: output.truncated,
        ...(matcher.regexFallbackError === undefined
          ? {}
          : { regexFallbackError: matcher.regexFallbackError }),
      };
    },
  );

  return Files.of({ hosts, list, stat, read, write, searchNames, searchContents });
});

export const layer = Layer.effect(Files, make);
