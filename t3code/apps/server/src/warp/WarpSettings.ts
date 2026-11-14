import * as NodeModule from "node:module";

import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { WarpNotConfiguredError } from "./WarpHost.ts";

const requireFromHere = NodeModule.createRequire(import.meta.url);

/** Warp's localStorage entries by bare key, as panelwarp's store keeps them */
export type SettingsEntries = Record<string, string>;
/** null removes the entry */
export type SettingsChanges = Record<string, string | null>;

/** panelwarp's `SettingsStore` from settingsStore.js */
export type SettingsStore = {
  load(): Promise<SettingsEntries | null>;
  save(changes: SettingsChanges, origin?: unknown): Promise<void>;
  subscribe(listener: (changes: SettingsChanges, origin?: unknown) => void): () => void;
  close(): void;
};

export type OpenSettingsStore = (
  panelwarpDir: string,
  options: { readonly dir: string; readonly log: (message: string) => void },
) => SettingsStore;

export class WarpSettingsStoreError extends Schema.TaggedError<WarpSettingsStoreError>()(
  "WarpSettingsStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Warp's settings store failed.";
  }
}

export type WarpSettingsConnection = {
  /** null while the folder holds nothing yet */
  readonly snapshot: SettingsEntries | null;
  /** Every change after the subscription, except this connection's own saves */
  readonly changes: Queue.Dequeue<SettingsChanges>;
  readonly save: (changes: SettingsChanges) => Effect.Effect<void, WarpSettingsStoreError>;
};

export class WarpSettings extends Context.Service<
  WarpSettings,
  {
    readonly connect: Effect.Effect<
      WarpSettingsConnection,
      WarpNotConfiguredError | WarpSettingsStoreError,
      Scope.Scope
    >;
  }
>()("t3/warp/WarpSettings") {}

const requireSettingsStore: OpenSettingsStore = (panelwarpDir, options) => {
  const { SettingsStore } = requireFromHere(`${panelwarpDir}/settingsStore.js`) as {
    SettingsStore: new (options: { dir: string; log: (message: string) => void }) => SettingsStore;
  };
  return new SettingsStore(options);
};

export const make = Effect.fn("WarpSettings.make")(function* (
  openStore: OpenSettingsStore = requireSettingsStore,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const context = yield* Effect.context<never>();
  const rawPanelwarpDir = yield* Config.String("T3CODE_PANELWARP_DIR").pipe(Config.option);

  let store: SettingsStore | undefined;
  let isStoreLoaded = false;
  yield* Effect.addFinalizer(() => Effect.sync(() => store?.close()));

  const getStore = Effect.gen(function* () {
    if (store !== undefined) return store;
    if (Option.isNone(rawPanelwarpDir)) return yield* new WarpNotConfiguredError();
    const panelwarpDir = path.resolve(rawPanelwarpDir.value);
    const isDirectory = yield* fileSystem.stat(panelwarpDir).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    );
    if (!isDirectory) return yield* new WarpNotConfiguredError();
    // The store opens synchronously, so a request that got here first has already set it
    return yield* Effect.try({
      try: () => {
        if (store !== undefined) return store;
        isStoreLoaded = false;
        return (store = openStore(panelwarpDir, {
          dir: path.join(stateDir, "warp", "settings"),
          // The store logs only failures, such as a settings file it couldn't write
          log: (message) => Effect.runForkWith(context)(Effect.logWarning(message)),
        }));
      },
      catch: (cause) => new WarpSettingsStoreError({ cause }),
    });
  });

  let nextConnectionId = 0;
  const connect = Effect.gen(function* () {
    const settingsStore = yield* getStore;
    const connectionId = nextConnectionId++;
    const changes = yield* Queue.unbounded<SettingsChanges>();
    // Subscribed before the load, so no change falls between the snapshot and the queue
    const unsubscribe = settingsStore.subscribe((changed, origin) => {
      if (origin !== connectionId) Queue.offerUnsafe(changes, changed);
    });
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    const snapshot = yield* Effect.tryPromise({
      try: () => settingsStore.load(),
      catch: (cause) => new WarpSettingsStoreError({ cause }),
    }).pipe(
      // A store whose first load failed holds no settings, so the next request opens a new one
      Effect.tapError(() =>
        Effect.sync(() => {
          if (store !== settingsStore || isStoreLoaded) return;
          store = undefined;
          settingsStore.close();
        }),
      ),
    );
    // Another connection's first load failed while this one waited, and closed the store
    if (store !== settingsStore) {
      return yield* new WarpSettingsStoreError({ cause: "The store closed during the load" });
    }
    isStoreLoaded = true;
    return {
      snapshot,
      changes,
      save: (changed: SettingsChanges) =>
        Effect.tryPromise({
          try: () => settingsStore.save(changed, connectionId),
          catch: (cause) => new WarpSettingsStoreError({ cause }),
        }).pipe(Effect.withSpan("WarpSettings.save")),
    } satisfies WarpSettingsConnection;
  }).pipe(Effect.withSpan("WarpSettings.connect"));

  return WarpSettings.of({ connect });
});

export const layer = Layer.effect(WarpSettings, make());
