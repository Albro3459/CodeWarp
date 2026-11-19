import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as WarpBlocks from "./WarpBlocks.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 0, 31);
const PANE_A = "0123456789abcdef0123456789abcdef";
const PANE_B = "fedcba9876543210fedcba9876543210";
const PANE_C = "00000000000000000000000000000000";

const makeBlocks = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warp-blocks-" });
  const stateDir = path.join(root, "state");
  const blocks = yield* WarpBlocks.make.pipe(
    Effect.provideService(ServerConfig.ServerConfig, { ...config, stateDir }),
  );
  const parsed = (paneIds: ReadonlyArray<string>) =>
    blocks.get(paneIds).pipe(Effect.map((json) => JSON.parse(json) as Record<string, unknown[]>));
  return { blocks, parsed, blocksDir: path.join(stateDir, "warp", "blocks") };
});

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-warp-blocks-state-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("WarpBlocks", (it) => {
  it.effect("returns each pane's blocks oldest first, leaving out panes with none", () =>
    Effect.gen(function* () {
      const { blocks, parsed } = yield* makeBlocks;
      expect(yield* blocks.get([PANE_A])).toBe("{}");

      yield* blocks.add(PANE_A, '{"n":1}');
      yield* blocks.add(PANE_B, '{"n":"b"}');
      // Whitespace with newlines, as another client could send it
      yield* blocks.add(PANE_A, '{\n"n": 2,\n"s": "a\\nb"\n}');
      expect(yield* parsed([PANE_A, PANE_B, PANE_C, PANE_A])).toEqual({
        [PANE_A]: [{ n: 1 }, { n: 2, s: "a\nb" }],
        [PANE_B]: [{ n: "b" }],
      });
      expect(yield* parsed([PANE_C])).toEqual({});

      // Archive and delete. An id the daemon allows but the store doesn't is skipped
      yield* blocks.remove([PANE_A, "abc", "../../outside", PANE_C]);
      expect(yield* parsed([PANE_A, PANE_B])).toEqual({ [PANE_B]: [{ n: "b" }] });
      // The block Warp posts when the shell exits arrives after the remove
      yield* blocks.add(PANE_A, '{"n":3}');
      yield* TestClock.adjust("4 minutes");
      yield* blocks.add(PANE_A, '{"n":4}');
      expect(yield* parsed([PANE_A])).toEqual({});
      yield* TestClock.adjust("1 minute");
      yield* blocks.add(PANE_A, '{"n":5}');
      expect(yield* parsed([PANE_A])).toEqual({ [PANE_A]: [{ n: 5 }] });
    }),
  );

  it.effect("gives a restored layout's panes the blocks of the panes they replace", () =>
    Effect.gen(function* () {
      const { blocks, parsed } = yield* makeBlocks;
      // Nothing stored yet
      yield* blocks.copy([{ fromPaneId: PANE_A, toPaneId: PANE_B }]);

      yield* blocks.add(PANE_A, '{"n":1}');
      yield* blocks.add(PANE_A, '{"n":2}');
      yield* blocks.copy([
        { fromPaneId: PANE_A, toPaneId: PANE_B },
        { fromPaneId: PANE_C, toPaneId: PANE_C.replaceAll("0", "1") },
        { fromPaneId: PANE_A, toPaneId: "../../outside" },
      ]);
      expect(yield* parsed([PANE_A, PANE_B, PANE_C.replaceAll("0", "1")])).toEqual({
        [PANE_A]: [{ n: 1 }, { n: 2 }],
        [PANE_B]: [{ n: 1 }, { n: 2 }],
      });
    }),
  );

  it.effect("keeps the newest 100 blocks and at most 8 MiB per pane", () =>
    Effect.gen(function* () {
      const { blocks, parsed } = yield* makeBlocks;
      for (let n = 1; n <= 103; n++) yield* blocks.add(PANE_A, `{"n":${n}}`);
      const kept = (yield* parsed([PANE_A]))[PANE_A]!;
      expect(kept).toHaveLength(100);
      expect(kept[0]).toEqual({ n: 4 });
      expect(kept[99]).toEqual({ n: 103 });

      // Two 3 MiB blocks fit with the small ones, and a third drops the oldest until it fits
      const big = (n: number) => `{"n":${n},"s":"${"x".repeat(3 * 1024 * 1024)}"}`;
      yield* blocks.add(PANE_A, big(201));
      yield* blocks.add(PANE_A, big(202));
      expect((yield* parsed([PANE_A]))[PANE_A]![0]).toEqual({ n: 6 });
      yield* blocks.add(PANE_A, big(203));
      expect((yield* parsed([PANE_A]))[PANE_A]!.map((block) => (block as { n: number }).n)).toEqual(
        [202, 203],
      );

      // A block of exactly 8 MiB is kept alone
      const largest = `"${"y".repeat(8 * 1024 * 1024 - 2)}"`;
      yield* blocks.add(PANE_A, largest);
      expect(yield* blocks.get([PANE_A])).toBe(`{"${PANE_A}":[${largest}]}`);
    }),
  );

  it.effect("keeps every block of four added at once to one pane", () =>
    Effect.gen(function* () {
      const { blocks, parsed } = yield* makeBlocks;
      yield* Effect.forEach([1, 2, 3, 4], (n) => blocks.add(PANE_A, `{"n":${n}}`), {
        concurrency: "unbounded",
      });
      const kept = (yield* parsed([PANE_A]))[PANE_A]!.map((block) => (block as { n: number }).n);
      expect(kept.toSorted()).toEqual([1, 2, 3, 4]);
    }),
  );

  it.effect("refuses bad pane ids, bad JSON and too many panes before touching the disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { blocks, blocksDir } = yield* makeBlocks;
      for (const paneId of [
        "",
        "..",
        "../../outside",
        `${PANE_A}/../x`,
        PANE_A.toUpperCase(),
        PANE_A.slice(1),
        `${PANE_A}0`,
        `${PANE_A.slice(1)}g`,
        `${PANE_A}.jsonl`,
      ]) {
        expect((yield* Effect.flip(blocks.add(paneId, "{}")))._tag).toBe("WarpBlocksInvalidError");
        expect((yield* Effect.flip(blocks.get([PANE_B, paneId])))._tag).toBe(
          "WarpBlocksInvalidError",
        );
      }
      expect((yield* Effect.flip(blocks.add(PANE_A, "{")))._tag).toBe("WarpBlocksInvalidError");
      expect((yield* Effect.flip(blocks.get(Array.from({ length: 101 }, () => PANE_A))))._tag).toBe(
        "WarpBlocksInvalidError",
      );
      yield* blocks.remove([PANE_A]);
      expect(yield* fs.exists(blocksDir)).toBe(false);
      expect(yield* blocks.get(Array.from({ length: 100 }, () => PANE_A))).toBe("{}");
    }),
  );

  it.effect("prunes panes untouched for 30 days once per start", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { blocks, blocksDir } = yield* makeBlocks;
      yield* fs.makeDirectory(blocksDir, { recursive: true });
      const touch = (name: string, ms: number) =>
        fs.utimes(path.join(blocksDir, name), ms / 1000, ms / 1000);
      for (const name of [`${PANE_A}.jsonl`, `${PANE_B}.jsonl`, `${PANE_C}.jsonl.abc.tmp`]) {
        yield* fs.writeFileString(path.join(blocksDir, name), "{}");
      }
      yield* touch(`${PANE_A}.jsonl`, NOW - 30 * DAY_MS - 1);
      yield* touch(`${PANE_B}.jsonl`, NOW - 30 * DAY_MS);
      yield* touch(`${PANE_C}.jsonl.abc.tmp`, NOW - 31 * DAY_MS);
      yield* TestClock.setTime(NOW);

      expect(yield* blocks.get([PANE_A, PANE_B])).toBe(`{"${PANE_B}":[{}]}`);
      expect(yield* fs.readDirectory(blocksDir)).toEqual([`${PANE_B}.jsonl`]);

      // Only once per start
      yield* TestClock.adjust("1 millis");
      yield* blocks.add(PANE_C, "{}");
      expect(yield* blocks.get([PANE_B])).toBe(`{"${PANE_B}":[{}]}`);
    }),
  );

  it.effect("never follows a symlink out of the blocks folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { blocks, blocksDir } = yield* makeBlocks;
      const outsideDir = path.join(path.dirname(blocksDir), "outside");
      yield* fs.makeDirectory(outsideDir, { recursive: true });
      const secret = path.join(outsideDir, "secret");
      yield* fs.writeFileString(secret, '{"secret":true}');
      yield* fs.makeDirectory(blocksDir, { recursive: true });
      yield* fs.symlink(secret, path.join(blocksDir, `${PANE_A}.jsonl`));

      expect(yield* blocks.get([PANE_A])).toBe("{}");
      yield* blocks.add(PANE_A, "{}");
      expect(yield* blocks.get([PANE_A])).toBe(`{"${PANE_A}":[{}]}`);
      expect(yield* fs.readFileString(secret)).toBe('{"secret":true}');

      yield* fs.remove(blocksDir, { recursive: true });
      yield* fs.symlink(outsideDir, blocksDir);
      yield* fs.writeFileString(path.join(outsideDir, `${PANE_B}.jsonl`), '{"secret":true}');
      expect(yield* blocks.get([PANE_B])).toBe("{}");
      expect((yield* Effect.flip(blocks.add(PANE_B, "{}")))._tag).toBe("PlatformError");
      expect(yield* fs.readFileString(path.join(outsideDir, `${PANE_B}.jsonl`))).toBe(
        '{"secret":true}',
      );
    }),
  );
});
