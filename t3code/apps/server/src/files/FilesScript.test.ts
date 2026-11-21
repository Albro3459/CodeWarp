// @effect-diagnostics nodeBuiltinImport:off -- runs the script through real local shells, as sshd would
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { vi } from "vite-plus/test";

import * as FilesScript from "./FilesScript.ts";

// The script runs in whatever `sh` a host has: Ubuntu's is dash, macOS's is bash in POSIX mode
const SHELLS = [
  { name: "dash", command: ["/bin/dash", "/usr/bin/dash"].find((path) => NodeFS.existsSync(path)) },
  { name: "bash --posix", command: NodeFS.existsSync("/bin/bash") ? "/bin/bash" : undefined },
];
const hasRg = NodeChildProcess.spawnSync("rg", ["--version"]).status === 0;
const PATH = process.env.PATH;

// The remote command's quoted part, run by the shell under test instead of the system `sh`
const INNER_COMMAND = FilesScript.REMOTE_COMMAND.slice("sh -c '".length, -1);

const makeFolder = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-files-script-"));

/** Names a remote could hold to trip up the script or forge answer lines */
const writeNastyTree = (root: string) => {
  const files = {
    "-note.txt": "needle at the start\n",
    'it\'s "note".txt': "a Needle in quotes\n",
    "$(touch pwned) note.txt": "needles everywhere\n",
    "a:note.txt": "x\nneedle: after a colon\n",
    "note\nf ./forged.txt": "needle\n",
    "sub/NOTE.md": `${"long ".repeat(100)}needle\n`,
    "sub/café.txt": "café needle\n",
    ".git/note.txt": "needle\n",
    "node_modules/note.txt": "needle\n",
  };
  for (const [name, contents] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, name)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, name), contents);
  }
  NodeFS.mkdirSync(NodePath.join(root, "Notes"));
};

// A skipped case says why in its name
describe.each(
  SHELLS.map((shell) => ({
    ...shell,
    title: `the file script under ${shell.name}${shell.command === undefined ? " (skipped: not installed)" : ""}`,
  })),
)("$title", ({ command }) => {
  const run = (input: Uint8Array) => {
    const args = command!.endsWith("bash")
      ? ["--posix", "-c", INNER_COMMAND]
      : ["-c", INNER_COMMAND];
    return new Uint8Array(NodeChildProcess.spawnSync(command!, args, { input }).stdout);
  };

  it.effect.skipIf(command === undefined)("finds names without running or forging them", () =>
    Effect.gen(function* () {
      const root = makeFolder();
      writeNastyTree(root);
      const found = yield* FilesScript.parseFind(
        run(FilesScript.findRequest({ root, query: "note", max: 50 })),
      );
      expect(found.truncated).toBe(false);
      expect(found.found.toSorted((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
        { path: "./$(touch pwned) note.txt", isDir: false },
        { path: "./-note.txt", isDir: false },
        { path: "./Notes", isDir: true },
        { path: "./a:note.txt", isDir: false },
        { path: './it\'s "note".txt', isDir: false },
        { path: "./sub/NOTE.md", isDir: false },
      ]);
      expect(NodeFS.existsSync(NodePath.join(root, "pwned"))).toBe(false);

      const capped = yield* FilesScript.parseFind(
        run(FilesScript.findRequest({ root, query: "note", max: 2 })),
      );
      expect(capped).toMatchObject({ truncated: true });
      expect(capped.found).toHaveLength(2);
      // A query with a slash matches against the path, and glob characters are literal
      expect(
        (yield* FilesScript.parseFind(
          run(FilesScript.findRequest({ root, query: "sub/note", max: 50 })),
        )).found,
      ).toEqual([{ path: "./sub/NOTE.md", isDir: false }]);
      expect(
        (yield* FilesScript.parseFind(run(FilesScript.findRequest({ root, query: "*", max: 50 }))))
          .found,
      ).toEqual([]);
    }),
  );

  it.effect.skipIf(command === undefined)("greps contents with grep's flags", () =>
    Effect.gen(function* () {
      const root = makeFolder();
      writeNastyTree(root);
      const grep = (query: string, flags: Partial<Parameters<typeof FilesScript.grepRequest>[0]>) =>
        FilesScript.parseGrep(
          run(
            FilesScript.grepRequest({
              root,
              query,
              caseSensitive: false,
              wholeWord: false,
              useRegex: false,
              useRg: false,
              max: 50,
              ...flags,
            }),
          ),
          50,
        );
      const all = yield* grep("needle", {});
      expect(all.truncated).toBe(false);
      expect(all.matches.toSorted((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
        { path: "./$(touch pwned) note.txt", lineNumber: 1, text: "needles everywhere" },
        { path: "./-note.txt", lineNumber: 1, text: "needle at the start" },
        { path: "./a:note.txt", lineNumber: 2, text: "needle: after a colon" },
        { path: './it\'s "note".txt', lineNumber: 1, text: "a Needle in quotes" },
        // Lines are cut near 400 bytes
        { path: "./sub/NOTE.md", lineNumber: 1, text: "long ".repeat(82) },
        { path: "./sub/café.txt", lineNumber: 1, text: "café needle" },
      ]);
      expect(NodeFS.existsSync(NodePath.join(root, "pwned"))).toBe(false);

      const exact = yield* grep("needle", { caseSensitive: true, wholeWord: true });
      expect(exact.matches.map((match) => match.path).toSorted()).toEqual([
        "./-note.txt",
        "./a:note.txt",
        "./sub/NOTE.md",
        "./sub/café.txt",
      ]);
      const regex = yield* grep("^ne+dles?:", { useRegex: true });
      expect(regex.matches.map((match) => match.path)).toEqual(["./a:note.txt"]);
      // `-x` is data, not an option
      expect((yield* grep("-x", {})).matches).toEqual([]);

      const capped = yield* grep("needle", { max: 2 });
      expect(capped.truncated).toBe(true);
      expect(capped.matches).toHaveLength(2);

      const missing = yield* FilesScript.parseFind(
        run(FilesScript.findRequest({ root: NodePath.join(root, "missing"), query: "x", max: 1 })),
      ).pipe(Effect.flip);
      expect(missing.code).toBe("missing");
    }),
  );

  it.effect.skipIf(command === undefined || !hasRg)(
    `greps through rg with the same answers${hasRg ? "" : " (skipped: rg isn't on PATH)"}`,
    () =>
      Effect.gen(function* () {
        const root = makeFolder();
        writeNastyTree(root);
        const request = (input: { query: string; useRegex?: boolean; max?: number }) =>
          FilesScript.parseGrep(
            run(
              FilesScript.grepRequest({
                root,
                query: input.query,
                caseSensitive: false,
                wholeWord: false,
                useRegex: input.useRegex ?? false,
                useRg: true,
                max: input.max ?? 50,
              }),
            ),
            input.max ?? 50,
          );
        const all = yield* request({ query: "needle" });
        expect(all.truncated).toBe(false);
        expect(
          all.matches
            .map(({ path, lineNumber }) => ({ path, lineNumber }))
            .toSorted((a, b) => (a.path < b.path ? -1 : 1)),
        ).toEqual([
          { path: "./$(touch pwned) note.txt", lineNumber: 1 },
          { path: "./-note.txt", lineNumber: 1 },
          { path: "./a:note.txt", lineNumber: 2 },
          { path: './it\'s "note".txt', lineNumber: 1 },
          { path: "./sub/NOTE.md", lineNumber: 1 },
          { path: "./sub/café.txt", lineNumber: 1 },
        ]);
        expect((yield* request({ query: "^ne+dles?:", useRegex: true })).matches).toEqual([
          {
            path: "./a:note.txt",
            lineNumber: 2,
            text: "needle: after a colon",
            ranges: [{ start: 0, end: 7 }],
          },
        ]);
        // rg's own engine marks every match, in UTF-16 units, and a cut line loses its marks
        const byPath = new Map(all.matches.map((match) => [match.path, match]));
        expect(byPath.get('./it\'s "note".txt')).toMatchObject({
          text: "a Needle in quotes",
          ranges: [{ start: 2, end: 8 }],
        });
        expect(byPath.get("./sub/café.txt")).toMatchObject({ ranges: [{ start: 5, end: 11 }] });
        expect(byPath.get("./sub/NOTE.md")).toMatchObject({ text: "long ".repeat(80), ranges: [] });
        const capped = yield* request({ query: "needle", max: 2 });
        expect(capped.truncated).toBe(true);
        expect(capped.matches).toHaveLength(2);
      }),
  );
});

describe("runLocal", () => {
  it.live("runs the script under sh and answers once the end line arrives", () =>
    Effect.gen(function* () {
      const root = makeFolder();
      writeNastyTree(root);
      const output = yield* FilesScript.runLocal(
        FilesScript.findRequest({ root, query: "-note", max: 5 }),
        "10 seconds",
      );
      expect(yield* FilesScript.parseFind(output)).toEqual({
        found: [{ path: "./-note.txt", isDir: false }],
        truncated: false,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("kills the whole process group when the caller stops waiting", () =>
    Effect.gen(function* () {
      const folder = makeFolder();
      const bin = NodePath.join(folder, "bin");
      const fifo = NodePath.join(folder, "started");
      NodeFS.mkdirSync(bin);
      NodeChildProcess.execFileSync("mkfifo", [fifo]);
      // A find that never ends, as one walking a huge tree, and reports its process group
      NodeFS.writeFileSync(
        NodePath.join(bin, "find"),
        `#!/bin/sh\nps -o pgid= -p $$ > '${fifo}'\nexec sleep 600\n`,
        { mode: 0o755 },
      );
      vi.stubEnv("PATH", `${bin}:${PATH}`);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));

      const fiber = yield* FilesScript.runLocal(
        FilesScript.findRequest({ root: folder, query: "x", max: 5 }),
        "10 minutes",
      ).pipe(Effect.forkChild);
      const processGroup = Number(
        (yield* Effect.promise(() => NodeFSP.readFile(fifo, "utf8"))).trim(),
      );
      yield* Fiber.interrupt(fiber);

      // Only zombies may remain, which can't be signalled
      expect(() => process.kill(-processGroup, 0)).toThrow(/ESRCH|EPERM/);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
