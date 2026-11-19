type WarpRemoteEntry = { readonly name: string; readonly isDir: boolean };

export type WarpRemoteRead =
  | {
      readonly kind: "file";
      readonly contents: string;
      readonly version: string;
      /** The SSH connection it was read through, which saves must go through */
      readonly connection: string;
    }
  | { readonly kind: "folder"; readonly entries: ReadonlyArray<WarpRemoteEntry> };

export type WarpRemoteError = {
  readonly kind: "error";
  /** The server's reason, like "ended" for an SSH session that's gone */
  readonly reason: string;
  readonly message: string;
};

type WarpRemoteSave =
  | { readonly kind: "saved"; readonly version: string }
  | { readonly kind: "conflict"; readonly version: string; readonly current: string | null }
  | WarpRemoteError;

const parseJson = (body: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** The server's own message, or one for the status when the server never got to the remote */
function warpRemoteError(status: number, body: string): WarpRemoteError {
  const json = parseJson(body);
  if (typeof json?.message === "string" && typeof json.reason === "string") {
    return { kind: "error", reason: json.reason, message: json.message };
  }
  const message =
    status === 401 || status === 403
      ? "This connection can't use the terminal on this environment."
      : status === 413
        ? "The file is larger than 5 MiB."
        : `The server answered ${status}.`;
  return { kind: "error", reason: "failed", message };
}

export function warpRemoteReadResult(
  status: number,
  body: string,
): WarpRemoteRead | WarpRemoteError {
  const json = status === 200 ? parseJson(body) : null;
  if (
    json?.kind === "file" &&
    typeof json.contents === "string" &&
    typeof json.version === "string" &&
    typeof json.connection === "string"
  ) {
    return {
      kind: "file",
      contents: json.contents,
      version: json.version,
      connection: json.connection,
    };
  }
  if (json?.kind === "folder" && Array.isArray(json.entries)) {
    return { kind: "folder", entries: json.entries as ReadonlyArray<WarpRemoteEntry> };
  }
  return warpRemoteError(status, body);
}

export function warpRemoteSaveResult(status: number, body: string): WarpRemoteSave {
  const json = status === 200 || status === 409 ? parseJson(body) : null;
  if (typeof json?.version === "string") {
    return status === 200
      ? { kind: "saved", version: json.version }
      : {
          kind: "conflict",
          version: json.version,
          current: typeof json.current === "string" ? json.current : null,
        };
  }
  return warpRemoteError(status, body);
}

/** The folder holding a remote path, or null for `/` */
export function warpRemoteParent(path: string): string | null {
  if (path === "/") return null;
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

export function warpRemoteChild(folder: string, name: string): string {
  return folder === "/" ? `/${name}` : `${folder}/${name}`;
}

/**
 * What a read does with a file's unsaved edits: none to keep shows the new text, edits read over
 * the same connection stay, and edits from another connection wait for the user. A label like
 * ubuntu@cloudlaunch can name sibling hosts, so they never move to a new connection on their own
 */
export function warpRemoteEditsOnRead(
  baseConnection: string | null,
  readConnection: string,
  hasUnsavedEdits: boolean,
): "show" | "keep" | "confirm" {
  if (!hasUnsavedEdits) return "show";
  return baseConnection === readConnection ? "keep" : "confirm";
}
