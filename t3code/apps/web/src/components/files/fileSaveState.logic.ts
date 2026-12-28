import { mSource, msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { FilesError } from "@t3tools/contracts/files";
import * as Schema from "effect/Schema";

/** Edits the file doesn't have yet. Without one, the editor shows what the file held */
export type FileEdit = {
  /** The file's text the edits started from, or null when a conflict didn't say */
  readonly base: string | null;
  /** The file's version holding `base`, the next save's `expectedVersion` */
  readonly version: string;
  readonly latest: string;
};

export type FileEditEvent =
  /** `previous` is the text the editor showed before this edit, at `version` */
  | {
      readonly type: "edited";
      readonly previous: string;
      readonly version: string;
      readonly contents: string;
    }
  | { readonly type: "saved"; readonly contents: string; readonly version: string }
  /** The user saves their edits over the file's `current` text */
  | {
      readonly type: "overwritten";
      readonly current: string | null;
      readonly version: string;
      readonly contents: string;
    };

export function nextFileEdit(edit: FileEdit | null, event: FileEditEvent): FileEdit | null {
  switch (event.type) {
    case "edited":
      return edit
        ? { ...edit, latest: event.contents }
        : { base: event.previous, version: event.version, latest: event.contents };
    case "saved":
      return edit === null || edit.latest === event.contents
        ? null
        : { base: event.contents, version: event.version, latest: edit.latest };
    case "overwritten":
      return { base: event.current, version: event.version, latest: event.contents };
  }
}

export type FileSaveError =
  /**
   * The file changed since the edits started, to `current` at `version`. `current` is null past
   * the text cap or when the caller can't read the file
   */
  | { readonly reason: "conflict"; readonly current: string | null; readonly version: string }
  /** Warp's settings.toml that doesn't parse */
  | { readonly reason: "invalid"; readonly message: string }
  /** No answer came, so the file may hold the text sent */
  | { readonly reason: "unanswered"; readonly message: string }
  | { readonly reason: "failed"; readonly message: string };

const isFilesError = Schema.is(FilesError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

export function fileSaveError(cause: unknown, resolve: MessageResolver = mSource): FileSaveError {
  if (isFilesError(cause)) {
    switch (cause.reason) {
      case "conflict":
        return { reason: "conflict", current: cause.current ?? null, version: cause.version ?? "" };
      case "invalid":
        return { reason: "invalid", message: cause.message };
      default:
        return { reason: "failed", message: cause.message };
    }
  }
  if (isAuthorizationError(cause)) {
    return { reason: "failed", message: resolve(msg("This connection can't save this file.")) };
  }
  return {
    reason: "unanswered",
    message: cause instanceof Error ? cause.message : resolve(msg("Couldn't reach the server.")),
  };
}

/**
 * What a save's answer leaves for the next one. `unanswered` holds the text of earlier saves whose
 * answer never came, so the file may hold one of them. A conflict that finds one there means that
 * save landed, and `landed` is where the edits should move before saving again
 */
export function fileSaveFollowUp(
  unanswered: ReadonlyArray<string>,
  sent: string,
  error: FileSaveError | null,
): {
  readonly unanswered: ReadonlyArray<string>;
  readonly landed: { readonly contents: string; readonly version: string } | null;
} {
  if (error === null) return { unanswered: [], landed: null };
  switch (error.reason) {
    case "unanswered":
      return { unanswered: [...unanswered, sent], landed: null };
    // Refused before the file was read, so an earlier save may still have landed
    case "failed":
      return { unanswered, landed: null };
    case "invalid":
      return { unanswered: [], landed: null };
    case "conflict":
      return {
        unanswered: [],
        landed:
          error.current !== null && unanswered.includes(error.current)
            ? { contents: error.current, version: error.version }
            : null,
      };
  }
}

/**
 * Whether leaving the page would lose edits: a save still pending, or unsaved text no save can
 * take yet, as on an SSH host whose session ended. Both live only in memory
 */
export function fileEditsWouldBeLost(
  pendingSaves: ReadonlySet<string>,
  overlays: Iterable<{ readonly saved: boolean } | null>,
): boolean {
  if (pendingSaves.size > 0) return true;
  for (const overlay of overlays) if (overlay?.saved === false) return true;
  return false;
}
