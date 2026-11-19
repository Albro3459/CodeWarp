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

  it.effect("restores a known pane tree with fresh identities and preserves its presentation", () =>
    Effect.gen(function* () {
      const { layouts } = yield* makeLayouts;
      const source = {
        activeWindowIndex: 0,
        windows: [
          {
            activeTabIndex: 1,
            verticalTabsPanelOpen: true,
            tabs: [
              {
                customTitle: "work",
                selectedColor: { Color: "green" },
                pinned: true,
                root: {
                  branch: {
                    vertical: true,
                    children: [
                      {
                        flex: 0.4,
                        node: {
                          terminal: {
                            uuid: "aa",
                            cwd: "/tmp/a",
                            isFocused: true,
                            isActive: true,
                            customVerticalTabsTitle: "left",
                          },
                        },
                      },
                      {
                        flex: 0.6,
                        node: {
                          branch: {
                            vertical: false,
                            children: [{ flex: 1, node: { terminal: { uuid: "bb", cwd: null } } }],
                          },
                        },
                      },
                    ],
                  },
                },
              },
            ],
          },
        ],
      };
      const json = JSON.stringify(source);
      yield* layouts.put("tab-source", json);
      const restored = (yield* layouts.restore("tab-source"))!;
      expect(restored.transfers.map((pair) => pair.fromPaneId)).toEqual(["aa", "bb"]);
      expect(
        new Set([restored.tabId, ...restored.transfers.map((pair) => pair.toPaneId)]).size,
      ).toBe(3);
      for (const pair of restored.transfers) expect(pair.toPaneId).toMatch(/^[0-9a-f]{32}$/);
      const expected = structuredClone(source);
      expected.windows[0]!.tabs[0]!.root.branch.children[0]!.node.terminal!.uuid =
        restored.transfers[0]!.toPaneId;
      expected.windows[0]!.tabs[0]!.root.branch.children[1]!.node.branch!.children[0]!.node.terminal.uuid =
        restored.transfers[1]!.toPaneId;
      expect(JSON.parse((yield* layouts.get(restored.tabId))!)).toEqual(expected);
      expect(yield* layouts.get("tab-source")).toBe(json);
      const repeated = (yield* layouts.restore("tab-source"))!;
      expect(repeated.tabId).not.toBe(restored.tabId);
      expect(repeated.transfers[0]!.toPaneId).not.toBe(restored.transfers[0]!.toPaneId);
      expect(yield* layouts.get(restored.tabId)).toBe(JSON.stringify(expected));
      expect(yield* layouts.restore("tab-missing")).toBeUndefined();
    }),
  );

  it.effect("restores every thread's tabs under its own thread, with the shown ones shared", () =>
    Effect.gen(function* () {
      const { layouts } = yield* makeLayouts;
      const pane = (uuid: string) => ({ terminal: { uuid, cwd: null } });
      const window = (...uuids: Array<string>) => ({
        activeTabIndex: 0,
        verticalTabsPanelOpen: false,
        tabs: uuids.map((uuid) => ({ root: pane(uuid) })),
      });
      // As Warp saves it: `windows` repeats the shown thread's group
      const source = {
        windows: [window("aa")],
        activeWindowIndex: 0,
        groups: {
          "thread-a": window("aa"),
          "thread-b": { ...window("bb", "cc"), unloaded: true },
        },
        activeGroup: "thread-a",
      };
      yield* layouts.put("tab-source", JSON.stringify(source));
      const restored = (yield* layouts.restore("tab-source"))!;
      expect(restored.transfers.map((pair) => pair.fromPaneId).toSorted()).toEqual([
        "aa",
        "bb",
        "cc",
      ]);
      const to = new Map(restored.transfers.map((pair) => [pair.fromPaneId, pair.toPaneId]));
      expect(JSON.parse((yield* layouts.get(restored.tabId))!)).toEqual({
        windows: [window(to.get("aa")!)],
        activeWindowIndex: 0,
        groups: {
          "thread-a": window(to.get("aa")!),
          "thread-b": { ...window(to.get("bb")!, to.get("cc")!), unloaded: true },
        },
        activeGroup: "thread-a",
      });

      // A shell can't move into another thread's tabs
      for (const value of [
        { ...source, groups: { "thread-a": window("aa"), "thread-b": window("aa") } },
        { ...source, windows: [window("bb")] },
        { ...source, windows: [window("aa", "aa")] },
      ]) {
        yield* layouts.put("tab-source", JSON.stringify(value));
        expect((yield* Effect.flip(layouts.restore("tab-source")))._tag).toBe(
          "WarpLayoutInvalidError",
        );
      }
    }),
  );

  it.effect(
    "rejects malformed, ambiguous, oversized and unknown saved pane trees before copying",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { layouts, layoutsDir } = yield* makeLayouts;
        const pane = { terminal: { uuid: "aa", cwd: null } };
        const wrap = (root: unknown) => ({ windows: [{ activeTabIndex: 0, tabs: [{ root }] }] });
        let deep: unknown = pane;
        for (let i = 0; i < 66; i++)
          deep = { branch: { vertical: true, children: [{ flex: 1, node: deep }] } };
        for (const value of [
          null,
          {},
          [],
          { windows: [{}] },
          wrap({ terminal: { uuid: "../escape" } }),
          wrap({ terminal: { uuid: "aaa" } }),
          wrap({ terminal: { uuid: "AA" } }),
          wrap({ terminal: { uuid: "aa", cwd: 42 } }),
          wrap({ ...pane, branch: { vertical: true, children: [] } }),
          wrap({ branch: { vertical: true, children: [] } }),
          wrap({ branch: { vertical: true, children: [{ flex: -1, node: pane }] } }),
          wrap({
            branch: {
              vertical: true,
              children: [
                { flex: 1, node: pane },
                { flex: 1, node: pane },
              ],
            },
          }),
          wrap({
            branch: {
              vertical: true,
              children: Array.from({ length: 513 }, (_, i) => ({
                flex: 1,
                node: { terminal: { uuid: i.toString(16).padStart(4, "0") } },
              })),
            },
          }),
          wrap(deep),
          { ...wrap(pane), transfers: [{ fromPaneId: "aa", toPaneId: "bb" }] },
          { windows: [], padding: "x".repeat(4 * 1024 * 1024) },
        ]) {
          const json = JSON.stringify(value);
          yield* layouts.put("tab-source", json);
          expect((yield* Effect.flip(layouts.restore("tab-source")))._tag).toBe(
            "WarpLayoutInvalidError",
          );
          expect(yield* layouts.get("tab-source")).toBe(json);
          expect(yield* fs.readDirectory(layoutsDir)).toEqual(["tab-source.json"]);
        }
        yield* fs.writeFileString(path.join(layoutsDir, "tab-source.json"), "{");
        expect((yield* Effect.flip(layouts.restore("tab-source")))._tag).toBe(
          "WarpLayoutInvalidError",
        );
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
      expect(yield* layouts.restore("tab-file")).toBeUndefined();
      expect(yield* layouts.restore("tab-fold")).toBeUndefined();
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
