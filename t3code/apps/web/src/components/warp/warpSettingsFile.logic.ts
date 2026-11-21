import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";

export type WarpSettingsFileName = "settings.toml" | "keybindings.yaml";

/** The server's own settings files by name, as its Warp page reports them */
export type WarpSettingsFiles = Record<WarpSettingsFileName, string>;

export type WarpSettingsSaveError =
  /** The file changed since the buffer's edits started, to `current` */
  | { readonly reason: "conflict"; readonly current: string }
  /** settings.toml that doesn't parse, or a file over the settings' size limit */
  | { readonly reason: "invalid"; readonly message: string }
  /** No answer came, or the server failed, so the file may hold the text sent */
  | { readonly reason: "unanswered"; readonly message: string }
  | { readonly reason: "failed"; readonly message: string };

/** Edits the file doesn't have yet. Without one, the editor shows what the file held */
export type WarpSettingsFileEdit = {
  /** The file's text the edits started from, the save route's `expected` */
  readonly base: string;
  readonly latest: string;
};

export type WarpSettingsFileEvent =
  /** `previous` is the text the editor showed before this edit */
  | { readonly type: "edited"; readonly previous: string; readonly contents: string }
  | { readonly type: "saved"; readonly contents: string }
  /** The user settled a conflict with the file's `current` text */
  | { readonly type: "discarded"; readonly current: string }
  /** `contents` is the text the editor shows */
  | { readonly type: "overwritten"; readonly current: string; readonly contents: string };

export function nextWarpSettingsFileEdit(
  edit: WarpSettingsFileEdit | null,
  event: WarpSettingsFileEvent,
): WarpSettingsFileEdit | null {
  switch (event.type) {
    case "edited":
      return { base: edit?.base ?? event.previous, latest: event.contents };
    case "saved":
      return edit === null || edit.latest === event.contents
        ? null
        : { base: event.contents, latest: edit.latest };
    case "discarded":
      return { base: event.current, latest: event.current };
    case "overwritten":
      return { base: event.current, latest: event.contents };
  }
}

/**
 * What a save's answer leaves for the next one. `unanswered` holds the text of earlier saves whose
 * answer never came, so the file may hold one of them. A conflict that finds one there means that
 * save landed, and `landed` is the text the edits should move onto before saving again
 */
export function warpSettingsSaveFollowUp(
  unanswered: ReadonlyArray<string>,
  sent: string,
  result: AtomCommandResult<void, WarpSettingsSaveError>,
): { readonly unanswered: ReadonlyArray<string>; readonly landed: string | null } {
  if (result._tag === "Success") return { unanswered: [], landed: null };
  const error = Cause.squash(result.cause) as WarpSettingsSaveError;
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
        landed: unanswered.includes(error.current) ? error.current : null,
      };
  }
}

/** The `settingsFiles` of a `warp-ready` message, or null when it has none */
export function parseWarpSettingsFiles(raw: unknown): WarpSettingsFiles | null {
  if (typeof raw !== "object" || raw === null) return null;
  const files = raw as Partial<Record<WarpSettingsFileName, unknown>>;
  const settings = files["settings.toml"];
  const keybindings = files["keybindings.yaml"];
  return typeof settings === "string" && typeof keybindings === "string"
    ? { "settings.toml": settings, "keybindings.yaml": keybindings }
    : null;
}

/** Whether a host path looks like one of Warp's settings files, before Warp reports the real ones */
export function isWarpSettingsFilePath(path: string): boolean {
  return (
    path.endsWith("/warp/settings/settings.toml") ||
    path.endsWith("/warp/settings/keybindings.yaml")
  );
}

export function warpSettingsFileNameOf(
  files: WarpSettingsFiles | null,
  path: string,
): WarpSettingsFileName | null {
  if (files === null) return null;
  if (files["settings.toml"] === path) return "settings.toml";
  if (files["keybindings.yaml"] === path) return "keybindings.yaml";
  return null;
}

const bodyField = (body: string, field: "current" | "message"): string | null => {
  try {
    const value = (JSON.parse(body) as Record<string, unknown>)[field];
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
};

/** The save route's answer as the result the save coordinator expects */
export function warpSettingsSaveResult(
  status: number,
  body: string,
): AtomCommandResult<void, WarpSettingsSaveError> {
  // The route answers 204. Any other success is likely a sign-in page a proxy redirected to
  if (status === 204) return AsyncResult.success(undefined);
  const current = status === 409 ? bodyField(body, "current") : null;
  const message = status === 422 ? bodyField(body, "message") : null;
  const answer = body.trim() || m(msg("The server answered {status}.", { status }));
  const error: WarpSettingsSaveError =
    current !== null
      ? { reason: "conflict", current }
      : message !== null
        ? { reason: "invalid", message }
        : status < 300
          ? {
              reason: "failed",
              message: m(msg("The server didn't save the file. Reload the page to retry.")),
            }
          : status === 401
            ? { reason: "failed", message: m(msg("Your session expired. Sign in again to save.")) }
            : status === 403
              ? { reason: "failed", message: m(msg("This session can't change Warp's settings.")) }
              : { reason: status >= 500 ? "unanswered" : "failed", message: answer };
  return AsyncResult.failure(Cause.fail(error));
}
