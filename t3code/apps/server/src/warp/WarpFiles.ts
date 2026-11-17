import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";

const STAT_CONCURRENCY = 16;

export type ResolvedPath = { readonly absolutePath: string; readonly isDir: boolean } | null;

export class WarpFiles extends Context.Service<
  WarpFiles,
  {
    /**
     * The paths under the mouse in Warp's output that exist: relative ones against `cwd`, `~` to
     * the home folder. One entry per candidate, in order, null when it can't be opened
     */
    readonly resolvePaths: (
      cwd: string,
      candidates: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<ResolvedPath>>;
  }
>()("t3/warp/WarpFiles") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const home = yield* HostProcess.HomeDirectory;

  // Hundreds per hover, covered by resolvePaths' span
  const resolvePath = Effect.fnUntraced(function* (cwd: string, candidate: string) {
    // Output can name `\\host\share`, and touching it makes Windows sign in to that host
    if (candidate === "" || isNetworkPath(candidate)) return null;
    const absolutePath = path.resolve(cwd, expandHomePath(candidate, home));
    if (isNetworkPath(absolutePath) || absolutePath.includes("\0")) return null;
    // stat follows symlinks, so a link to a folder opens as one
    const info = yield* fileSystem.stat(absolutePath).pipe(Effect.option);
    if (info._tag === "None" || (yield* isServerInternalPath(absolutePath))) return null;
    return { absolutePath, isDir: info.value.type === "Directory" };
  });

  const resolvePaths: WarpFiles["Service"]["resolvePaths"] = Effect.fn("WarpFiles.resolvePaths")(
    function* (cwd, candidates) {
      return yield* Effect.forEach(candidates, (candidate) => resolvePath(cwd, candidate), {
        concurrency: STAT_CONCURRENCY,
      });
    },
  );

  return WarpFiles.of({ resolvePaths });
});

export const layer = Layer.effect(WarpFiles, make);
