// oxlint-disable effecttsgo/node-builtin-import -- remote paths follow POSIX rules whatever this server runs on
import * as NodePath from "node:path";

import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthTerminalOperateScope,
  type EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { type FileHost, FileHostId, FilePath, FilesError } from "@t3tools/contracts/files";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { formatSshFileLink, isSshFileLink, readSshFileLink } from "@t3tools/shared/sshFileLink";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Files from "../../../files/Files.ts";
import * as SshHosts from "../../../files/SshHosts.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import type { Caller } from "../../threadAccess.ts";
import { FilesToolError, FilesToolkit } from "./tools.ts";

const DEFAULT_LIMIT = 100;
const LINKED_REFUSAL = "reach the user's SSH sessions";

type Target = {
  readonly host: SshHosts.SshHostId;
  readonly path: FilePath;
  /** `host`'s `user@hostname`, from a link or the live session, which stays known after it ends */
  readonly label: string | undefined;
};

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const isFilePath = Schema.is(FilePath);
const isFileHostId = Schema.is(FileHostId);

const normalize = (path: string) => {
  if (!path.startsWith("/")) return path;
  const normalized = NodePath.posix.normalize(path);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
};

const resolveTarget = Effect.fnUntraced(function* (params: {
  readonly path: string;
  readonly host?: string;
}) {
  const link = isSshFileLink(params.path) ? readSshFileLink(params.path) : undefined;
  if (link === null) return yield* invalid(`${params.path} isn't a valid t3-ssh:// link.`);
  const host = params.host ?? link?.host ?? undefined;
  if (host === undefined || !isFileHostId(host)) {
    return yield* invalid("Pass `host` from `t3_files_hosts`, or a `t3-ssh://` link as `path`.");
  }
  if (host === "local") {
    return yield* invalid(
      "The t3_files_* tools reach files on SSH hosts only. Use your own tools for files on this machine.",
    );
  }
  const path = normalize(link?.path ?? params.path);
  if (!isFilePath(path)) {
    return yield* invalid(
      `${path} isn't an absolute path. \`t3_files_hosts\` gives each host's home.`,
    );
  }
  if (link?.label === undefined) return { host, path, label: undefined } satisfies Target;
  // The host must be the machine the link names, whether it came from the link or overrode it
  const sshHosts = yield* SshHosts.SshHosts;
  const live = yield* sshHosts.host(host).pipe(Effect.option);
  if (live._tag === "Some" && live.value.label !== link.label) {
    return yield* invalid(
      `The link names ${link.label}, but \`host\` ${host} is ${live.value.label}. Pass a \`host\` from \`t3_files_hosts\` with the link's label, or ask the user which machine they mean.`,
    );
  }
  return {
    host,
    path,
    // An ended host keeps the link's label only when it's the link's own host
    label: live._tag === "Some" ? live.value.label : host === link.host ? link.label : undefined,
  } satisfies Target;
});

const toolHost = ({ id, label, home }: FileHost) => ({ host: id, label, home });

/** A session that ended never resolves to another on its own: the agent picks from `hosts` */
const toFailure = (target: Target) =>
  Effect.fnUntraced(function* (error: FilesError | EnvironmentAuthorizationError) {
    if (error._tag === "EnvironmentAuthorizationError") {
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    }
    if (error.reason === "host-ended") {
      const files = yield* Files.Files;
      const { hosts } = yield* files.hosts;
      const session = target.label ?? target.host;
      return new FilesToolError({
        reason: "host-ended",
        message: `The SSH session to ${session} ended. ${target.label === undefined ? "Live sessions" : "Live sessions with that label"} are in \`hosts\`. Retry with one's \`host\` only if it's the same machine; otherwise ask the user to reconnect in Warp.`,
        hosts: hosts
          .filter((host) => target.label === undefined || host.label === target.label)
          .map(toolHost),
      });
    }
    if (error.reason === "conflict") {
      return new FilesToolError({
        reason: "conflict",
        message: `${target.path} changed since it was read, and nothing was written. \`current\` is its text now: apply your change to it and write again with \`version\`.`,
        current: error.current ?? null,
        ...(error.version === undefined ? {} : { version: error.version }),
      });
    }
    return new FilesToolError({ reason: error.reason, message: error.message });
  });

const fail = (target: Target, error: FilesError | EnvironmentAuthorizationError) =>
  Effect.flatMap(toFailure(target)(error), Effect.fail);

const mapFailures =
  (target: Target) =>
  <A, R>(effect: Effect.Effect<A, FilesError | EnvironmentAuthorizationError, R>) =>
    effect.pipe(Effect.catch((error) => fail(target, error)));

const linkFor = Effect.fnUntraced(function* (target: Target) {
  const sshHosts = yield* SshHosts.SshHosts;
  const { label } = yield* sshHosts.host(target.host).pipe(mapFailures(target));
  return formatSshFileLink(target, label);
});

/** What t3_files_write's rule grants, so `writable` answers whether that call would pass */
const readScopes = ({ limits }: Caller) =>
  limits.runtimeMode === "full-access" && limits.interactionMode === "default"
    ? [AuthFilesystemReadScope, AuthFilesystemWriteScope, AuthTerminalOperateScope]
    : [AuthFilesystemReadScope, AuthTerminalOperateScope];

const writeScopes = [AuthFilesystemReadScope, AuthFilesystemWriteScope, AuthTerminalOperateScope];

export const layer = McpToolAccess.toLayer(FilesToolkit, {
  t3_files_hosts: McpToolAccess.readsAsLocalCaller(LINKED_REFUSAL, () =>
    Effect.gen(function* () {
      const files = yield* Files.Files;
      const { hosts } = yield* files.hosts;
      return { hosts: hosts.map(toolHost) };
    }),
  ),
  t3_files_list: McpToolAccess.readsAsLocalCaller(LINKED_REFUSAL, (params, caller) =>
    Effect.gen(function* () {
      const target = yield* resolveTarget(params);
      const files = yield* Files.Files;
      const { folders } = yield* files
        .list({ host: target.host, paths: [target.path] }, readScopes(caller))
        .pipe(mapFailures(target));
      const folder = folders[0]!;
      if (folder._tag === "failed") {
        return yield* fail(target, new FilesError({ reason: folder.reason, path: folder.path }));
      }
      return {
        entries: folder.entries.map((entry) =>
          entry.kind === "directory" ? `${entry.name}/` : entry.name,
        ),
        truncated: folder.truncated,
      };
    }),
  ),
  t3_files_read: McpToolAccess.readsAsLocalCaller(LINKED_REFUSAL, (params, caller) =>
    Effect.gen(function* () {
      const target = yield* resolveTarget(params);
      const files = yield* Files.Files;
      const file = yield* files
        .read({ ref: { host: target.host, path: target.path } }, readScopes(caller))
        .pipe(mapFailures(target));
      return {
        url: yield* linkFor(target),
        contents: file.contents,
        version: file.version,
        truncated: file.truncated,
        writable: file.writable,
      };
    }),
  ),
  t3_files_search: McpToolAccess.readsAsLocalCaller(LINKED_REFUSAL, (params) =>
    Effect.gen(function* () {
      const target = yield* resolveTarget(params);
      const files = yield* Files.Files;
      const limit = params.limit ?? DEFAULT_LIMIT;
      if (params.names) {
        const found = yield* files
          .searchNames({ host: target.host, root: target.path, query: params.query.trim(), limit })
          .pipe(mapFailures(target));
        return {
          matches: found.matches.map((match) => ({
            path: match.kind === "directory" ? `${match.path}/` : match.path,
          })),
          truncated: found.truncated,
        };
      }
      const found = yield* files
        .searchContents({
          host: target.host,
          root: target.path,
          query: params.query,
          limit,
          caseSensitive: params.caseSensitive ?? false,
          wholeWord: false,
          useRegex: params.regex ?? false,
        })
        .pipe(mapFailures(target));
      return {
        matches: found.matches.map((match) => ({
          path: match.path,
          line: match.lineNumber,
          text: match.lineContent,
        })),
        truncated: found.truncated,
      };
    }),
  ),
  t3_files_write: McpToolAccess.writesEnvironment(
    (params) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        yield* McpInvocationContext.requireThreadScope(scope, "t3_files_write");
        const target = yield* resolveTarget(params);
        const files = yield* Files.Files;
        const { version } = yield* files
          .write(
            {
              ref: { host: target.host, path: target.path },
              contents: params.contents,
              expectedVersion: params.version,
            },
            writeScopes,
          )
          .pipe(mapFailures(target));
        return { url: yield* linkFor(target), version };
      }),
    {
      refusal: {
        linked: "save files on the user's SSH hosts",
        fullAccess:
          "Saving files on SSH hosts needs a live full-access/default calling thread or a full-access client.",
      },
    },
  ),
});
