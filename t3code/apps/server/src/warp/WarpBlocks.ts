import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

// A terminal pane's UUID in hex, as Warp sends it (`hex::encode` of `Uuid::as_bytes`)
const PANE_ID_PATTERN = /^[0-9a-f]{32}$/;
const MAX_BLOCKS_PER_PANE = 100;
// T3's own terminal history cap
const MAX_PANE_BYTES = 8 * 1024 * 1024;
const MAX_PANES_PER_GET = 100;
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
// Warp posts a pane's running block when its shell exits, which usually lands after the remove
const REMOVED_PANE_MS = 5 * 60 * 1000;
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export class WarpBlocksInvalidError extends Schema.TaggedError<WarpBlocksInvalidError>()(
  "WarpBlocksInvalidError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "The Warp block, its pane id or the pane list is invalid.";
  }
}

export class WarpBlocks extends Context.Service<
  WarpBlocks,
  {
    /** `{ "<pane>": [block, ...] }`, oldest first, leaving out panes with nothing stored */
    readonly get: (
      paneIds: ReadonlyArray<string>,
    ) => Effect.Effect<string, WarpBlocksInvalidError | PlatformError.PlatformError>;
    readonly add: (
      paneId: string,
      json: string,
    ) => Effect.Effect<void, WarpBlocksInvalidError | PlatformError.PlatformError>;
    /**
     * Deletes the panes' blocks, for a thread that was archived or deleted, and drops blocks
     * added for them in the next 5 minutes. Skips ids that aren't pane ids
     */
    readonly remove: (
      paneIds: ReadonlyArray<string>,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
    /** Gives the panes of a restored layout the blocks of the panes they replace */
    readonly copy: (
      transfers: ReadonlyArray<{ readonly fromPaneId: string; readonly toPaneId: string }>,
    ) => Effect.Effect<void, PlatformError.PlatformError>;
  }
>()("t3/warp/WarpBlocks") {}

// Kept out of T3's database, whose schema has to match the npm 0.1.9 package's. One file per
// pane, one block's JSON per line
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const blocksDir = path.join(stateDir, "warp", "blocks");
  // A pane's file is read, added to and replaced whole, so two blocks at once would drop one
  const writeLock = yield* Semaphore.make(1);
  // Pane id -> when its blocks were removed
  const removedAt = new Map<string, number>();

  const checkPaneIds = (paneIds: ReadonlyArray<string>) =>
    paneIds.every((paneId) => PANE_ID_PATTERN.test(paneId))
      ? Effect.void
      : Effect.fail(new WarpBlocksInvalidError());

  // lstat, so a symlink in place of the folder or a file is never followed out of it
  const entryInfo = (entryPath: string) =>
    fileSystem.lstat(entryPath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(Option.none<FileSystem.File.Info>()),
      ),
    );
  const hasFolder = entryInfo(blocksDir).pipe(
    Effect.map((info) => Option.isSome(info) && info.value.type === "Directory"),
  );
  const mtimeMs = (info: Option.Option<FileSystem.File.Info>) =>
    Option.isSome(info)
      ? Option.match(info.value.mtime, { onNone: () => 0, onSome: (mtime) => mtime.getTime() })
      : 0;

  // Covers temp files a crashed write left behind
  const prune = Effect.fn("WarpBlocks.prune")(function* () {
    if (!(yield* hasFolder)) return;
    const now = yield* Clock.currentTimeMillis;
    for (const entry of yield* fileSystem.readDirectoryEntries(blocksDir)) {
      if (entry.type !== "File") continue;
      const filePath = path.join(blocksDir, entry.name);
      const info = yield* entryInfo(filePath);
      if (
        Option.isSome(info) &&
        info.value.type === "File" &&
        now - mtimeMs(info) > PRUNE_AFTER_MS
      ) {
        yield* fileSystem.remove(filePath, { force: true });
      }
    }
  });

  let isPrunedSinceStart = false;
  const pruneOnce = Effect.suspend(() => {
    if (isPrunedSinceStart) return Effect.void;
    isPrunedSinceStart = true;
    return prune();
  });

  const paneFile = (paneId: string) => path.join(blocksDir, `${paneId}.jsonl`);
  const readBlocks = Effect.fn("WarpBlocks.readBlocks")(function* (paneId: string) {
    const info = yield* entryInfo(paneFile(paneId));
    if (Option.isNone(info) || info.value.type !== "File") return [];
    const text = yield* fileSystem.readFileString(paneFile(paneId));
    return text === "" ? [] : text.split("\n");
  });

  const get = Effect.fn("WarpBlocks.get")(function* (paneIds: ReadonlyArray<string>) {
    if (paneIds.length > MAX_PANES_PER_GET) return yield* new WarpBlocksInvalidError();
    yield* checkPaneIds(paneIds);
    yield* pruneOnce;
    if (!(yield* hasFolder)) return "{}";
    const panes = yield* Effect.forEach(
      new Set(paneIds),
      (paneId) =>
        readBlocks(paneId).pipe(
          Effect.map((blocks) => (blocks.length ? [`"${paneId}":[${blocks.join(",")}]`] : [])),
        ),
      { concurrency: 8 },
    );
    return `{${panes.flat().join(",")}}`;
  });

  const add = Effect.fn("WarpBlocks.add")(function* (paneId: string, json: string) {
    yield* checkPaneIds([paneId]);
    yield* decodeJson(json).pipe(Effect.mapError((cause) => new WarpBlocksInvalidError({ cause })));
    // A raw newline in valid JSON can only be whitespace between tokens
    const block = json.replaceAll("\n", " ");
    yield* pruneOnce;
    yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        // Checked under the lock, so an add can't write after a remove that started first
        const now = yield* Clock.currentTimeMillis;
        if (now - (removedAt.get(paneId) ?? -Infinity) < REMOVED_PANE_MS) return;
        yield* fileSystem.makeDirectory(blocksDir, { recursive: true });
        if (!(yield* hasFolder)) {
          return yield* PlatformError.systemError({
            _tag: "BadResource",
            module: "WarpBlocks",
            method: "add",
            description: "The blocks folder is a symlink",
            pathOrDescriptor: blocksDir,
          });
        }
        const blocks = [...(yield* readBlocks(paneId)), block];
        // Newest first, until either cap
        let kept = 0;
        let bytes = 0;
        while (kept < Math.min(blocks.length, MAX_BLOCKS_PER_PANE)) {
          const size = Buffer.byteLength(blocks[blocks.length - 1 - kept]!);
          if (bytes + size > MAX_PANE_BYTES) break;
          bytes += size;
          kept++;
        }
        const filePath = paneFile(paneId);
        const tempPath = `${filePath}.${(yield* Random.nextInt).toString(36)}.tmp`;
        // The rename replaces a symlink at filePath instead of writing through it
        const text = blocks.slice(blocks.length - kept).join("\n");
        yield* fileSystem.writeFileString(tempPath, text).pipe(
          Effect.andThen(fileSystem.rename(tempPath, filePath)),
          Effect.onError(() => fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
        );
      }),
    );
  });

  const remove = Effect.fn("WarpBlocks.remove")(function* (paneIds: ReadonlyArray<string>) {
    // The daemon takes any hex id up to 64 characters, and no file can exist for the others
    const validIds = paneIds.filter((paneId) => PANE_ID_PATTERN.test(paneId));
    const now = yield* Clock.currentTimeMillis;
    for (const [paneId, at] of removedAt) if (now - at >= REMOVED_PANE_MS) removedAt.delete(paneId);
    for (const paneId of validIds) removedAt.set(paneId, now);
    yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* hasFolder)) return;
        yield* Effect.forEach(
          validIds,
          (paneId) => fileSystem.remove(paneFile(paneId), { force: true }),
          { discard: true },
        );
      }),
    );
  });

  const copy = Effect.fn("WarpBlocks.copy")(function* (
    transfers: ReadonlyArray<{ readonly fromPaneId: string; readonly toPaneId: string }>,
  ) {
    yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* hasFolder)) return;
        for (const { fromPaneId, toPaneId } of transfers) {
          if (!PANE_ID_PATTERN.test(fromPaneId) || !PANE_ID_PATTERN.test(toPaneId)) continue;
          const blocks = yield* readBlocks(fromPaneId);
          if (blocks.length === 0) continue;
          const filePath = paneFile(toPaneId);
          const tempPath = `${filePath}.${(yield* Random.nextInt).toString(36)}.tmp`;
          yield* fileSystem.writeFileString(tempPath, blocks.join("\n")).pipe(
            Effect.andThen(fileSystem.rename(tempPath, filePath)),
            Effect.onError(() => fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
          );
        }
      }),
    );
  });

  return WarpBlocks.of({ get, add, remove, copy });
});

export const layer = Layer.effect(WarpBlocks, make);
