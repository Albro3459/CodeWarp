import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

// Lowercase only: on a case-insensitive disk, ids differing in case would share a file
const TAB_ID_PATTERN = /^[a-z0-9_-]{8,64}$/;
const LAYOUT_FILE_PATTERN = /^([a-z0-9_-]{8,64})\.json$/;
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const terminalSchema = Schema.Struct({
  uuid: Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{2}){1,32}$/)),
  cwd: Schema.optionalKey(Schema.NullOr(Schema.String)),
  isFocused: Schema.optionalKey(Schema.Boolean),
  isActive: Schema.optionalKey(Schema.Boolean),
  customVerticalTabsTitle: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

type PaneNode =
  | { readonly terminal: typeof terminalSchema.Type }
  | {
      readonly branch: {
        readonly vertical: boolean;
        readonly children: ReadonlyArray<{ readonly flex: number; readonly node: PaneNode }>;
      };
    };

// Bound recursive decoding of saved, browser-provided pane trees
const paneSchema = (depth: number): Schema.Codec<PaneNode> =>
  depth > 64
    ? Schema.Never
    : Schema.Union([
        Schema.Struct({ terminal: terminalSchema }),
        Schema.Struct({
          branch: Schema.Struct({
            vertical: Schema.Boolean,
            children: Schema.NonEmptyArray(
              Schema.Struct({
                flex: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0)),
                node: Schema.suspend(() => paneSchema(depth + 1)),
              }),
            ),
          }),
        }),
      ]);

const windowFields = {
  activeTabIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  verticalTabsPanelOpen: Schema.optionalKey(Schema.Boolean),
  tabs: Schema.Array(
    Schema.Struct({
      customTitle: Schema.optionalKey(Schema.NullOr(Schema.String)),
      selectedColor: Schema.optionalKey(
        Schema.Union([
          Schema.Literals(["Unset", "Cleared"]),
          Schema.Struct({
            Color: Schema.Literals([
              "black",
              "red",
              "green",
              "yellow",
              "blue",
              "magenta",
              "cyan",
              "white",
            ]),
          }),
        ]),
      ),
      pinned: Schema.optionalKey(Schema.Boolean),
      root: paneSchema(0),
    }),
  ),
};

// Warp's host layout (warp/app/src/workspace/view/host_layout.rs): every thread's tabs in
// `groups`, by thread id, and the shown thread's tabs also in `windows`
const layoutSchema = Schema.Struct({
  activeWindowIndex: Schema.optionalKey(
    Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
  windows: Schema.Array(Schema.Struct(windowFields)),
  groups: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ ...windowFields, unloaded: Schema.optionalKey(Schema.Boolean) }),
    ),
  ),
  activeGroup: Schema.optionalKey(Schema.String),
});
type SavedWindow = (typeof layoutSchema.Type.windows)[number];
const layoutJson = Schema.fromJsonString(layoutSchema);
const decodeLayout = Schema.decodeUnknownEffect(layoutJson, { onExcessProperty: "error" });
const encodeLayout = Schema.encodeEffect(layoutJson);

export type PaneTransfer = { readonly fromPaneId: string; readonly toPaneId: string };
export type RestoredLayout = {
  readonly tabId: string;
  readonly transfers: ReadonlyArray<PaneTransfer>;
};

export class WarpLayoutInvalidError extends Schema.TaggedError<WarpLayoutInvalidError>()(
  "WarpLayoutInvalidError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "The Warp layout or its tab id is invalid.";
  }
}

export type SavedLayout = { readonly tabId: string; readonly updatedAt: number };

export class WarpLayout extends Context.Service<
  WarpLayout,
  {
    readonly get: (
      tabId: string,
    ) => Effect.Effect<string | undefined, WarpLayoutInvalidError | PlatformError.PlatformError>;
    readonly put: (
      tabId: string,
      json: string,
    ) => Effect.Effect<void, WarpLayoutInvalidError | PlatformError.PlatformError>;
    readonly restore: (
      sourceTabId: string,
    ) => Effect.Effect<
      RestoredLayout | undefined,
      WarpLayoutInvalidError | PlatformError.PlatformError
    >;
    /** Newest first */
    readonly list: Effect.Effect<ReadonlyArray<SavedLayout>, PlatformError.PlatformError>;
  }
>()("t3/warp/WarpLayout") {}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const layoutsDir = path.join(stateDir, "warp", "layouts");
  const random = yield* SecureRandom.SecureRandom.pipe(Effect.provide(SecureRandom.layerWebCrypto));
  const newId = random.uuidV4().pipe(Effect.map((id) => id.replaceAll("-", "")));

  const checkTabId = (tabId: string) =>
    TAB_ID_PATTERN.test(tabId) ? Effect.void : Effect.fail(new WarpLayoutInvalidError());

  // lstat, so a symlink in place of the folder or a file is never followed out of it
  const entryType = (entryPath: string) =>
    fileSystem.lstat(entryPath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(Option.none<FileSystem.File.Info>()),
      ),
    );
  const hasFolder = entryType(layoutsDir).pipe(
    Effect.map((info) => Option.isSome(info) && info.value.type === "Directory"),
  );

  const files = Effect.gen(function* () {
    if (!(yield* hasFolder)) return [];
    const entries = yield* fileSystem.readDirectoryEntries(layoutsDir);
    return yield* Effect.forEach(
      entries.filter((entry) => entry.type === "File"),
      (entry) =>
        entryType(path.join(layoutsDir, entry.name)).pipe(
          Effect.map((info) =>
            Option.isSome(info) && info.value.type === "File"
              ? [
                  {
                    name: entry.name,
                    mtimeMs: Option.match(info.value.mtime, {
                      onNone: () => 0,
                      onSome: (mtime) => mtime.getTime(),
                    }),
                  },
                ]
              : [],
          ),
        ),
      { concurrency: 16 },
    ).pipe(Effect.map((found) => found.flat()));
  });

  // Covers temp files a crashed write left behind
  const prune = Effect.fn("WarpLayout.prune")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const kept = [];
    for (const file of yield* files) {
      if (now - file.mtimeMs <= PRUNE_AFTER_MS) {
        kept.push(file);
        continue;
      }
      // A save may have replaced it since the listing
      const filePath = path.join(layoutsDir, file.name);
      const info = yield* entryType(filePath);
      const mtimeMs = Option.isSome(info)
        ? Option.match(info.value.mtime, { onNone: () => 0, onSome: (mtime) => mtime.getTime() })
        : 0;
      if (now - mtimeMs > PRUNE_AFTER_MS) yield* fileSystem.remove(filePath, { force: true });
    }
    return kept;
  });

  let isPrunedSinceStart = false;
  const pruneOnce = Effect.suspend(() => {
    if (isPrunedSinceStart) return Effect.void;
    isPrunedSinceStart = true;
    return prune();
  });

  const get = Effect.fn("WarpLayout.get")(function* (tabId: string) {
    yield* checkTabId(tabId);
    yield* pruneOnce;
    if (!(yield* hasFolder)) return undefined;
    const filePath = path.join(layoutsDir, `${tabId}.json`);
    const info = yield* entryType(filePath);
    if (Option.isNone(info) || info.value.type !== "File") return undefined;
    return yield* fileSystem.readFileString(filePath);
  });

  const put = Effect.fn("WarpLayout.put")(function* (tabId: string, json: string) {
    yield* checkTabId(tabId);
    yield* decodeJson(json).pipe(Effect.mapError((cause) => new WarpLayoutInvalidError({ cause })));
    yield* pruneOnce;
    yield* fileSystem.makeDirectory(layoutsDir, { recursive: true });
    if (!(yield* hasFolder)) {
      return yield* PlatformError.systemError({
        _tag: "BadResource",
        module: "WarpLayout",
        method: "put",
        description: "The layouts folder is a symlink",
        pathOrDescriptor: layoutsDir,
      });
    }
    const filePath = path.join(layoutsDir, `${tabId}.json`);
    const tempPath = `${filePath}.${(yield* Random.nextInt).toString(36)}.tmp`;
    // The rename replaces a symlink at filePath instead of writing through it
    yield* fileSystem.writeFileString(tempPath, json).pipe(
      Effect.andThen(fileSystem.rename(tempPath, filePath)),
      Effect.onError(() => fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
    );
  });

  const restore = Effect.fn("WarpLayout.restore")(function* (sourceTabId: string) {
    const json = yield* get(sourceTabId);
    if (json === undefined) return undefined;
    if (Buffer.byteLength(json) > 4 * 1024 * 1024) return yield* new WarpLayoutInvalidError();
    const source = yield* decodeLayout(json).pipe(
      Effect.mapError((cause) => new WarpLayoutInvalidError({ cause })),
    );
    const transfers: PaneTransfer[] = [];
    // Each pane's new id and the thread whose group holds it, null outside groups
    const moved = new Map<string, { readonly toPaneId: string; readonly thread: string | null }>();
    const inWindows = new Set<string>();
    const copyPane = Effect.fn("WarpLayout.copyPane")(function* (
      node: PaneNode,
      thread: string | null,
      isWindows: boolean,
    ): Effect.fn.Return<PaneNode, WarpLayoutInvalidError> {
      if ("terminal" in node) {
        const fromPaneId = node.terminal.uuid;
        const known = moved.get(fromPaneId);
        if (known) {
          // `windows` repeats the shown thread's group. Any other repeat would give one shell to
          // two panes, maybe in two threads
          if (!isWindows || inWindows.has(fromPaneId) || known.thread !== source.activeGroup)
            return yield* new WarpLayoutInvalidError();
          inWindows.add(fromPaneId);
          return { terminal: { ...node.terminal, uuid: known.toPaneId } };
        }
        if (transfers.length >= 512) return yield* new WarpLayoutInvalidError();
        const toPaneId = yield* newId;
        moved.set(fromPaneId, { toPaneId, thread });
        if (isWindows) inWindows.add(fromPaneId);
        transfers.push({ fromPaneId, toPaneId });
        return { terminal: { ...node.terminal, uuid: toPaneId } };
      }
      const children = yield* Effect.forEach(node.branch.children, (child) =>
        copyPane(child.node, thread, isWindows).pipe(
          Effect.map((node) => ({ flex: child.flex, node })),
        ),
      );
      return { branch: { ...node.branch, children } };
    });
    const copyWindow = (window: SavedWindow, thread: string | null, isWindows: boolean) =>
      Effect.forEach(window.tabs, (tab) =>
        copyPane(tab.root, thread, isWindows).pipe(Effect.map((root) => ({ ...tab, root }))),
      ).pipe(Effect.map((tabs) => ({ ...window, tabs })));
    // Each thread keeps its own panes, so a shell never moves to another thread's tabs
    const groups =
      source.groups &&
      Object.fromEntries(
        yield* Effect.forEach(Object.entries(source.groups), ([thread, group]) =>
          copyWindow(group, thread, false).pipe(Effect.map((copy) => [thread, copy] as const)),
        ),
      );
    const windows = yield* Effect.forEach(source.windows, (window) =>
      copyWindow(window, source.activeGroup ?? null, true),
    );
    const tabId = yield* newId;
    const copied = yield* encodeLayout({ ...source, windows, ...(groups && { groups }) }).pipe(
      Effect.orDie,
    );
    yield* put(tabId, copied);
    return { tabId, transfers };
  });

  const list = prune().pipe(
    Effect.map((kept) =>
      kept
        .flatMap((file) => {
          const match = LAYOUT_FILE_PATTERN.exec(file.name);
          return match ? [{ tabId: match[1]!, updatedAt: file.mtimeMs }] : [];
        })
        .toSorted((a, b) => b.updatedAt - a.updatedAt),
    ),
    Effect.withSpan("WarpLayout.list"),
  );

  return WarpLayout.of({ get, put, restore, list });
});

export const layer = Layer.effect(WarpLayout, make);
