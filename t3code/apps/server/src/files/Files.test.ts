// oxlint-disable effecttsgo/node-builtin-import -- checks which search tool this machine has
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as WarpSettings from "../warp/WarpSettings.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as Files from "./Files.ts";
import * as SshHosts from "./SshHosts.ts";

const WORKSPACE_PREFIX = "t3-files-workspace-";
// Without rg, grep finds regex matches but can't say where they are in the line
const hasRg = NodeChildProcess.spawnSync("rg", ["--version"]).status === 0;
const READ: ReadonlyArray<AuthEnvironmentScope> = [AuthFilesystemReadScope];
const WRITE: ReadonlyArray<AuthEnvironmentScope> = [
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
];
const TERMINAL: ReadonlyArray<AuthEnvironmentScope> = [...WRITE, AuthTerminalOperateScope];

// Folders made with the workspace prefix stand in for registered projects
const layerKnownWorkspacesTest = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
  contains: (realPath) => Effect.succeed(realPath.includes(WORKSPACE_PREFIX)),
});

// Warp's store writes only over the text the editor read, and checks the TOML
const layerWarpSettingsTest = Layer.effect(
  WarpSettings.WarpSettings,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return WarpSettings.WarpSettings.of({
      connect: Effect.die("unused"),
      writeFile: (edit) =>
        Effect.gen(function* () {
          const current = yield* fileSystem.readFileString(edit.path);
          if (current !== edit.expected) return { status: "conflict", current } as const;
          if (edit.contents.includes("=")) {
            yield* fileSystem.writeFileString(edit.path, edit.contents);
            return { status: "saved" } as const;
          }
          return { status: "invalid", message: "Expected `=` on line 1" } as const;
        }).pipe(Effect.orDie),
    });
  }),
);

const layerWorkspaceEntries = WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer));

const layerTest = Files.layer.pipe(
  Layer.provideMerge(layerWorkspaceEntries),
  Layer.provide(SshHosts.layer),
  Layer.provide(
    WorkspaceFileSystem.layer.pipe(
      Layer.provide(layerKnownWorkspacesTest),
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(layerWorkspaceEntries),
    ),
  ),
  Layer.provide(layerWarpSettingsTest),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-files-test-" }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeFolder = (prefix: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped({ prefix }));
  });

const write = (filePath: string, contents: string | Uint8Array) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
    yield* typeof contents === "string"
      ? fileSystem.writeFileString(filePath, contents)
      : fileSystem.writeFile(filePath, contents);
  });

const local = (path: string) => ({ host: "local" as const, path });

it.layer(layerTest, { excludeTestServices: true })("Files", (it) => {
  describe("read and write", () => {
    it.effect("needs terminal access to save anywhere a workspace save couldn't reach", () =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* makeFolder(WORKSPACE_PREFIX);
        const outside = yield* makeFolder("t3-files-outside-");
        yield* write(path.join(workspace, "a.txt"), "inside");
        yield* write(path.join(workspace, ".git/config"), "[core]");
        yield* write(path.join(outside, "b.txt"), "outside");
        yield* fileSystem.symlink(path.join(outside, "b.txt"), path.join(workspace, "link.txt"));

        const table = [
          { file: path.join(workspace, "a.txt"), needs: WRITE },
          { file: path.join(outside, "b.txt"), needs: TERMINAL },
          // A link inside the workspace saves to wherever it points
          { file: path.join(workspace, "link.txt"), needs: TERMINAL },
          { file: path.join(workspace, ".git/config"), needs: TERMINAL },
        ];
        for (const { file, needs } of table) {
          for (const scopes of [READ, WRITE, TERMINAL]) {
            const allowed = needs.every((scope) => scopes.includes(scope));
            const read = yield* files.read({ ref: local(file) }, scopes);
            expect([file, scopes, read.writable]).toEqual([file, scopes, allowed]);
            const written = yield* files
              .write(
                { ref: local(file), contents: read.contents, expectedVersion: read.version },
                scopes,
              )
              .pipe(Effect.result);
            expect([file, scopes, written._tag]).toEqual([
              file,
              scopes,
              allowed ? "Success" : "Failure",
            ]);
            if (written._tag === "Failure") {
              expect(written.failure).toMatchObject({
                _tag: "EnvironmentAuthorizationError",
                requiredPermission: needs.find((scope) => !scopes.includes(scope)),
              });
            }
          }
        }
      }),
    );

    it.effect("saves only over the version it read, and answers a conflict with the file", () =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* makeFolder("t3-files-outside-");
        const file = path.join(folder, "notes.md");
        yield* write(file, "one");
        const first = yield* files.read({ ref: local(file) }, TERMINAL);
        expect(first).toMatchObject({ contents: "one", byteLength: 3, truncated: false });

        yield* write(file, "changed elsewhere");
        const conflict = yield* files
          .write({ ref: local(file), contents: "two", expectedVersion: first.version }, TERMINAL)
          .pipe(Effect.flip);
        const current = yield* files.read({ ref: local(file) }, TERMINAL);
        expect(conflict).toMatchObject({
          _tag: "FilesError",
          reason: "conflict",
          current: "changed elsewhere",
          version: current.version,
        });
        expect(yield* fileSystem.readFileString(file)).toBe("changed elsewhere");
        // A caller that can save but not read gets the version alone
        expect(
          yield* files
            .write({ ref: local(file), contents: "two", expectedVersion: first.version }, [
              AuthFilesystemWriteScope,
              AuthTerminalOperateScope,
            ])
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "conflict", current: null, version: current.version });

        // Saves chain on the version each one returns
        const second = yield* files.write(
          { ref: local(file), contents: "two", expectedVersion: current.version },
          TERMINAL,
        );
        const third = yield* files.write(
          { ref: local(file), contents: "three", expectedVersion: second.version },
          TERMINAL,
        );
        expect(third.version).toBe((yield* files.read({ ref: local(file) }, TERMINAL)).version);
        expect(yield* fileSystem.readFileString(file)).toBe("three");

        // The editor never sees the BOM, and a save keeps it
        yield* write(file, "﻿bom");
        const bom = yield* files.read({ ref: local(file) }, TERMINAL);
        expect(bom.contents).toBe("bom");
        yield* files.write(
          { ref: local(file), contents: "kept", expectedVersion: bom.version },
          TERMINAL,
        );
        expect(Array.from((yield* fileSystem.readFile(file)).subarray(0, 3))).toEqual([
          0xef, 0xbb, 0xbf,
        ]);

        // Past the text cap a read is partial, so it can't stand in for the file
        const large = path.join(folder, "large.log");
        yield* write(large, "x".repeat(1024 * 1024 + 10));
        const partial = yield* files.read({ ref: local(large) }, TERMINAL);
        expect(partial).toMatchObject({
          truncated: true,
          byteLength: 1024 * 1024 + 10,
          writable: false,
        });
        expect(
          yield* files
            .write({ ref: local(large), contents: "x", expectedVersion: partial.version }, TERMINAL)
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "too-large" });
        expect(
          yield* files
            .write({ ref: local(large), contents: "x", expectedVersion: "stale" }, TERMINAL)
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "conflict", current: null, version: partial.version });

        yield* write(path.join(folder, "image.bin"), new Uint8Array([1, 0, 2]));
        for (const [target, reason] of [
          ["missing.txt", "missing"],
          ["image.bin", "binary"],
          [".", "not-file"],
        ] as const) {
          expect(
            yield* files
              .read({ ref: local(path.join(folder, target)) }, TERMINAL)
              .pipe(Effect.flip),
          ).toMatchObject({ reason });
        }
        expect(
          yield* files
            .write(
              { ref: local(path.join(folder, "missing.txt")), contents: "", expectedVersion: "v" },
              TERMINAL,
            )
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "missing" });
        expect(yield* fileSystem.exists(path.join(folder, "missing.txt"))).toBe(false);
      }),
    );

    it.effect("saves Warp's settings through Warp, with the settings scope", () =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const settings = WarpSettings.settingsFilePath(path, config.stateDir, "settings.toml");
        yield* write(settings, "font_size = 13");
        const ref = local(yield* fileSystem.realPath(settings));
        const SETTINGS = [...TERMINAL, AuthSettingsWriteScope];

        expect((yield* files.read({ ref }, TERMINAL)).writable).toBe(false);
        const read = yield* files.read({ ref }, SETTINGS);
        expect(read.writable).toBe(true);
        expect(
          yield* files
            .write({ ref, contents: "font_size = 14", expectedVersion: read.version }, TERMINAL)
            .pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });

        const saved = yield* files.write(
          { ref, contents: "font_size = 14", expectedVersion: read.version },
          SETTINGS,
        );
        expect(yield* fileSystem.readFileString(settings)).toBe("font_size = 14");
        expect(saved.version).toBe((yield* files.read({ ref }, SETTINGS)).version);
        expect(
          yield* files
            .write({ ref, contents: "font_size", expectedVersion: saved.version }, SETTINGS)
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "invalid", detail: "Expected `=` on line 1" });
        expect(
          yield* files
            .write({ ref, contents: "font_size = 15", expectedVersion: read.version }, SETTINGS)
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "conflict", current: "font_size = 14" });
      }),
    );
  });

  describe("list and stat", () => {
    it.effect("lists folders one level, each on its own", () =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* makeFolder(WORKSPACE_PREFIX);
        const outside = yield* makeFolder("t3-files-outside-");
        yield* write(path.join(workspace, "src/index.ts"), "");
        yield* write(path.join(outside, "shared/readme.md"), "");
        yield* fileSystem.symlink(path.join(outside, "shared"), path.join(workspace, "shared"));

        const listed = yield* files.list(
          { host: "local", paths: [workspace, outside, path.join(workspace, "missing")] },
          WRITE,
        );
        expect(listed.folders).toEqual([
          {
            _tag: "listed",
            path: workspace,
            entries: expect.arrayContaining([
              { name: "src", kind: "directory" },
              { name: "shared", kind: "directory", symlink: true },
            ]),
            truncated: false,
            writable: true,
          },
          {
            _tag: "listed",
            path: outside,
            entries: [{ name: "shared", kind: "directory" }],
            truncated: false,
            writable: false,
          },
          { _tag: "failed", path: path.join(workspace, "missing"), reason: "missing" },
        ]);
        // The root keeps its symlinked folders, like macOS's /tmp, and builds no index
        const [root] = (yield* files.list({ host: "local", paths: ["/"] }, WRITE)).folders;
        expect(root).toMatchObject({
          _tag: "listed",
          path: "/",
          truncated: false,
          writable: false,
        });
        expect(root?._tag === "listed" && root.entries).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "tmp", kind: "directory" }),
            { name: "usr", kind: "directory" },
          ]),
        );
        expect(
          yield* files.stat({
            host: "local",
            paths: [path.join(workspace, "src/index.ts"), path.join(workspace, "shared"), "/nope"],
          }),
        ).toEqual({ kinds: ["file", "directory", "missing"] });
        expect(
          yield* files
            .list({ host: "ssh-0123456789abcdef", paths: ["/"] }, TERMINAL)
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "host-ended" });
      }),
    );

    it.effect("refuses T3's own databases and secrets in every operation", () =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const database = path.join(config.stateDir, "statev2.sqlite");
        const secret = path.join(config.secretsDir, "token");
        yield* write(database, "token in the database");
        yield* write(secret, "token in the secret");
        yield* write(path.join(config.stateDir, "notes.txt"), "token in notes");

        for (const file of [database, secret]) {
          expect(yield* files.read({ ref: local(file) }, TERMINAL).pipe(Effect.flip)).toMatchObject(
            { reason: "denied" },
          );
          expect(
            yield* files
              .write({ ref: local(file), contents: "", expectedVersion: "v" }, TERMINAL)
              .pipe(Effect.flip),
          ).toMatchObject({ reason: "denied" });
        }
        expect(yield* files.stat({ host: "local", paths: [database, secret] })).toEqual({
          kinds: ["missing", "missing"],
        });
        const [state, secrets] = (yield* files.list(
          { host: "local", paths: [config.stateDir, config.secretsDir] },
          TERMINAL,
        )).folders;
        expect(state?._tag === "listed" && state.entries.map((entry) => entry.name)).toEqual(
          expect.not.arrayContaining(["statev2.sqlite", "secrets"]),
        );
        expect(secrets).toMatchObject({ _tag: "failed", reason: "denied" });

        expect(
          yield* files
            .searchNames({ host: "local", root: config.secretsDir, query: "token", limit: 10 })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "denied" });
        // A search from above them drops their hits
        expect(
          (yield* files.searchNames({
            host: "local",
            root: config.stateDir,
            query: "o",
            limit: 50,
          })).matches.map((match) => path.basename(match.path)),
        ).toEqual(expect.not.arrayContaining(["statev2.sqlite", "token"]));
        expect(
          (yield* files.searchContents({
            host: "local",
            root: config.stateDir,
            query: "token",
            limit: 50,
            caseSensitive: true,
            wholeWord: false,
            useRegex: false,
          })).matches.map((match) => match.path),
        ).toEqual([path.join(config.stateDir, "notes.txt")]);
      }),
    );
  });

  describe("search", () => {
    it.effect("searches any folder by name and by content, with match ranges", () =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        const path = yield* Path.Path;
        const folder = yield* makeFolder("t3-files-outside-");
        yield* write(path.join(folder, "docs/Readme.md"), "Hello there\nsay hello, hello\n");
        yield* write(path.join(folder, "src/readme-tools.ts"), "const helloWorld = 1;\n");
        yield* write(path.join(folder, "node_modules/readme.md"), "hello\n");

        const names = yield* files.searchNames({
          host: "local",
          root: folder,
          query: "readme",
          limit: 10,
        });
        expect(names).toEqual({
          matches: expect.arrayContaining([
            { path: path.join(folder, "docs/Readme.md"), kind: "file" },
            { path: path.join(folder, "src/readme-tools.ts"), kind: "file" },
          ]),
          truncated: false,
        });
        expect(names.matches).toHaveLength(2);

        const contents = (input: { query: string; wholeWord?: boolean; useRegex?: boolean }) =>
          files.searchContents({
            host: "local",
            root: folder,
            query: input.query,
            limit: 50,
            caseSensitive: false,
            wholeWord: input.wholeWord ?? false,
            useRegex: input.useRegex ?? false,
          });
        const hello = yield* contents({ query: "hello" });
        expect(
          hello.matches.toSorted(
            (a, b) => a.path.localeCompare(b.path) || a.lineNumber - b.lineNumber,
          ),
        ).toEqual([
          {
            path: path.join(folder, "docs/Readme.md"),
            lineNumber: 1,
            lineContent: "Hello there",
            matchRanges: [{ start: 0, end: 5 }],
          },
          {
            path: path.join(folder, "docs/Readme.md"),
            lineNumber: 2,
            lineContent: "say hello, hello",
            matchRanges: [
              { start: 4, end: 9 },
              { start: 11, end: 16 },
            ],
          },
          {
            path: path.join(folder, "src/readme-tools.ts"),
            lineNumber: 1,
            lineContent: "const helloWorld = 1;",
            matchRanges: [{ start: 6, end: 11 }],
          },
        ]);
        expect(
          (yield* contents({ query: "hello", wholeWord: true })).matches.map(
            (match) => match.lineNumber,
          ),
        ).toEqual([1, 2]);
        expect(
          (yield* contents({ query: "hel+o,", useRegex: true })).matches.map(
            (match) => match.matchRanges,
          ),
        ).toEqual([hasRg ? [{ start: 4, end: 10 }] : []]);
        const fallback = yield* contents({ query: "(hello", useRegex: true });
        expect(fallback.regexFallbackError).toBeDefined();
        expect(fallback.matches).toEqual([]);
        // A newline would shift the script's values, so nothing can match it
        expect(
          yield* files.searchNames({ host: "local", root: folder, query: "md\nx", limit: 10 }),
        ).toEqual({ matches: [], truncated: false });
      }),
    );

    it.effect("never runs a user's regex in JavaScript, where it can backtrack for hours", () =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        const path = yield* Path.Path;
        const folder = yield* makeFolder("t3-files-outside-");
        // Every start in the run of `a`s fails only after trying each way to split it
        yield* write(path.join(folder, "slow.txt"), `${"a".repeat(40)} c ab\n`);
        const result = yield* files.searchContents({
          host: "local",
          root: folder,
          query: "(a+)+b",
          limit: 10,
          caseSensitive: true,
          wholeWord: false,
          useRegex: true,
        });
        expect(result.matches).toEqual([
          {
            path: path.join(folder, "slow.txt"),
            lineNumber: 1,
            lineContent: `${"a".repeat(40)} c ab`,
            matchRanges: hasRg ? [{ start: 43, end: 45 }] : [],
          },
        ]);
      }),
    );

    it.effect(
      "answers from the thread's project index even when cold, and from the script when a subfolder's hits fall past its cap",
      () =>
        Effect.gen(function* () {
          const files = yield* Files.Files;
          const path = yield* Path.Path;
          const workspace = yield* makeFolder(WORKSPACE_PREFIX);
          yield* write(path.join(workspace, ".gitignore"), "ignored-note.txt\n");
          yield* write(path.join(workspace, "ignored-note.txt"), "note");
          for (let index = 0; index < 250; index++) {
            yield* write(path.join(workspace, `note-${index}.txt`), "note");
          }
          yield* write(path.join(workspace, "deep/sub/note-a.md"), "note");
          yield* write(path.join(workspace, "deep/sub/note-b.md"), "note");

          // Only the index leaves out what Git ignores
          const names = yield* files.searchNames({
            host: "local",
            root: workspace,
            query: "ignored-note",
            limit: 10,
            workspaceRoot: workspace,
          });
          expect(names.matches).toEqual([]);
          const contents = yield* files.searchContents({
            host: "local",
            root: workspace,
            query: "note",
            limit: 500,
            caseSensitive: false,
            wholeWord: false,
            useRegex: false,
            workspaceRoot: workspace,
          });
          expect(contents.matches).toHaveLength(252);
          expect(contents.matches.map((match) => path.basename(match.path))).not.toContain(
            "ignored-note.txt",
          );

          const sub = yield* files.searchNames({
            host: "local",
            root: path.join(workspace, "deep/sub"),
            query: "note",
            limit: 10,
            workspaceRoot: workspace,
          });
          expect(sub.matches.map((match) => path.basename(match.path)).toSorted()).toEqual([
            "note-a.md",
            "note-b.md",
          ]);
          expect(sub.truncated).toBe(false);
        }),
    );
  });
});
