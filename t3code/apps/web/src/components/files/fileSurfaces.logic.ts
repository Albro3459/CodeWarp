import type { FileRef } from "@t3tools/contracts/files";

import type { FileRefSurface, RightPanelSurface } from "~/rightPanelStore";

import { joinFilePath, relativeFilePath } from "./filePath";
import { resolveFileTarget } from "./openFile.logic";

/** The root saved panel state used before file tabs held absolute paths: paths were relative to it */
export const RELATIVE_FILE_ROOT = "";

export const fileSurfaceId = (ref: FileRef): FileRefSurface["id"] => `file:${ref.host}:${ref.path}`;

/**
 * Moves a local path under `from` to the same place under `to`, or null when it isn't under
 * `from`. From `RELATIVE_FILE_ROOT`, every path that isn't absolute is under it
 */
export function rebaseFilePath(path: string, from: string, to: string): string | null {
  if (from === RELATIVE_FILE_ROOT) {
    return path.startsWith("/") ? null : (resolveFileTarget(path, to)?.path ?? null);
  }
  const relative = relativeFilePath(path, from);
  if (relative === null) return null;
  // A worktree inside the project: what's already in it stays
  if (relativeFilePath(to, from) !== null && relativeFilePath(path, to) !== null) return null;
  return joinFilePath(to, relative);
}

/** Moves a local file tab and its folder trail from the root it was opened under to `to` */
export function rebaseFileSurface(
  surface: RightPanelSurface,
  from: string,
  to: string,
): RightPanelSurface {
  if (surface.kind !== "file" || surface.ref === undefined || surface.ref.host !== "local") {
    return surface;
  }
  const path = rebaseFilePath(surface.ref.path, from, to);
  const folderTrail =
    surface.folderTrail === undefined ? undefined : rebaseFilePath(surface.folderTrail, from, to);
  if (path === null && folderTrail == null) return surface;
  const ref = { host: "local" as const, path: path ?? surface.ref.path };
  const { folderTrail: _trail, ...rest } = surface;
  return {
    ...rest,
    id: fileSurfaceId(ref),
    ref,
    ...(surface.folderTrail === undefined
      ? {}
      : { folderTrail: folderTrail ?? surface.folderTrail }),
  };
}

/**
 * Moves every local file tab but those in `keep`, keeping the first of any that land on the same
 * file
 */
export function rebaseFileSurfaces(
  surfaces: readonly RightPanelSurface[],
  from: string,
  to: string,
  keep: ReadonlySet<string> = new Set(),
): RightPanelSurface[] {
  const seen = new Set<string>();
  return surfaces.flatMap((surface) => {
    const moved = keep.has(surface.id) ? surface : rebaseFileSurface(surface, from, to);
    if (seen.has(moved.id)) return [];
    seen.add(moved.id);
    return [moved];
  });
}

/** Whether a tab still holds a path relative to a root it doesn't know yet */
export const isRelativeFileSurface = (surface: RightPanelSurface) =>
  surface.kind === "file" && surface.ref !== undefined && !surface.ref.path.startsWith("/");

/**
 * A file tab saved before tabs held a `FileRef`, with its workspace-relative path kept relative
 * until `rebaseFileSurfaces` resolves it from `RELATIVE_FILE_ROOT`. Null for anything else
 */
export function legacyFileSurface(surface: {
  readonly kind?: unknown;
  readonly relativePath?: unknown;
  readonly folderTrail?: unknown;
  readonly attachment?: unknown;
  readonly ref?: unknown;
}): FileRefSurface | null {
  const isFolder = surface.kind === "files";
  if (!isFolder && (surface.kind !== "file" || surface.attachment !== undefined)) return null;
  if (!isFolder && (typeof surface.relativePath !== "string" || surface.ref !== undefined)) {
    return null;
  }
  const rawPath = isFolder ? "" : (surface.relativePath as string);
  // Absolute paths need no root. Windows paths have no `FileRef`
  const path = rawPath.startsWith("/") ? resolveFileTarget(rawPath, null)?.path : rawPath;
  if (path === undefined || /^[A-Za-z]:[\\/]|^\\\\/.test(rawPath)) return null;
  const ref = { host: "local" as const, path: path.replace(/\/+$/, "") || path };
  return {
    id: fileSurfaceId(ref),
    kind: "file",
    ref,
    ...(isFolder ? { isFolder: true as const } : {}),
    revealLine: null,
    revealRequestId: 0,
    ...(typeof surface.folderTrail === "string" ? { folderTrail: surface.folderTrail } : {}),
  };
}
