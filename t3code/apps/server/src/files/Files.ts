// oxlint-disable effecttsgo/node-builtin-import -- native realpath and access, as the workspace reads use, and POSIX paths for SSH hosts
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  type EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import {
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
} from "@t3tools/contracts/files";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { isCommandAvailable } from "@t3tools/shared/shell";

import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as WarpSettings from "../warp/WarpSettings.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import type { WorkspacePathOutsideRootError } from "../workspace/WorkspacePaths.ts";
import * as FilesScript from "./FilesScript.ts";
import * as SshHosts from "./SshHosts.ts";

const posix = NodePath.posix;

const LIST_CONCURRENCY = 4;
const STAT_CONCURRENCY = 16;
/** fff's caps, asked for in full when the root is below the indexed workspace and gets filtered */
const INDEX_NAMES_MAX = 200;
const INDEX_CONTENTS_MAX = 500;
// The same cap as this machine's reads
const TEXT_MAX_BYTES = 1024 * 1024;
const FOLDER_ENTRIES_MAX = 5000;
const SSH_LIST_TIMEOUT = Duration.seconds(10);
const SSH_TRANSFER_TIMEOUT = Duration.seconds(30);
// The remote `timeout` ends a search before the server stops waiting, so the answer arrives
const REMOTE_SEARCH_SECONDS = 12;

/** A byte range of a file on an SSH host, for the asset route */
export type FileBytes =
  | {
      readonly _tag: "bytes";
      readonly size: number;
      readonly start: number;
      readonly count: number;
      /** Size and mtime, for ETags. Null when the host has no way to read an mtime */
      readonly version: string | null;
      /** Exactly `count` bytes, or a failure if the file shrank */
      readonly body: Stream.Stream<Uint8Array, FilesError>;
    }
  | { readonly _tag: "unsatisfiable"; readonly size: number };

/** Paths in a Warp SSH session's output that exist on its host */
export type SshResolvedPaths = {
  readonly host: SshHosts.SshHostId;
  readonly label: string;
  readonly paths: ReadonlyArray<{ readonly absolutePath: string; readonly isDir: boolean } | null>;
};

export class Files extends Context.Service<
  Files,
  {
    /** Live Warp SSH sessions */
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
    /**
     * Streams a byte range of a file on an SSH host: `first` to `last`, or the last `last` bytes.
     * The ssh child lives in the caller's scope. `headOnly` answers with an empty body, and
     * `within` refuses a file whose real folder isn't under that one
     */
    readonly readBytes: (
      ref: { readonly host: SshHosts.SshHostId; readonly path: string },
      range: { readonly first?: number; readonly last?: number },
      options?: { readonly headOnly?: boolean; readonly within?: string },
    ) => Effect.Effect<FileBytes, FilesError, Scope.Scope>;
    /**
     * Resolves paths under the mouse in a Warp SSH session's output: `~` against the remote home
     * Warp reported, relative paths against the block's remote folder
     */
    readonly resolveSshPaths: (input: {
      readonly socketPath: string;
      /** The host Warp says the output came from, which must still be the socket's */
      readonly hostname: string | null;
      readonly cwd: string;
      readonly home: string | null;
      readonly candidates: ReadonlyArray<string>;
    }) => Effect.Effect<SshResolvedPaths, FilesError>;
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

/** An SSH operation's failure: the session's own, or its answer's */
const sshFailure = (path: string) => (error: FilesError | FilesScript.FilesScriptError) =>
  error._tag === "FilesError"
    ? new FilesError({ reason: error.reason, path, ...(error.cause ? { cause: error.cause } : {}) })
    : scriptFailure(path)(error);

// The script reads one value per line
const isSendable = (value: string) => !value.includes("\n");

/** Text the way this machine's reads decode it, or null for binary */
const decodeText = (bytes: Uint8Array, truncated: boolean) => {
  if (bytes.includes(0)) return null;
  try {
    // A fresh decoder, since a streaming one keeps the split character for its next call
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated });
  } catch {
    return null;
  }
};

/** Warp and `uname -n` can disagree on case and on a short name against the full one */
const isSameHostname = (reported: string, actual: string) => {
  const [left, right] = [reported.toLowerCase(), actual.toLowerCase()];
  return left === right || left.startsWith(`${right}.`) || right.startsWith(`${left}.`);
};

/** Where a path in remote output points. Null when it can't be sent to the remote script */
const remoteAbsolutePath = (cwd: string, home: string | null, candidate: string) => {
  if (candidate === "") return null;
  const isHome = candidate === "~" || candidate.startsWith("~/");
  if (isHome && home === null) return null;
  const absolutePath = isHome
    ? posix.resolve(home!, candidate.slice(2))
    : posix.resolve(cwd, candidate);
  return isSendable(absolutePath) && !absolutePath.includes("\0") ? absolutePath : null;
};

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
  const sshHosts = yield* SshHosts.SshHosts;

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

  /** Searches the same way on any host: under local `sh`, or through the host's session */
  const runSearchScript = <A>(
    host: FileHostId,
    root: string,
    request: (tools: { readonly rg: boolean; readonly timeoutSeconds?: number }) => Uint8Array,
    parse: (output: Uint8Array) => Effect.Effect<A, FilesScript.FilesScriptError>,
  ) =>
    host === "local"
      ? Effect.flatMap(hasRg, (rg) => runScript(request({ rg }))).pipe(
          Effect.flatMap(parse),
          Effect.mapError(scriptFailure(root)),
        )
      : sshHosts
          .run(
            host,
            ({ tools }) =>
              request({
                rg: tools.rg,
                ...(tools.timeout ? { timeoutSeconds: REMOTE_SEARCH_SECONDS } : {}),
              }),
            FilesScript.SEARCH_TIMEOUT,
            parse,
          )
          .pipe(Effect.mapError(sshFailure(root)));

  // Payload rules already ask terminal access for SSH hosts; a save also needs the write scope
  const sshWriteScopes = [AuthFilesystemWriteScope, AuthTerminalOperateScope];
  const canWriteSsh = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
    sshWriteScopes.every((scope) => scopes.includes(scope));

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

  const hosts: Files["Service"]["hosts"] = sshHosts.list.pipe(
    Effect.map((live) => ({
      hosts: live.map(({ id, label, home, machineId }) => ({
        id,
        label,
        home,
        ...(machineId === undefined ? {} : { machineId }),
      })),
    })),
    Effect.withSpan("Files.hosts"),
  );

  const listFolder = Effect.fnUntraced(function* (
    folderPath: string,
    limit: number,
    scopes: ReadonlyArray<AuthEnvironmentScope>,
  ) {
    const failed = (reason: FilesErrorReason) => ({
      _tag: "failed" as const,
      path: folderPath,
      reason,
    });
    if (yield* isServerInternalPath(folderPath)) return failed("denied");
    const listed = yield* workspaceEntries.listFolder(folderPath, limit).pipe(Effect.result);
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
    const limit = input.limit ?? FOLDER_ENTRIES_MAX;
    if (input.host !== "local") {
      const sendable = input.paths.filter(isSendable);
      const listed =
        sendable.length === 0
          ? []
          : yield* sshHosts
              .run(
                input.host,
                () => FilesScript.listRequest(sendable, limit),
                SSH_LIST_TIMEOUT,
                (output) => FilesScript.parseList(output, sendable.length),
              )
              .pipe(Effect.mapError(sshFailure(input.paths[0]!)));
      let next = 0;
      const folders = input.paths.map((folderPath) => {
        const folder = isSendable(folderPath) ? listed[next++] : undefined;
        return folder?._tag === "listed"
          ? {
              _tag: "listed" as const,
              path: folderPath,
              entries: folder.entries.map((entry) => ({
                name: entry.name,
                kind: entry.isDir ? ("directory" as const) : ("file" as const),
                ...(entry.isLink ? { symlink: true } : {}),
              })),
              truncated: folder.truncated,
              writable: canWriteSsh(scopes),
            }
          : { _tag: "failed" as const, path: folderPath, reason: folder?.code ?? "missing" };
      });
      return { folders };
    }
    const folders = yield* Effect.forEach(
      input.paths,
      (folderPath) => listFolder(folderPath, limit, scopes),
      {
        concurrency: LIST_CONCURRENCY,
      },
    );
    return { folders };
  });

  const stat: Files["Service"]["stat"] = Effect.fn("Files.stat")(function* (input) {
    if (input.host !== "local") {
      const sendable = input.paths.filter(isSendable);
      const found =
        sendable.length === 0
          ? []
          : yield* sshHosts
              .run(
                input.host,
                () => FilesScript.statRequest(sendable),
                SSH_LIST_TIMEOUT,
                (output) => FilesScript.parseStat(output, sendable.length),
              )
              .pipe(Effect.mapError(sshFailure(input.paths[0]!)));
      let next = 0;
      return {
        kinds: input.paths.map((filePath) =>
          isSendable(filePath) ? (found[next++] ?? "missing") : ("missing" as const),
        ),
      };
    }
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
    if (host !== "local") {
      if (!isSendable(filePath))
        return yield* new FilesError({ reason: "missing", path: filePath });
      const file = yield* sshHosts
        .run(
          host,
          ({ tools }) => FilesScript.readRequest(filePath, TEXT_MAX_BYTES, tools.mtime),
          SSH_TRANSFER_TIMEOUT,
          FilesScript.parseRead,
        )
        .pipe(Effect.mapError(sshFailure(filePath)));
      const contents = decodeText(file.bytes, file.truncated);
      if (contents === null) return yield* new FilesError({ reason: "binary", path: filePath });
      return {
        contents,
        version: file.version,
        byteLength: file.size,
        truncated: file.truncated,
        writable: !file.truncated && file.writable && canWriteSsh(scopes),
      };
    }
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
    // A conflict shows the current text only to a caller that could read it
    const canRead = scopes.includes(AuthFilesystemReadScope);
    if (host !== "local") {
      const missing = sshWriteScopes.find((scope) => !scopes.includes(scope));
      if (missing !== undefined) return yield* rpcAuthorizationError(missing);
      if (!isSendable(filePath))
        return yield* new FilesError({ reason: "missing", path: filePath });
      // No version holds a newline, and one would shift the script's values
      if (!isSendable(input.expectedVersion)) {
        return yield* new FilesError({ reason: "failed", path: filePath });
      }
      const answer = yield* sshHosts
        .run(
          host,
          ({ tools }) =>
            FilesScript.writeRequest({
              path: filePath,
              expectedVersion: input.expectedVersion,
              max: TEXT_MAX_BYTES,
              contents: input.contents,
              mtime: tools.mtime,
            }),
          SSH_TRANSFER_TIMEOUT,
          FilesScript.parseWrite,
        )
        .pipe(Effect.mapError(sshFailure(filePath)));
      if (answer.status === "saved") return { version: answer.version };
      return yield* new FilesError({
        reason: "conflict",
        path: filePath,
        current: answer.bytes === null || !canRead ? null : decodeText(answer.bytes, false),
        version: answer.version,
      });
    }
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
        current: file.truncated || !canRead ? null : file.contents,
        version: file.version,
      });
    if (current.version !== input.expectedVersion) return yield* conflict(current);
    // A truncated read can't stand in for the whole file
    if (current.truncated) return yield* new FilesError({ reason: "too-large", path: filePath });

    const settingsName = yield* warpSettingsFileName(current.realPath);
    if (settingsName === null) {
      const version = yield* workspaceFileSystem
        .replaceHostFile(current.realPath, input.contents, input.expectedVersion)
        .pipe(
          Effect.catchTags({ WorkspaceFileChangedError: () => Effect.succeed(null) }),
          Effect.mapError(readFailure(filePath)),
        );
      if (version === null) return yield* conflict(yield* readCurrent);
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
    if (host === "local" && (yield* isServerInternalPath(root))) {
      return yield* new FilesError({ reason: "denied", path: root });
    }
    if (!isSendable(root)) return yield* new FilesError({ reason: "failed", path: root });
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
      const indexedRoot =
        input.host === "local"
          ? yield* workspaceEntries.indexedRootFor(input.root, "paths", input.workspaceRoot)
          : null;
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
      const output = yield* runSearchScript(
        input.host,
        input.root,
        ({ timeoutSeconds }) =>
          FilesScript.findRequest({
            root: input.root,
            query: input.query,
            max: input.limit,
            ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
          }),
        FilesScript.parseFind,
      );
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
      return {
        matches: input.host === "local" ? yield* dropInternal(matches) : matches,
        truncated: output.truncated,
      };
    },
  );

  const searchContents: Files["Service"]["searchContents"] = Effect.fn("Files.searchContents")(
    function* (input) {
      yield* checkSearchRoot(input.host, input.root);
      const indexedRoot =
        input.host === "local"
          ? yield* workspaceEntries.indexedRootFor(input.root, "content", input.workspaceRoot)
          : null;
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
      const output = yield* runSearchScript(
        input.host,
        input.root,
        ({ rg, timeoutSeconds }) =>
          FilesScript.grepRequest({
            root: input.root,
            query: input.query,
            caseSensitive: input.caseSensitive,
            wholeWord: input.wholeWord,
            useRegex: matcher.isRegex,
            useRg: rg,
            max: input.limit,
            ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
          }),
        (bytes) => FilesScript.parseGrep(bytes, input.limit),
      );
      // A match past a line's cut keeps no range
      const matches = output.matches.map((line) => ({
        path: path.join(input.root, line.path),
        lineNumber: line.lineNumber,
        lineContent: line.text,
        matchRanges: line.ranges ?? matcher.ranges(line.text),
      }));
      return {
        matches: input.host === "local" ? yield* dropInternal(matches) : matches,
        truncated: output.truncated,
        ...(matcher.regexFallbackError === undefined
          ? {}
          : { regexFallbackError: matcher.regexFallbackError }),
      };
    },
  );

  const readBytes: Files["Service"]["readBytes"] = Effect.fn("Files.readBytes")(
    function* (ref, range, options) {
      if (!isSendable(ref.path) || !isSendable(options?.within ?? "")) {
        return yield* new FilesError({ reason: "missing", path: ref.path });
      }
      const request = ({ tools }: SshHosts.SshHost) =>
        FilesScript.bytesRequest(ref.path, range, tools.mtime, options);
      const { head, body } = options?.headOnly
        ? {
            head: yield* sshHosts
              .run(ref.host, request, SSH_LIST_TIMEOUT, FilesScript.parseAnswerHead)
              .pipe(Effect.mapError(sshFailure(ref.path))),
            body: Stream.empty,
          }
        : yield* sshHosts.stream(ref.host, request).pipe(Effect.mapError(sshFailure(ref.path)));
      const parsed = yield* FilesScript.parseBytesHead(head).pipe(
        Effect.mapError(scriptFailure(ref.path)),
      );
      if (parsed._tag === "unsatisfiable") return parsed;
      let remaining = parsed.count;
      // Ends after exactly `count` bytes, and fails if the file shrank first
      const counted = body.pipe(
        Stream.map((chunk) => {
          const part = chunk.subarray(0, remaining);
          remaining -= part.byteLength;
          return part;
        }),
        Stream.takeUntil(() => remaining === 0),
        Stream.concat(
          Stream.suspend(() =>
            remaining > 0
              ? Stream.fail(new FilesError({ reason: "failed", path: ref.path }))
              : Stream.empty,
          ),
        ),
      );
      return {
        _tag: "bytes" as const,
        size: parsed.size,
        start: parsed.start,
        count: parsed.count,
        // With no mtime, a same-size edit would look unchanged
        version: parsed.mtime === 0 ? null : `m ${parsed.size} ${parsed.mtime}`,
        body: parsed.count === 0 || options?.headOnly ? Stream.empty : counted,
      };
    },
  );

  const resolveSshPaths: Files["Service"]["resolveSshPaths"] = Effect.fn("Files.resolveSshPaths")(
    function* ({ socketPath, hostname, cwd, home, candidates }) {
      const host = yield* sshHosts.fromSocket(socketPath);
      // Output from an earlier `ssh a` in the pane names the socket `ssh b` now holds
      if (hostname !== null && !isSameHostname(hostname, host.tools.hostname)) {
        return yield* new FilesError({ reason: "host-ended" });
      }
      const absolutePaths = candidates.map((candidate) => remoteAbsolutePath(cwd, home, candidate));
      const unique = [...new Set(absolutePaths.filter((value) => value !== null))];
      const { kinds } =
        unique.length === 0 ? { kinds: [] } : yield* stat({ host: host.id, paths: unique });
      const byPath = new Map(unique.map((value, index) => [value, kinds[index]]));
      return {
        host: host.id,
        label: host.label,
        paths: absolutePaths.map((absolutePath) => {
          const kind = absolutePath === null ? undefined : byPath.get(absolutePath);
          return absolutePath !== null && (kind === "file" || kind === "directory")
            ? { absolutePath, isDir: kind === "directory" }
            : null;
        }),
      };
    },
  );

  return Files.of({
    hosts,
    list,
    stat,
    read,
    write,
    searchNames,
    searchContents,
    readBytes,
    resolveSshPaths,
  });
});

export const layer = Layer.effect(Files, make);
