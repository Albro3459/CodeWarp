import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { type FileEntry, type FileRef, fileRefLabel } from "@t3tools/contracts/files";

/** POSIX paths of `FileRef`s: absolute, normalized, no trailing slash except on `/` */

/** Resolves `.`, `..` and repeated slashes. Null for a relative path */
export function normalizeFilePath(path: string): string | null {
  if (!path.startsWith("/")) return null;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

export function joinFilePath(folder: string, relativePath: string): string {
  if (relativePath === "") return folder;
  return folder === "/" ? `/${relativePath}` : `${folder}/${relativePath}`;
}

/** Null for `/` */
export function parentFilePath(path: string): string | null {
  if (path === "/") return null;
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

export function fileBasename(path: string): string {
  return path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1);
}

/** `path` relative to `folder`, "" for the folder itself, or null outside it */
export function relativeFilePath(path: string, folder: string): string | null {
  if (path === folder) return "";
  const prefix = folder === "/" ? "/" : `${folder}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

export interface FileBreadcrumb {
  label: string;
  path: string;
  /** Known to be a folder. The last crumb can be a file, like the one a folder tab's trail ends at */
  isFolder?: true;
}

/** Every crumb from `/` down to `path`. `/` on an SSH host shows `user@hostname:/` */
export function fileBreadcrumbs(path: string, hostLabel?: string): FileBreadcrumb[] {
  const crumbs: FileBreadcrumb[] = [
    { label: hostLabel === undefined ? "/" : `${hostLabel}:/`, path: "/", isFolder: true },
  ];
  const parts = path.split("/").filter((part) => part !== "");
  let current = "/";
  for (const [index, part] of parts.entries()) {
    current = joinFilePath(current, part);
    crumbs.push(
      index < parts.length - 1
        ? { label: part, path: current, isFolder: true }
        : { label: part, path: current },
    );
  }
  return crumbs;
}

/** The trail while it still passes through `path`, else `path` */
export function retainedBreadcrumbTrail(trail: string | undefined, path: string): string {
  return trail !== undefined && relativeFilePath(trail, path) !== null ? trail : path;
}

/** The name of the trail's entry inside `folder`, if the trail goes below it */
export function trailChildOf(folder: string, trail: string): string | null {
  const relative = relativeFilePath(trail, folder);
  return relative ? (relative.split("/")[0] ?? null) : null;
}

let collator: Intl.Collator | undefined;

/** Folders first, then by name with numbers in order */
export function sortFileEntries<T extends Pick<FileEntry, "name" | "kind">>(
  entries: readonly T[],
): T[] {
  collator ??= new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return entries.toSorted((left, right) =>
    left.kind !== right.kind
      ? left.kind === "directory"
        ? -1
        : 1
      : collator!.compare(left.name, right.name),
  );
}

/** How chat mentions and comments name a local file: relative inside the workspace, else absolute */
export function fileMentionPath(path: string, workspaceRoot: string | null): string {
  const relative = workspaceRoot === null ? null : relativeFilePath(path, workspaceRoot);
  return relative ? projectPanelPath(relative) : path;
}

/** What "Copy path" copies: a mention path on this machine, `user@hostname:/path` over SSH */
export function fileCopyPath(
  ref: FileRef,
  hostLabel: string | undefined,
  workspaceRoot: string | null,
): string {
  return ref.host === "local"
    ? fileMentionPath(ref.path, workspaceRoot)
    : fileRefLabel(ref, hostLabel);
}
