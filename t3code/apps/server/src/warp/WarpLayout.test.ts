import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as WarpLayout from "./WarpLayout.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 0, 31);

const makeLayouts = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-layout-" });
  const stateDir = path.join(root, "state");
  const layoutsDir = path.join(stateDir, "warp", "layouts");
  const outsideDir = path.join(root, "outside");
  yield* fs.makeDirectory(outsideDir);
  const layouts = yield* WarpLayout.make.pipe(
    Effect.provideService(ServerConfig.ServerConfig, { ...config, stateDir }),
  );
  const touch = (name: string, ms: number) =>
    fs.utimes(path.join(layoutsDir, name), ms / 1000, ms / 1000);
  return { layouts, layoutsDir, outsideDir, touch };
});

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-warp-layout-state-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("WarpLayout", (it) => {
  it.effect("keeps one layout per tab, replaced whole, and lists them newest first", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { layouts, layoutsDir, touch } = yield* makeLayouts;
      expect(yield* layouts.list).toEqual([]);
      expect(yield* layouts.get("tab-aaaa")).toBeUndefined();

      yield* layouts.put("tab-aaaa", '{"windows":[{"tabs":[1,2,3]}]}');
      yield* layouts.put("tab_bbbb", '{"windows":[]}');
      yield* layouts.put("tab-aaaa", "{}");
      expect(yield* layouts.get("tab-aaaa")).toBe("{}");
      expect(yield* layouts.get("tab_bbbb")).toBe('{"windows":[]}');
      expect((yield* fs.readDirectory(layoutsDir)).toSorted()).toEqual([
        "tab-aaaa.json",
        "tab_bbbb.json",
      ]);

      // Left by a write that crashed before its rename
      yield* fs.writeFileString(path.join(layoutsDir, "tab-cccc.json.abc.tmp"), "{}");
      yield* TestClock.setTime(NOW);
      yield* touch("tab-aaaa.json", NOW - 2 * DAY_MS);
      yield* touch("tab_bbbb.json", NOW - DAY_MS);
      expect(yield* layouts.list).toEqual([
        { tabId: "tab_bbbb", updatedAt: NOW - DAY_MS },
        { tabId: "tab-aaaa", updatedAt: NOW - 2 * DAY_MS },
      ]);
    }),
  );

  it.effect("refuses bad tab ids and JSON before touching the disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { layouts, layoutsDir } = yield* makeLayouts;
      for (const tabId of [
        "",
        "..",
        "../../outside",
        "tab-aaaa/../x",
        "%2e%2e%2fsecret",
        "tab\\aaaa",
        "tab-aaaa\0",
        "short",
        "x".repeat(65),
        "tab-aaaa.json",
        "Tab-AAAA",
      ]) {
        expect((yield* Effect.flip(layouts.get(tabId)))._tag).toBe("WarpLayoutInvalidError");
        expect((yield* Effect.flip(layouts.put(tabId, "{}")))._tag).toBe("WarpLayoutInvalidError");
      }
      expect((yield* Effect.flip(layouts.put("tab-aaaa", "{")))._tag).toBe(
        "WarpLayoutInvalidError",
      );
      expect(yield* fs.exists(layoutsDir)).toBe(false);
      yield* layouts.put("x".repeat(64), "null");
      expect(yield* layouts.get("x".repeat(64))).toBe("null");
    }),
  );

  it.effect("never follows a symlink out of the layouts folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { layouts, layoutsDir, outsideDir } = yield* makeLayouts;
      const secret = path.join(outsideDir, "secret.json");
      yield* fs.writeFileString(secret, '{"secret":true}');
      yield* fs.makeDirectory(layoutsDir, { recursive: true });
      yield* fs.symlink(secret, path.join(layoutsDir, "tab-file.json"));
      yield* fs.symlink(outsideDir, path.join(layoutsDir, "tab-fold.json"));

      expect(yield* layouts.get("tab-file")).toBeUndefined();
      expect(yield* layouts.get("tab-fold")).toBeUndefined();
      expect(yield* layouts.list).toEqual([]);
      // Pruning passes over the links and what they point at
      yield* TestClock.setTime(NOW + 365 * DAY_MS);
      yield* fs.utimes(secret, (NOW - 365 * DAY_MS) / 1000, (NOW - 365 * DAY_MS) / 1000);
      expect(yield* layouts.list).toEqual([]);
      expect(yield* fs.readFileString(secret)).toBe('{"secret":true}');

      yield* layouts.put("tab-file", "{}");
      expect(yield* layouts.get("tab-file")).toBe("{}");
      expect(yield* fs.readFileString(secret)).toBe('{"secret":true}');

      // The whole folder replaced by a link
      yield* fs.remove(layoutsDir, { recursive: true });
      yield* fs.symlink(outsideDir, layoutsDir);
      yield* fs.writeFileString(path.join(outsideDir, "tab-aaaa.json"), '{"secret":true}');
      expect(yield* layouts.get("tab-aaaa")).toBeUndefined();
      expect(yield* layouts.list).toEqual([]);
      expect((yield* Effect.flip(layouts.put("tab-aaaa", "{}")))._tag).toBe("PlatformError");
      expect((yield* fs.readDirectory(outsideDir)).toSorted()).toEqual([
        "secret.json",
        "tab-aaaa.json",
      ]);
      expect(yield* fs.readFileString(path.join(outsideDir, "tab-aaaa.json"))).toBe(
        '{"secret":true}',
      );
    }),
  );

  it.effect("prunes files untouched for 30 days once per start and on every list", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { layouts, layoutsDir, touch } = yield* makeLayouts;
      yield* fs.makeDirectory(layoutsDir, { recursive: true });
      for (const name of ["tab-aaaa.json", "tab-bbbb.json", "tab-cccc.json.abc.tmp"]) {
        yield* fs.writeFileString(path.join(layoutsDir, name), "{}");
      }
      yield* touch("tab-aaaa.json", NOW - 30 * DAY_MS - 1);
      yield* touch("tab-bbbb.json", NOW - 30 * DAY_MS);
      yield* touch("tab-cccc.json.abc.tmp", NOW - 31 * DAY_MS);
      yield* TestClock.setTime(NOW);

      expect(yield* layouts.get("tab-aaaa")).toBeUndefined();
      expect(yield* fs.readDirectory(layoutsDir)).toEqual(["tab-bbbb.json"]);

      // Only once per start, so a later get leaves an expired file alone
      yield* TestClock.adjust("1 millis");
      expect(yield* layouts.get("tab-bbbb")).toBe("{}");
      yield* layouts.put("tab-dddd", "{}");
      yield* touch("tab-dddd.json", NOW);
      expect(yield* fs.readDirectory(layoutsDir)).toHaveLength(2);

      expect(yield* layouts.list).toEqual([{ tabId: "tab-dddd", updatedAt: NOW }]);
      expect(yield* fs.readDirectory(layoutsDir)).toEqual(["tab-dddd.json"]);
    }),
  );
});
