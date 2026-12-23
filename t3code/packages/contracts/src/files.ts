import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProjectContentMatchRange, ProjectEntryKind } from "./project.ts";

const FILES_PATH_MAX_LENGTH = 4096;
const FILES_BATCH_LIMIT = 64;
const FILES_SEARCH_NAMES_MAX_LIMIT = 200;
const FILES_SEARCH_CONTENTS_MAX_LIMIT = 500;
const FILES_SEARCH_QUERY_MAX_LENGTH = 256;
/** The most entries files.list returns from one folder */
export const FILES_LIST_MAX_LIMIT = 50_000;

/** This machine, or a live Warp SSH session by its `ssh-` id */
export const FileHostId = Schema.Union([
  Schema.Literal("local"),
  Schema.TemplateLiteral(["ssh-", Schema.String]),
]).check(Schema.isPattern(/^(?:local|ssh-[0-9a-f]{16})$/));
export type FileHostId = typeof FileHostId.Type;

export const isSshFileHost = (host: FileHostId) => host !== "local";

/** Absolute and normalized: no `.`, `..` or empty segments, and no trailing slash except on `/` */
export const FilePath = Schema.String.check(
  Schema.isMaxLength(FILES_PATH_MAX_LENGTH),
  Schema.isPattern(/^\/(?:(?!\.\.?(?:\/|$))[^/\0]+(?:\/(?!\.\.?(?:\/|$))[^/\0]+)*)?$/),
);
export type FilePath = typeof FilePath.Type;

export const FileRef = Schema.Struct({
  host: FileHostId,
  path: FilePath,
});
export type FileRef = typeof FileRef.Type;

/**
 * The path on this machine, `user@hostname:/path` on an SSH host
 * @public
 */
export const fileRefLabel = (ref: FileRef, hostLabel?: string) =>
  ref.host === "local" ? ref.path : `${hostLabel ?? ref.host}:${ref.path}`;

export const FilesErrorReason = Schema.Literals([
  "missing",
  "not-file",
  "binary",
  "too-large",
  "denied",
  "host-ended",
  "conflict",
  // Warp's settings.toml text that doesn't parse
  "invalid",
  "failed",
]);
export type FilesErrorReason = typeof FilesErrorReason.Type;

export class FilesError extends Schema.TaggedError<FilesError>()("FilesError", {
  reason: FilesErrorReason,
  path: Schema.optional(Schema.String),
  /** A conflict's current text, null past the text cap or when the caller can't read the file */
  current: Schema.optional(Schema.NullOr(Schema.String)),
  /** A conflict's current version */
  version: Schema.optional(Schema.String),
  /** Warp's message for `invalid` */
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const target = this.path ?? "The file";
    switch (this.reason) {
      case "missing":
        return `${target} doesn't exist.`;
      case "not-file":
        return `${target} isn't a regular file.`;
      case "binary":
        return `${target} isn't text.`;
      case "too-large":
        return `${target} is too large to edit.`;
      case "denied":
        return `Permission denied: ${target}`;
      case "host-ended":
        return "The SSH session ended.";
      case "conflict":
        return `${target} changed since it was read.`;
      case "invalid":
        return this.detail ?? `${target} isn't valid.`;
      case "failed":
        return `Couldn't reach ${target}.`;
    }
  }
}

export const FileHost = Schema.Struct({
  id: FileHostId,
  /** `user@hostname` */
  label: TrimmedNonEmptyString,
  home: FilePath,
  /** Tells apart machines that share a label. Absent when the host has nothing to tell it by */
  machineId: Schema.optional(TrimmedNonEmptyString),
});
export type FileHost = typeof FileHost.Type;

export const FilesHostsResult = Schema.Struct({
  hosts: Schema.Array(FileHost),
});
export type FilesHostsResult = typeof FilesHostsResult.Type;

const FilePaths = Schema.Array(FilePath).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(FILES_BATCH_LIMIT),
);

export const FilesListInput = Schema.Struct({
  host: FileHostId,
  paths: FilePaths,
  /** Entries listed from each folder before it reports `truncated`, 5,000 by default */
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(FILES_LIST_MAX_LIMIT))),
});
export type FilesListInput = typeof FilesListInput.Type;

export const FileEntry = Schema.Struct({
  name: Schema.NonEmptyString,
  kind: ProjectEntryKind,
  /** Git ignores it, on `local` only */
  ignored: Schema.optional(Schema.Boolean),
  /** A link to a folder, which expand all leaves closed since links can loop */
  symlink: Schema.optional(Schema.Boolean),
});
export type FileEntry = typeof FileEntry.Type;

export const FilesListFolder = Schema.Union([
  Schema.TaggedStruct("listed", {
    path: FilePath,
    entries: Schema.Array(FileEntry),
    truncated: Schema.Boolean,
    /** Whether this caller could save a file in it */
    writable: Schema.Boolean,
  }),
  Schema.TaggedStruct("failed", {
    path: FilePath,
    reason: FilesErrorReason,
  }),
]);
export type FilesListFolder = typeof FilesListFolder.Type;

/** One per requested folder, in order */
export const FilesListResult = Schema.Struct({
  folders: Schema.Array(FilesListFolder),
});
export type FilesListResult = typeof FilesListResult.Type;

export const FilesStatInput = FilesListInput;
export type FilesStatInput = typeof FilesStatInput.Type;

export const FileStatKind = Schema.Literals(["file", "directory", "missing"]);
export type FileStatKind = typeof FileStatKind.Type;

/** One per requested path, in order */
export const FilesStatResult = Schema.Struct({
  kinds: Schema.Array(FileStatKind),
});
export type FilesStatResult = typeof FilesStatResult.Type;

export const FilesReadInput = Schema.Struct({
  ref: FileRef,
});
export type FilesReadInput = typeof FilesReadInput.Type;

export const FilesReadResult = Schema.Struct({
  contents: Schema.String,
  /** Pass back to `files.write` */
  version: Schema.String,
  byteLength: NonNegativeInt,
  truncated: Schema.Boolean,
  /** Whether this caller's save would be allowed */
  writable: Schema.Boolean,
});
export type FilesReadResult = typeof FilesReadResult.Type;

export const FilesWriteInput = Schema.Struct({
  ref: FileRef,
  contents: Schema.String,
  expectedVersion: Schema.String,
});
export type FilesWriteInput = typeof FilesWriteInput.Type;

export const FilesWriteResult = Schema.Struct({
  version: Schema.String,
});
export type FilesWriteResult = typeof FilesWriteResult.Type;

export const FilesSearchNamesInput = Schema.Struct({
  host: FileHostId,
  root: FilePath,
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(FILES_SEARCH_QUERY_MAX_LENGTH)),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(FILES_SEARCH_NAMES_MAX_LIMIT)),
  /** The thread's folder on `local`, indexed for a search inside it as project search does */
  workspaceRoot: Schema.optional(FilePath),
});
export type FilesSearchNamesInput = typeof FilesSearchNamesInput.Type;

export const FilesNameMatch = Schema.Struct({
  path: FilePath,
  kind: ProjectEntryKind,
});
export type FilesNameMatch = typeof FilesNameMatch.Type;

export const FilesSearchNamesResult = Schema.Struct({
  matches: Schema.Array(FilesNameMatch),
  truncated: Schema.Boolean,
});
export type FilesSearchNamesResult = typeof FilesSearchNamesResult.Type;

export const FilesSearchContentsInput = Schema.Struct({
  host: FileHostId,
  root: FilePath,
  // Whitespace is significant in content queries
  query: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(FILES_SEARCH_QUERY_MAX_LENGTH),
  ),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(FILES_SEARCH_CONTENTS_MAX_LIMIT)),
  caseSensitive: Schema.Boolean,
  wholeWord: Schema.Boolean,
  useRegex: Schema.Boolean,
  /** The thread's folder on `local`, indexed for a search inside it as project search does */
  workspaceRoot: Schema.optional(FilePath),
});
export type FilesSearchContentsInput = typeof FilesSearchContentsInput.Type;

export const FilesContentMatch = Schema.Struct({
  path: FilePath,
  lineNumber: PositiveInt,
  lineContent: Schema.String,
  matchRanges: Schema.Array(ProjectContentMatchRange),
});
export type FilesContentMatch = typeof FilesContentMatch.Type;

export const FilesSearchContentsResult = Schema.Struct({
  matches: Schema.Array(FilesContentMatch),
  truncated: Schema.Boolean,
  /** Set when the regex didn't compile and the query ran as plain text */
  regexFallbackError: Schema.optional(Schema.String),
});
export type FilesSearchContentsResult = typeof FilesSearchContentsResult.Type;
