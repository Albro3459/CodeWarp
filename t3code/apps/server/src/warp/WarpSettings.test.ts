import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- decides at collection time whether the test runs
import * as NodeFS from "node:fs";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import * as ServerConfig from "../config.ts";
import * as WarpSettings from "./WarpSettings.ts";

const panelwarpDir = `${import.meta.dirname}/../../../../../panelwarp`;
const hasPanelwarpStore = NodeFS.existsSync(`${panelwarpDir}/settingsStore.js`);

const makeSettings = (env: Record<string, string>, open?: WarpSettings.OpenSettingsStore) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const stateDir = path.join(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-settings-" }),
      "state",
    );
    const settings = yield* WarpSettings.make(open).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
      Effect.provideService(ServerConfig.ServerConfig, { ...config, stateDir }),
    );
    return { settings, settingsDir: path.join(stateDir, "warp", "settings") };
  });

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-warp-settings-state-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("WarpSettings", (it) => {
  it.effect("opens one store on first use and closes it with the server", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-panelwarp-" });
      const opened: Array<{ panelwarpDir: string; dir: string }> = [];
      let closes = 0;
      const store: WarpSettings.SettingsStore = {
        load: async () => null,
        save: async () => undefined,
        writeFile: async () => ({ status: "saved" }),
        subscribe: () => () => undefined,
        close: () => {
          closes++;
        },
      };
      const settingsDir = yield* Effect.scoped(
        Effect.gen(function* () {
          const made = yield* makeSettings({ T3CODE_PANELWARP_DIR: dir }, (panelwarp, options) => {
            opened.push({ panelwarpDir: panelwarp, dir: options.dir });
            return store;
          });
          expect(opened).toEqual([]);
          yield* Effect.all([made.settings.connect, made.settings.connect], {
            concurrency: "unbounded",
          }).pipe(Effect.scoped);
          yield* made.settings.connect.pipe(Effect.scoped);
          expect(closes).toBe(0);
          return made.settingsDir;
        }),
      );
      expect(opened).toEqual([{ panelwarpDir: dir, dir: settingsDir }]);
      expect(closes).toBe(1);
    }),
  );

  it.effect("fails a connection whose load finished after the store's first load failed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-panelwarp-" });
      const loads = yield* Queue.unbounded<PromiseWithResolvers<WarpSettings.SettingsEntries>>();
      const listeners = new Set<unknown>();
      let closes = 0;
      const racing: WarpSettings.SettingsStore = {
        load: () => {
          const load = Promise.withResolvers<WarpSettings.SettingsEntries>();
          Queue.offerUnsafe(loads, load);
          return load.promise;
        },
        save: async () => undefined,
        writeFile: async () => ({ status: "saved" }),
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        close: () => {
          closes++;
        },
      };
      const fresh: WarpSettings.SettingsStore = {
        ...racing,
        load: async () => ({ FontSize: '"14"' }),
        close: () => undefined,
      };
      const stores = [racing, fresh];
      const { settings } = yield* makeSettings({ T3CODE_PANELWARP_DIR: dir }, () =>
        stores.shift()!,
      );

      const first = yield* Effect.forkChild(Effect.flip(settings.connect.pipe(Effect.scoped)));
      const second = yield* Effect.forkChild(Effect.flip(settings.connect.pipe(Effect.scoped)));
      const firstLoad = yield* Queue.take(loads);
      const secondLoad = yield* Queue.take(loads);
      firstLoad.reject(new Error("settings.toml: invalid TOML"));
      expect((yield* Fiber.join(first))._tag).toBe("WarpSettingsStoreError");
      expect(closes).toBe(1);
      secondLoad.resolve({});
      expect((yield* Fiber.join(second))._tag).toBe("WarpSettingsStoreError");
      expect(listeners.size).toBe(0);

      const third = yield* settings.connect.pipe(Effect.scoped);
      expect(third.snapshot).toEqual({ FontSize: '"14"' });
    }),
  );

  it.effect("fails as not configured without a panelwarp folder", () =>
    Effect.gen(function* () {
      for (const env of [{}, { T3CODE_PANELWARP_DIR: "/nonexistent/panelwarp" }]) {
        const { settings } = yield* makeSettings(env, () => {
          throw new Error("must not open");
        });
        const error = yield* Effect.flip(settings.connect.pipe(Effect.scoped));
        expect(error._tag).toBe("WarpNotConfiguredError");
      }
    }),
  );

  it.effect.skipIf(!hasPanelwarpStore)("runs on panelwarp's settings store", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { settings, settingsDir } = yield* makeSettings({ T3CODE_PANELWARP_DIR: panelwarpDir });
      const first = yield* settings.connect;
      const second = yield* settings.connect;
      expect(first.snapshot).toBeNull();

      yield* first.save({ FontSize: '"14"', SomeState: '{"a":1}' });
      expect(yield* Queue.take(second.changes)).toEqual({ FontSize: '"14"', SomeState: '{"a":1}' });
      expect(Option.isNone(yield* Queue.poll(first.changes))).toBe(true);
      expect(yield* fs.readFileString(path.join(settingsDir, "settings.toml"))).toContain(
        "font_size = 14",
      );

      const third = yield* settings.connect;
      expect(third.snapshot).toEqual({ FontSize: '"14"', SomeState: '{"a":1}' });

      // An edit from T3's file editor reaches every connection, the editor having none
      const settingsPath = path.join(settingsDir, "settings.toml");
      const expected = yield* fs.readFileString(settingsPath);
      const edit = { name: "settings.toml", path: settingsPath, expected } as const;
      expect(
        yield* settings.writeFile({ ...edit, contents: "[appearance.text]\nfont_size = 19\n" }),
      ).toEqual({ status: "saved" });
      expect(yield* Queue.take(first.changes)).toEqual({ FontSize: '"19"' });
      expect(yield* Queue.take(second.changes)).toEqual({ FontSize: '"19"' });
      const written = yield* fs.readFileString(settingsPath);
      expect(yield* settings.writeFile({ ...edit, contents: "[x]\n" })).toEqual({
        status: "conflict",
        current: written,
      });
      const invalid = yield* settings.writeFile({ ...edit, expected: written, contents: "[x" });
      expect(invalid.status).toBe("invalid");
      expect(yield* fs.readFileString(settingsPath)).toBe(written);
    }),
  );
});
