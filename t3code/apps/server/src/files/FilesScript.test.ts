// oxlint-disable effecttsgo/node-builtin-import -- runs the script through real local shells, as sshd would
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

  it.effect.skipIf(command === undefined)(
    "limits preview folders by identity against home and its ancestors",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.realpathSync(makeFolder());
        const home = NodePath.join(root, "Home");
        const site = NodePath.join(home, "site");
        NodeFS.mkdirSync(site, { recursive: true });
        const alias = NodePath.join(home, "www");
        const ancestorAlias = NodePath.join(home, "parent");
        NodeFS.symlinkSync(home, alias);
        NodeFS.symlinkSync(root, ancestorAlias);
        const previewFolder = (folder: string, hostHome = home) =>
          FilesScript.parsePreviewFolder(run(FilesScript.previewFolderRequest(folder, hostHome)));
        for (const folder of [home, root, "/", alias, ancestorAlias]) {
          expect(yield* previewFolder(folder)).toBeNull();
        }
        expect(yield* previewFolder(site)).toBe(site);
        const siteAlias = NodePath.join(home, "linked-site");
        NodeFS.symlinkSync(site, siteAlias);
        expect(yield* previewFolder(siteAlias)).toBe(site);
        const otherCase = NodePath.join(root, "HOME");
        if (NodeFS.existsSync(otherCase)) {
          expect(yield* previewFolder(otherCase)).toBeNull();
          expect(yield* previewFolder(home, otherCase)).toBeNull();
        }
        const missing = yield* previewFolder(NodePath.join(root, "missing")).pipe(Effect.flip);
        expect(missing.code).toBe("missing");
      }),
  );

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
      // Under LC_ALL=C a bracket would hold é's bytes one by one, and à shares the first
      NodeFS.writeFileSync(NodePath.join(root, "à.txt"), "");
      const accented = (query: string) =>
        FilesScript.parseFind(run(FilesScript.findRequest({ root, query, max: 50 })));
      expect((yield* accented("é")).found).toEqual([{ path: "./sub/café.txt", isDir: false }]);
      expect((yield* accented("à")).found).toEqual([{ path: "./à.txt", isDir: false }]);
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

const findShell = (name: string) =>
  [`/bin/${name}`, `/usr/bin/${name}`, `/opt/homebrew/bin/${name}`].find((path) =>
    NodeFS.existsSync(path),
  );
const busybox = NodeChildProcess.spawnSync("/bin/sh", ["-c", "command -v busybox"], {
  encoding: "utf8",
}).stdout.trim();

// sshd hands the remote command to the user's login shell, which hands it to the host's `sh`
const LOGIN_SHELLS = ["bash", "zsh", "dash", "ksh", "csh", "tcsh"].map((name) => ({
  name,
  command: findShell(name),
}));
const SH_VARIANTS = [
  { name: "dash", target: findShell("dash"), posix: false },
  { name: "bash --posix", target: findShell("bash"), posix: true },
  { name: "BusyBox ash", target: busybox || undefined, posix: false },
];
const hasStatC = NodeChildProcess.spawnSync("stat", ["-c", "%Y", "/"]).status === 0;
const hasTimeout = NodeChildProcess.spawnSync("timeout", ["1", "true"]).status === 0;

describe.each(
  LOGIN_SHELLS.flatMap((login) =>
    SH_VARIANTS.map((sh) => {
      const missing = [login, { name: sh.name, command: sh.target }].find(
        (shell) => shell.command === undefined,
      );
      return {
        login: login.command,
        sh,
        title: `the remote command under ${login.name} with ${sh.name} as sh${missing ? ` (skipped: ${missing.name} isn't installed)` : ""}`,
        skip: missing !== undefined,
      };
    }),
  ),
)("$title", ({ login, sh, skip }) => {
  /** A login shell whose rc files print, as some do under sshd, and a folder whose `sh` is the one under test */
  const makeRemote = () => {
    const folder = NodeFS.realpathSync(makeFolder());
    const home = NodePath.join(folder, "home");
    const bin = NodePath.join(folder, "bin");
    NodeFS.mkdirSync(home);
    NodeFS.mkdirSync(bin);
    // The last line has no newline, so the marker can't count on starting one
    const noise = "echo 'Welcome!'; printf 'not a t3-files-script-1f0c9e2a'";
    NodeFS.writeFileSync(NodePath.join(home, ".zshenv"), `${noise}\n`);
    NodeFS.writeFileSync(NodePath.join(home, ".cshrc"), `${noise}\n`);
    NodeFS.writeFileSync(NodePath.join(home, ".bash_env"), `${noise}\n`);
    if (sh.posix) {
      NodeFS.writeFileSync(
        NodePath.join(bin, "sh"),
        `#!${sh.target}\nexec ${sh.target} --posix "$@"\n`,
        {
          mode: 0o755,
        },
      );
    } else {
      NodeFS.symlinkSync(sh.target!, NodePath.join(bin, "sh"));
    }
    const env = {
      ...process.env,
      PATH: `${bin}:${PATH}`,
      HOME: home,
      BASH_ENV: NodePath.join(home, ".bash_env"),
    };
    const run = (input: Uint8Array) => {
      const result = NodeChildProcess.spawnSync(login!, ["-c", FilesScript.REMOTE_COMMAND], {
        input,
        env,
        timeout: 10_000,
      });
      return new Uint8Array(result.stdout);
    };
    const root = NodePath.join(folder, "root");
    NodeFS.mkdirSync(root);
    return { folder, home, root, run };
  };

  it.effect.skipIf(skip)("runs every operation with names as data", () =>
    Effect.gen(function* () {
      const { folder, home, root, run } = makeRemote();
      writeNastyTree(root);
      const pwned = [NodePath.join(root, "pwned"), NodePath.join(folder, "pwned")];
      NodeFS.symlinkSync(NodePath.join(root, "sub"), NodePath.join(root, "linked"));
      NodeFS.mkdirSync(NodePath.join(root, "locked"));
      NodeFS.writeFileSync(NodePath.join(root, "locked", "inside.txt"), "");
      NodeFS.chmodSync(NodePath.join(root, "locked"), 0);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(root, "pipe")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.chmodSync(NodePath.join(root, "locked"), 0o755)),
      );

      const hello = yield* FilesScript.parseHello(run(FilesScript.helloRequest()));
      expect(hello).toEqual({
        user: NodeOS.userInfo().username,
        hostname: NodeOS.hostname(),
        home,
        os: NodeOS.type(),
        machineId: expect.stringMatching(/^\d+ \d+$/),
        rg: hasRg,
        timeout: hasTimeout,
        mtime: hasStatC ? "stat-c" : "stat-f",
      });

      const statPaths = ["", "-note.txt", "missing", "linked", "pipe"].map((name) =>
        NodePath.join(root, name),
      );
      expect(
        yield* FilesScript.parseStat(run(FilesScript.statRequest(statPaths)), statPaths.length),
      ).toEqual(["directory", "file", "missing", "directory", "file"]);

      const listed = yield* FilesScript.parseList(
        run(
          FilesScript.listRequest(
            ["", "missing", "locked", "linked"].map((name) => NodePath.join(root, name)),
            50,
          ),
        ),
        4,
      );
      const names = (folder: FilesScript.ListedFolder) =>
        folder._tag === "listed"
          ? folder.entries
              .map((entry) => `${entry.isLink ? "l" : entry.isDir ? "d" : "f"} ${entry.name}`)
              .toSorted()
          : folder.code;
      expect(listed.map(names)).toEqual([
        [
          "d .git",
          "d Notes",
          "d locked",
          "d node_modules",
          "d sub",
          "f $(touch pwned) note.txt",
          "f -note.txt",
          "f a:note.txt",
          'f it\'s "note".txt',
          "f pipe",
          "l linked",
        ],
        "missing",
        // Root reads anything, as a remote's root user would
        NodeOS.userInfo().uid === 0 ? [] : "denied",
        ["f NOTE.md", "f café.txt"],
      ]);
      const capped = yield* FilesScript.parseList(run(FilesScript.listRequest([root], 2)), 1);
      expect(capped[0]).toMatchObject({ _tag: "listed", truncated: true });

      const note = NodePath.join(root, "-note.txt");
      const cksum = NodeChildProcess.execFileSync("cksum", { input: NodeFS.readFileSync(note) })
        .toString()
        .trim();
      const read = yield* FilesScript.parseRead(
        run(FilesScript.readRequest(note, 1024, hasStatC ? "stat-c" : "stat-f")),
      );
      expect(read).toEqual({
        writable: true,
        size: 20,
        version: cksum,
        bytes: new TextEncoder().encode("needle at the start\n"),
        truncated: false,
      });
      const partial = yield* FilesScript.parseRead(
        run(FilesScript.readRequest(note, 6, hasStatC ? "stat-c" : "stat-f")),
      );
      expect(new TextDecoder().decode(partial.bytes)).toBe("needle");
      expect(partial.version).toMatch(/^m 20 \d+$/);
      expect(partial.truncated).toBe(true);
      for (const [name, code] of [
        ["missing", "missing"],
        ["sub", "not-file"],
        ["pipe", "not-file"],
      ] as const) {
        const failed = yield* FilesScript.parseRead(
          run(FilesScript.readRequest(NodePath.join(root, name), 1024, "none")),
        ).pipe(Effect.flip);
        expect(failed.code).toBe(code);
      }

      const save = (path: string, expectedVersion: string, contents: string) =>
        FilesScript.writeRequest({ path, expectedVersion, max: 1024, contents, mtime: "none" });
      const saved = yield* FilesScript.parseWrite(run(save(note, read.version, "edited\n")));
      expect(saved.status).toBe("saved");
      expect(NodeFS.readFileSync(note, "utf8")).toBe("edited\n");
      expect(yield* FilesScript.parseWrite(run(save(note, read.version, "mine\n")))).toEqual({
        status: "conflict",
        version: saved.version,
        bytes: new TextEncoder().encode("edited\n"),
      });
      // Bytes that arrive short of the count leave the file alone
      const whole = save(note, saved.version, "mine\n");
      const short = yield* FilesScript.parseWrite(run(whole.subarray(0, -2))).pipe(Effect.flip);
      expect(short.code).toBe("failed");
      expect(NodeFS.readFileSync(note, "utf8")).toBe("edited\n");
      // A BOM stays unless the new text brings its own
      const bom = NodePath.join(root, "bom.txt");
      NodeFS.writeFileSync(bom, "﻿old\n");
      const bomRead = yield* FilesScript.parseRead(run(FilesScript.readRequest(bom, 1024, "none")));
      expect((yield* FilesScript.parseWrite(run(save(bom, bomRead.version, "new\n")))).status).toBe(
        "saved",
      );
      expect(NodeFS.readFileSync(bom, "utf8")).toBe("﻿new\n");
      expect(NodeFS.readdirSync(root).filter((name) => name.startsWith(".t3-warp-save"))).toEqual(
        [],
      );

      const digits = NodePath.join(root, "digits.bin");
      const empty = NodePath.join(root, "empty.bin");
      NodeFS.writeFileSync(digits, "0123456789");
      NodeFS.writeFileSync(empty, "");
      const bytes = (
        path: string,
        range: { first?: number; last?: number },
        options?: { headOnly?: boolean; within?: string },
      ) =>
        Effect.gen(function* () {
          const split = FilesScript.splitAnswerHead(
            run(FilesScript.bytesRequest(path, range, "none", options)),
          );
          if (split === null) return null;
          const head = yield* FilesScript.parseBytesHead(split.header).pipe(
            Effect.catchTags({ FilesScriptError: (error) => Effect.succeed(error.code) }),
          );
          return typeof head === "string" || head._tag === "unsatisfiable"
            ? head
            : { start: head.start, count: head.count, body: new TextDecoder().decode(split.body) };
        });
      expect(yield* bytes(digits, {})).toEqual({ start: 0, count: 10, body: "0123456789" });
      expect(yield* bytes(digits, { first: 2, last: 4 })).toEqual({
        start: 2,
        count: 3,
        body: "234",
      });
      expect(yield* bytes(digits, { first: 7 })).toEqual({ start: 7, count: 3, body: "789" });
      expect(yield* bytes(digits, { first: 2, last: 50 })).toMatchObject({ start: 2, count: 8 });
      expect(yield* bytes(digits, { last: 3 })).toEqual({ start: 7, count: 3, body: "789" });
      expect(yield* bytes(digits, { last: 50 })).toMatchObject({ start: 0, count: 10 });
      expect(yield* bytes(digits, { first: 10 })).toEqual({ _tag: "unsatisfiable", size: 10 });
      expect(yield* bytes(empty, {})).toEqual({ start: 0, count: 0, body: "" });
      expect(yield* bytes(empty, { last: 1 })).toEqual({ _tag: "unsatisfiable", size: 0 });
      // A FIFO would never end
      expect(yield* bytes(NodePath.join(root, "pipe"), {})).toBe("not-file");
      expect(yield* bytes(digits, { first: 2 }, { headOnly: true })).toEqual({
        start: 2,
        count: 8,
        body: "",
      });
      // A folder claim's files stay under its real folder
      const site = NodePath.join(folder, "site");
      NodeFS.mkdirSync(NodePath.join(site, "css"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(folder, "outside"));
      NodeFS.writeFileSync(NodePath.join(site, "css", "a.css"), "p {}");
      NodeFS.writeFileSync(NodePath.join(folder, "outside", "x.css"), "leak");
      NodeFS.symlinkSync(NodePath.join(site, "css"), NodePath.join(site, "styles"));
      NodeFS.symlinkSync(NodePath.join(folder, "outside"), NodePath.join(site, "out"));
      NodeFS.symlinkSync(NodePath.join(site, "css", "a.css"), NodePath.join(site, "link.css"));
      const inSite = (name: string) => bytes(NodePath.join(site, name), {}, { within: site });
      expect(yield* inSite("css/a.css")).toMatchObject({ count: 4, body: "p {}" });
      expect(yield* inSite("styles/a.css")).toMatchObject({ count: 4, body: "p {}" });
      expect(yield* inSite("out/x.css")).toBe("denied");
      expect(yield* inSite("link.css")).toBe("denied");
      NodeFS.mkdirSync(NodePath.join(site, ".private"));
      NodeFS.writeFileSync(NodePath.join(site, ".private", "secret.css"), "private");
      NodeFS.symlinkSync(NodePath.join(site, ".private"), NodePath.join(site, "public"));
      expect(yield* inSite("public/secret.css")).toBe("denied");
      // A claimed folder swapped for a symlink after minting no longer serves anything
      const moved = NodePath.join(folder, "site-before");
      NodeFS.renameSync(site, moved);
      NodeFS.symlinkSync(folder, site);
      expect(yield* inSite("outside/x.css")).toBe("denied");
      NodeFS.unlinkSync(site);
      NodeFS.renameSync(moved, site);
      expect(yield* inSite("css/a.css")).toMatchObject({ count: 4, body: "p {}" });

      const found = yield* FilesScript.parseFind(
        run(FilesScript.findRequest({ root, query: "note", max: 50, timeoutSeconds: 5 })),
      );
      expect(found.found.map((entry) => entry.path)).toContain("./$(touch pwned) note.txt");
      const grepped = yield* FilesScript.parseGrep(
        run(
          FilesScript.grepRequest({
            root,
            query: "needle",
            caseSensitive: false,
            wholeWord: false,
            useRegex: false,
            useRg: false,
            max: 50,
            timeoutSeconds: 5,
          }),
        ),
        50,
      );
      expect(grepped.matches.map((match) => match.path)).toContain("./a:note.txt");
      for (const path of pwned) expect(NodeFS.existsSync(path)).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("parseHello", () => {
  const hello = (hostname: string, machineId = "3954312876 33") =>
    new TextEncoder().encode(
      `motd\nt3-files-script-1f0c9e2a\nubuntu\n${hostname}\n/home/ubuntu\nLinux\n${machineId}\n1\n1\nstat-c\nend\n`,
    );

  it.effect("reads a hostname of letters, digits, dots, dashes and underscores", () =>
    Effect.gen(function* () {
      expect(yield* FilesScript.parseHello(hello("Web-1.prod_eu"))).toMatchObject({
        user: "ubuntu",
        hostname: "Web-1.prod_eu",
        machineId: "3954312876 33",
      });
    }),
  );

  // A host with no machine-id, host keys or hardware UUID prints an empty line
  it.effect.each(["", "not cksum"])("has no machine ID when hello says %j", (line) =>
    Effect.gen(function* () {
      expect((yield* FilesScript.parseHello(hello("web-1", line))).machineId).toBeNull();
    }),
  );

  // The hostname labels the host in links and picks the live session for an ended one's edits
  it.effect.each(["web 1", "web/1", "web@1", "web?host=ssh-0000000000000001", "", "wéb"])(
    "refuses the host when hello names it %j",
    (hostname) =>
      Effect.gen(function* () {
        const result = yield* Effect.result(FilesScript.parseHello(hello(hostname)));
        expect(result._tag).toBe("Failure");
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
