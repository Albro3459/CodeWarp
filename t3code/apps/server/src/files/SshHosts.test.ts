// oxlint-disable effecttsgo/node-builtin-import -- a listening Unix socket stands in for Warp's ControlMaster, and ssh and sshd run as real processes
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { FilesError } from "@t3tools/contracts/files";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { vi } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { sshAssetResponse } from "../http.ts";
import * as WarpSettings from "../warp/WarpSettings.ts";
import * as WarpSshHttp from "../warp/WarpSshHttp.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as Files from "./Files.ts";
import * as SshHosts from "./SshHosts.ts";

const PATH = process.env.PATH;
const LABEL = `${NodeOS.userInfo().username}@${NodeOS.hostname()}`;
const READ: ReadonlyArray<AuthEnvironmentScope> = [
  AuthFilesystemReadScope,
  AuthTerminalOperateScope,
];
const WRITE: ReadonlyArray<AuthEnvironmentScope> = [...READ, AuthFilesystemWriteScope];
const BIG_FILE_BYTES = 16 * 1024 * 1024;

/**
 * Stands in for ssh: runs the remote command with a local shell after printing rc-file noise.
 * Files beside the socket steer it: `.dead` for a master that's gone, `.busy` for sessions sshd
 * refuses (announced on the `.refused` FIFO when there is one), `.slots` to count sessions at
 * once. Every run is logged, and each session's pid
 */
const STUB_SSH = `#!/bin/sh
for arg; do
  case $arg in ControlPath=*) socket=\${arg#ControlPath=} ;; esac
  last=$arg
done
echo run >> "$socket.log"
case " $* " in *" -O check "*) [ -e "$socket.dead" ] && exit 255; exit 0 ;; esac
[ -e "$socket.dead" ] && exit 255
echo $$ >> "$socket.pids"
if [ -s "$socket.busy" ]; then
  n=$(cat "$socket.busy")
  if [ "$n" -gt 0 ]; then
    echo $((n - 1)) > "$socket.busy"
    [ -p "$socket.refused" ] && echo refused > "$socket.refused"
    exit 255
  fi
fi
if [ -d "$socket.slots" ]; then
  touch "$socket.slots/$$"
  ls "$socket.slots" | wc -l >> "$socket.peak"
  sleep 0.3
  rm -f "$socket.slots/$$"
fi
echo 'Welcome to the stub host'
exec /bin/sh -c "$last"
`;

const lines = (file: string) =>
  NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8").trim().split("\n") : [];

/** A temp home with a listening socket where Warp's SSH wrapper puts its ControlMaster */
const makeHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { home, socketPath } = yield* makeEmptyHome;
  let server = NodeNet.createServer((connection) => connection.destroy());
  const listen = Effect.callback<void>((resume) => {
    server.listen(socketPath, () => resume(Effect.void));
  });
  const close = Effect.callback<void>((resume) => void server.close(() => resume(Effect.void)));
  yield* Effect.acquireRelease(listen, () => close);
  /** A new master at the same path, as after `ssh` to another host from the same Warp pane */
  const replaceMaster = Effect.gen(function* () {
    yield* close;
    server = NodeNet.createServer((connection) => connection.destroy());
    yield* listen;
    // Bound later than the first master, whatever the clock's resolution
    yield* fs.utimes(
      socketPath,
      0,
      DateTime.toDateUtc(DateTime.makeUnsafe("2030-01-01T00:00:00Z")),
    );
  });
  return { home, socketPath, replaceMaster, sidecar: (name: string) => `${socketPath}.${name}` };
});

const makeEmptyHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  // Short, since Unix socket paths are limited to about 100 bytes
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3ssh" });
  yield* fs.makeDirectory(NodePath.join(home, ".ssh"));
  return { home, socketPath: NodePath.join(home, ".ssh", "4242") };
});

/** ssh on PATH swapped for the stub */
const useStubSsh = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const bin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-stub-" });
  NodeFS.writeFileSync(NodePath.join(bin, "ssh"), STUB_SSH, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${PATH}`);
  yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
});

// Fresh, so each one stands for a server start with an empty registry
const layerFiles = (home: string) =>
  Layer.fresh(Files.layer).pipe(
    Layer.provideMerge(Layer.fresh(SshHosts.layer)),
    Layer.provide(Layer.mock(WorkspaceEntries.WorkspaceEntries)({})),
    Layer.provide(Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({})),
    Layer.provide(Layer.mock(WarpSettings.WarpSettings)({})),
    Layer.provide(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-ssh-hosts-test-" }),
    ),
    Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
    Layer.provideMerge(NodeServices.layer),
  );

/** A folder of files on the "remote", which is this machine */
const makeRemote = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-remote-" }));
  const folder = NodePath.join(root, "a b");
  NodeFS.mkdirSync(NodePath.join(folder, "sub"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(folder, "notes.txt"), "Hello, World\n");
  NodeFS.writeFileSync(NodePath.join(folder, "it's $(touch pwned).txt"), "");
  NodeFS.writeFileSync(NodePath.join(folder, "image.bin"), new Uint8Array([0, 1, 2]));
  NodeFS.writeFileSync(NodePath.join(folder, "big.txt"), "a".repeat(1024 * 1024 + 10));
  NodeFS.writeFileSync(NodePath.join(folder, "digits.bin"), "0123456789");
  // The text cap falls inside an é
  NodeFS.writeFileSync(NodePath.join(folder, "split.txt"), `a${"é".repeat(600_000)}`);
  NodeFS.writeFileSync(NodePath.join(root, "huge.bin"), new Uint8Array(BIG_FILE_BYTES));
  return { root, folder, at: (name: string) => NodePath.join(folder, name) };
});

const onlyHost = Effect.gen(function* () {
  const { hosts } = yield* (yield* Files.Files).hosts;
  const id = hosts[0]?.id;
  if (hosts.length !== 1 || id === undefined || id === "local") {
    return yield* Effect.die(`expected one SSH host, got ${hosts.length}`);
  }
  return id;
});

const collectText = (body: Stream.Stream<Uint8Array, FilesError>) =>
  Stream.runCollect(body).pipe(
    Effect.map((chunks) => Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString()),
  );

/** Reads, lists, saves and searches through a session, the same over the stub and a real sshd */
const exerciseOperations = Effect.fnUntraced(function* (host: SshHosts.SshHostId) {
  const files = yield* Files.Files;
  const remote = yield* makeRemote;
  const ref = (name: string) => ({ host, path: remote.at(name) });

  const listed = yield* files.list(
    { host, paths: [remote.folder, remote.at("missing"), `${remote.root}/x\ny`] },
    WRITE,
  );
  expect(listed.folders).toEqual([
    {
      _tag: "listed",
      path: remote.folder,
      entries: [
        { name: "big.txt", kind: "file" },
        { name: "digits.bin", kind: "file" },
        { name: "image.bin", kind: "file" },
        { name: "it's $(touch pwned).txt", kind: "file" },
        { name: "notes.txt", kind: "file" },
        { name: "split.txt", kind: "file" },
        { name: "sub", kind: "directory" },
      ],
      truncated: false,
      writable: true,
    },
    { _tag: "failed", path: remote.at("missing"), reason: "missing" },
    { _tag: "failed", path: `${remote.root}/x\ny`, reason: "missing" },
  ]);
  expect((yield* files.list({ host, paths: [remote.folder] }, READ)).folders[0]).toMatchObject({
    writable: false,
  });
  expect(
    yield* files.stat({ host, paths: [remote.folder, remote.at("notes.txt"), remote.at("no")] }),
  ).toEqual({ kinds: ["directory", "file", "missing"] });

  const read = yield* files.read({ ref: ref("notes.txt") }, WRITE);
  expect(read).toMatchObject({
    contents: "Hello, World\n",
    byteLength: 13,
    truncated: false,
    writable: true,
  });
  expect((yield* files.read({ ref: ref("notes.txt") }, READ)).writable).toBe(false);
  expect((yield* files.read({ ref: ref("image.bin") }, WRITE).pipe(Effect.flip)).reason).toBe(
    "binary",
  );
  const big = yield* files.read({ ref: ref("big.txt") }, WRITE);
  expect([big.contents.length, big.truncated, big.writable]).toEqual([1024 * 1024, true, false]);
  // The character the cap split is dropped, and nothing of it reaches the next read
  const split = yield* files.read({ ref: ref("split.txt") }, WRITE);
  expect(split.contents).toBe(`a${"é".repeat(524_287)}`);
  expect((yield* files.read({ ref: ref("notes.txt") }, WRITE)).contents).toBe("Hello, World\n");

  const saved = yield* files.write(
    { ref: ref("notes.txt"), contents: "Hello, edited\n", expectedVersion: read.version },
    WRITE,
  );
  expect(NodeFS.readFileSync(remote.at("notes.txt"), "utf8")).toBe("Hello, edited\n");
  const conflict = yield* files
    .write({ ref: ref("notes.txt"), contents: "Mine\n", expectedVersion: read.version }, WRITE)
    .pipe(Effect.flip);
  expect(conflict).toMatchObject({
    _tag: "FilesError",
    reason: "conflict",
    current: "Hello, edited\n",
    version: saved.version,
  });
  const refused = yield* files
    .write({ ref: ref("notes.txt"), contents: "x", expectedVersion: saved.version }, READ)
    .pipe(Effect.flip);
  expect(refused._tag).toBe("EnvironmentAuthorizationError");
  expect(
    yield* files
      .write({ ref: ref("big.txt"), contents: "x", expectedVersion: big.version }, WRITE)
      .pipe(Effect.flip),
  ).toMatchObject({ reason: "too-large" });

  const range = yield* Effect.scoped(
    Effect.gen(function* () {
      const bytes = yield* files.readBytes(ref("digits.bin"), { first: 2, last: 4 });
      return bytes._tag === "bytes"
        ? { start: bytes.start, count: bytes.count, text: yield* collectText(bytes.body) }
        : bytes;
    }),
  );
  expect(range).toEqual({ start: 2, count: 3, text: "234" });

  expect(yield* files.searchNames({ host, root: remote.root, query: "notes", limit: 10 })).toEqual({
    matches: [{ path: remote.at("notes.txt"), kind: "file" }],
    truncated: false,
  });
  const contents = yield* files.searchContents({
    host,
    root: remote.root,
    query: "edited",
    limit: 10,
    caseSensitive: true,
    wholeWord: false,
    useRegex: false,
  });
  expect(contents.matches).toEqual([
    {
      path: remote.at("notes.txt"),
      lineNumber: 1,
      lineContent: "Hello, edited",
      matchRanges: [{ start: 7, end: 13 }],
    },
  ]);
  expect(NodeFS.existsSync(NodePath.join(remote.folder, "pwned"))).toBe(false);
  return remote;
});

const layerAuth = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  authError?: EnvironmentAuth.ServerAuthCredentialError,
) =>
  Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
    authenticateWebSocketUpgrade: () =>
      authError
        ? Effect.fail(authError)
        : Effect.succeed({
            sessionId: AuthSessionId.make("test"),
            subject: "test",
            method: "browser-session-cookie",
            scopes,
          }),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

const resolveRoute = (
  files: Files.Files["Service"],
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  authError?: EnvironmentAuth.ServerAuthCredentialError,
) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        WarpSshHttp.layer.pipe(
          Layer.provideMerge(Layer.succeed(Files.Files, files)),
          Layer.provideMerge(layerAuth(scopes, authError)),
          Layer.provideMerge(NodeHttpPlatform.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  ).pipe(
    Effect.map(
      ({ handler }) =>
        (body: unknown) =>
          Effect.promise(async () => {
            const response = await handler(
              new Request("http://t3.test/api/warp/ssh/resolve-paths", {
                method: "POST",
                body: typeof body === "string" ? body : JSON.stringify(body),
              }),
            );
            const isJson = response.headers.get("content-type")?.includes("json");
            return {
              status: response.status,
              body: isJson ? ((await response.json()) as Record<string, unknown>) : null,
            };
          }),
    ),
  );

it.layer(NodeServices.layer, { excludeTestServices: true })(
  "SSH hosts through a stub ssh",
  (it) => {
    it.effect("lists Warp's sessions and says hello once per master", () =>
      Effect.gen(function* () {
        const { home, socketPath, sidecar } = yield* makeHome;
        yield* useStubSsh;
        NodeFS.writeFileSync(NodePath.join(home, ".ssh", "77"), "");
        NodeFS.symlinkSync(socketPath, NodePath.join(home, ".ssh", "78"));
        yield* Effect.gen(function* () {
          const files = yield* Files.Files;
          const first = yield* files.hosts;
          expect(first.hosts).toEqual([
            {
              id: expect.stringMatching(/^ssh-[0-9a-f]{16}$/),
              label: LABEL,
              home: NodeOS.homedir(),
              machineId: expect.stringMatching(/^\d+ \d+$/),
            },
          ]);
          expect(yield* files.hosts).toEqual(first);
          expect(lines(sidecar("pids"))).toHaveLength(1);
        }).pipe(Effect.provide(layerFiles(home)));
        // After a restart, the live session answers to its old id before any scan
        const { hosts } = yield* Effect.flatMap(Files.Files, (files) => files.hosts).pipe(
          Effect.provide(layerFiles(home)),
        );
        yield* Effect.gen(function* () {
          const files = yield* Files.Files;
          expect(yield* files.stat({ host: hosts[0]!.id, paths: [home] })).toEqual({
            kinds: ["directory"],
          });
        }).pipe(Effect.provide(layerFiles(home)));
        // Each start said hello once
        expect(lines(sidecar("pids"))).toHaveLength(4);
      }).pipe(Effect.scoped),
    );

    it.effect("reads, lists, saves, streams and searches with rc-file output dropped", () =>
      Effect.gen(function* () {
        const { home } = yield* makeHome;
        yield* useStubSsh;
        yield* Effect.gen(function* () {
          const host = yield* onlyHost;
          yield* exerciseOperations(host);
        }).pipe(Effect.provide(layerFiles(home)));
      }).pipe(Effect.scoped),
    );

    it.effect("fails a body that ends short and kills ssh when the reader goes away", () =>
      Effect.gen(function* () {
        const { home, sidecar } = yield* makeHome;
        yield* useStubSsh;
        yield* Effect.gen(function* () {
          const files = yield* Files.Files;
          const host = yield* onlyHost;
          const remote = yield* makeRemote;
          const huge = { host, path: NodePath.join(remote.root, "huge.bin") };

          // The file shrinks after the size went out in the answer's first line
          const shrunk = yield* Effect.scoped(
            Effect.gen(function* () {
              const read = yield* files.readBytes(huge, {});
              if (read._tag !== "bytes") return yield* Effect.die("expected bytes");
              expect(read.count).toBe(BIG_FILE_BYTES);
              const pull = yield* Stream.toPull(read.body);
              yield* pull;
              NodeFS.truncateSync(huge.path, 0);
              return yield* Stream.runDrain(Stream.fromPull(Effect.succeed(pull))).pipe(
                Effect.exit,
              );
            }),
          );
          expect(Exit.isFailure(shrunk)).toBe(true);
          NodeFS.writeFileSync(huge.path, new Uint8Array(BIG_FILE_BYTES));

          const scope = yield* Scope.make();
          const read = yield* files.readBytes(huge, { first: 1 }).pipe(Scope.provide(scope));
          if (read._tag !== "bytes") return yield* Effect.die("expected bytes");
          yield* Stream.toPull(read.body).pipe(Effect.flatten, Scope.provide(scope));
          const pid = Number(lines(sidecar("pids")).at(-1));
          expect(() => process.kill(pid, 0)).not.toThrow();
          yield* Scope.close(scope, Exit.void);
          expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);

          expect(
            yield* Effect.scoped(
              files.readBytes({ host, path: remote.at("digits.bin") }, { first: 10 }),
            ),
          ).toEqual({ _tag: "unsatisfiable", size: 10 });
        }).pipe(Effect.provide(layerFiles(home)));
      }).pipe(Effect.scoped),
    );

    it.effect("runs three operations at once and keeps byte streams in their own slots", () =>
      Effect.gen(function* () {
        const { home, sidecar } = yield* makeHome;
        yield* useStubSsh;
        yield* Effect.gen(function* () {
          const files = yield* Files.Files;
          const host = yield* onlyHost;
          const remote = yield* makeRemote;
          NodeFS.mkdirSync(sidecar("slots"));
          yield* Effect.all(
            Array.from({ length: 6 }, () => files.stat({ host, paths: [remote.root] })),
            { concurrency: "unbounded" },
          );
          expect(Math.max(...lines(sidecar("peak")).map(Number))).toBe(3);
          NodeFS.rmSync(sidecar("slots"), { recursive: true });

          const huge = { host, path: NodePath.join(remote.root, "huge.bin") };
          const first = yield* Scope.make();
          const second = yield* Scope.make();
          yield* files.readBytes(huge, {}).pipe(Scope.provide(first));
          yield* files.readBytes(huge, {}).pipe(Scope.provide(second));
          // Two open streams leave every operation slot free
          expect(yield* files.stat({ host, paths: [remote.root] })).toEqual({
            kinds: ["directory"],
          });
          const third = yield* Effect.scoped(files.readBytes(huge, { last: 1 })).pipe(
            Effect.forkChild,
          );
          // A client that gives up while waiting for a slot stops waiting
          const abandoned = yield* Effect.scoped(files.readBytes(huge, {})).pipe(Effect.forkChild);
          yield* Fiber.interrupt(abandoned);
          yield* Scope.close(first, Exit.void);
          expect(yield* Fiber.join(third)).toMatchObject({
            _tag: "bytes",
            start: BIG_FILE_BYTES - 1,
          });
          yield* Scope.close(second, Exit.void);
        }).pipe(Effect.provide(layerFiles(home)));
      }).pipe(Effect.scoped),
    );

    it.effect("retries a refused session and ends a host only when its master is gone", () =>
      Effect.gen(function* () {
        const { home, sidecar, replaceMaster } = yield* makeHome;
        yield* useStubSsh;
        yield* Effect.gen(function* () {
          const files = yield* Files.Files;
          const host = yield* onlyHost;
          const remote = yield* makeRemote;
          const notes = (id: SshHosts.SshHostId) => ({
            ref: { host: id, path: remote.at("notes.txt") },
          });

          NodeFS.writeFileSync(sidecar("busy"), "2");
          expect((yield* files.read(notes(host), READ)).contents).toBe("Hello, World\n");

          // A new master at the same path may lead to another host
          yield* replaceMaster;
          expect((yield* files.read(notes(host), READ).pipe(Effect.flip)).reason).toBe(
            "host-ended",
          );
          const next = yield* onlyHost;
          expect(next).not.toBe(host);

          NodeFS.writeFileSync(sidecar("dead"), "");
          expect((yield* files.read(notes(next), READ).pipe(Effect.flip)).reason).toBe(
            "host-ended",
          );
          // The ended master is remembered, so later calls and scans run no ssh for it
          const runs = lines(sidecar("log")).length;
          expect((yield* files.read(notes(next), READ).pipe(Effect.flip)).reason).toBe(
            "host-ended",
          );
          expect((yield* files.hosts).hosts).toEqual([]);
          expect(lines(sidecar("log"))).toHaveLength(runs);
        }).pipe(Effect.provide(layerFiles(home)));
      }).pipe(Effect.scoped),
    );

    it.effect("never runs a retried or queued request on the next master at the same path", () =>
      Effect.gen(function* () {
        const { home, sidecar, replaceMaster } = yield* makeHome;
        yield* useStubSsh;
        yield* Effect.gen(function* () {
          const files = yield* Files.Files;
          const host = yield* onlyHost;
          const remote = yield* makeRemote;

          // sshd refuses the first try, and `ssh b` replaces the master before the retry
          NodeChildProcess.execFileSync("mkfifo", [sidecar("refused")]);
          NodeFS.writeFileSync(sidecar("busy"), "1");
          const retried = yield* files
            .read({ ref: { host, path: remote.at("notes.txt") } }, READ)
            .pipe(Effect.flip, Effect.forkChild);
          yield* Effect.promise(() => NodeFSP.readFile(sidecar("refused"), "utf8"));
          yield* replaceMaster;
          const runs = lines(sidecar("pids")).length;
          expect((yield* Fiber.join(retried)).reason).toBe("host-ended");
          expect(lines(sidecar("pids"))).toHaveLength(runs);

          // A stream waiting for a slot while the master is replaced
          const next = yield* onlyHost;
          const huge = { host: next, path: NodePath.join(remote.root, "huge.bin") };
          const held = yield* Scope.make();
          yield* files.readBytes(huge, {}).pipe(Scope.provide(held));
          yield* files.readBytes(huge, {}).pipe(Scope.provide(held));
          const queued = yield* Effect.scoped(files.readBytes(huge, {})).pipe(
            Effect.flip,
            Effect.forkChild,
          );
          // A whole round trip, long after the queued stream reached the slot's queue
          yield* files.stat({ host: next, paths: [remote.root] });
          yield* replaceMaster;
          const queuedRuns = lines(sidecar("pids")).length;
          yield* Scope.close(held, Exit.void);
          expect((yield* Fiber.join(queued)).reason).toBe("host-ended");
          expect(lines(sidecar("pids"))).toHaveLength(queuedRuns);
        }).pipe(Effect.provide(layerFiles(home)));
      }).pipe(Effect.scoped),
    );

    it.effect("resolves Warp's links on the session's host and names the host", () =>
      Effect.gen(function* () {
        const { home, socketPath } = yield* makeHome;
        yield* useStubSsh;
        yield* Effect.gen(function* () {
          const files = yield* Files.Files;
          const remote = yield* makeRemote;
          const request = yield* resolveRoute(files, READ);
          const viewer = yield* resolveRoute(files, [AuthOrchestrationOperateScope]);
          const terminalOnly = yield* resolveRoute(files, [AuthTerminalOperateScope]);
          const anonymous = yield* resolveRoute(
            files,
            [],
            new EnvironmentAuth.ServerAuthMissingCredentialError({}),
          );
          const valid = {
            socketPath,
            hostname: NodeOS.hostname(),
            cwd: remote.folder,
            home: remote.root,
            candidates: [],
          };
          expect((yield* anonymous(valid)).status).toBe(401);
          expect((yield* viewer(valid)).status).toBe(403);
          expect((yield* terminalOnly(valid)).status).toBe(403);
          for (const body of [
            "",
            { ...valid, cwd: "relative" },
            { ...valid, home: "~" },
            { ...valid, cwd: "/a\nb" },
            { ...valid, candidates: ["a".repeat(4097)] },
            { ...valid, candidates: Array.from({ length: 513 }, () => "a") },
          ]) {
            expect((yield* request(body)).status).toBe(400);
          }
          expect((yield* request(" ".repeat(5 * 1024 * 1024 + 1))).status).toBe(413);
          for (const socket of [
            NodePath.join(home, "4242"),
            `${home}/.ssh/../.ssh/4242`,
            NodePath.join(home, ".ssh", "control"),
          ]) {
            expect(yield* request({ ...valid, socketPath: socket })).toEqual({
              status: 400,
              body: { reason: "denied" },
            });
          }
          expect(
            yield* request({ ...valid, socketPath: NodePath.join(home, ".ssh", "79") }),
          ).toEqual({ status: 410, body: { reason: "host-ended" } });
          // Output from an earlier host in the pane names this socket too
          expect(yield* request({ ...valid, hostname: "elsewhere" })).toEqual({
            status: 410,
            body: { reason: "host-ended" },
          });
          const shortName = NodeOS.hostname().split(".")[0]!.toUpperCase();
          expect((yield* request({ ...valid, hostname: shortName })).status).toBe(200);
          expect((yield* request({ ...valid, hostname: null })).status).toBe(200);

          const resolved = yield* request({
            ...valid,
            candidates: ["notes.txt", "sub", "~/a b", "../a b/digits.bin", "missing", "$(x)", ""],
          });
          const { hosts } = yield* files.hosts;
          expect(resolved).toEqual({
            status: 200,
            body: {
              host: hosts[0]!.id,
              label: LABEL,
              paths: [
                { absolutePath: remote.at("notes.txt"), isDir: false },
                { absolutePath: remote.at("sub"), isDir: true },
                { absolutePath: remote.folder, isDir: true },
                { absolutePath: remote.at("digits.bin"), isDir: false },
                null,
                null,
                null,
              ],
            },
          });
        }).pipe(Effect.provide(layerFiles(home)));
      }).pipe(Effect.scoped),
    );

    it.effect("serves ranges, revalidation and the end of a file to the asset route", () =>
      Effect.gen(function* () {
        const { home } = yield* makeHome;
        yield* useStubSsh;
        yield* Effect.gen(function* () {
          const host = yield* onlyHost;
          const remote = yield* makeRemote;
          const asset = {
            kind: "ssh-file" as const,
            host,
            path: remote.at("digits.bin"),
            mimeType: "video/mp4",
          };
          const respond = (headers: Record<string, string>, method: "GET" | "HEAD" = "GET") =>
            Effect.scoped(
              Effect.gen(function* () {
                const response = HttpServerResponse.toWeb(
                  yield* sshAssetResponse(asset, headers, method),
                );
                return {
                  status: response.status,
                  headers: Object.fromEntries(response.headers),
                  body: yield* Effect.promise(() => response.text()),
                };
              }),
            );
          const ranged = yield* respond({ range: "bytes=7-" });
          expect(ranged).toMatchObject({
            status: 206,
            body: "789",
            headers: {
              "content-range": "bytes 7-9/10",
              "content-length": "3",
              "content-type": "video/mp4",
              "cache-control": "private, no-cache",
              "accept-ranges": "bytes",
            },
          });
          expect(yield* respond({ range: "bytes=-4" })).toMatchObject({
            status: 206,
            body: "6789",
          });
          expect(yield* respond({ range: "bytes=20-" })).toMatchObject({
            status: 416,
            headers: { "content-range": "bytes */10" },
          });
          const whole = yield* respond({});
          expect(whole).toMatchObject({ status: 200, body: "0123456789" });
          // Revalidation and HEAD answer from the first line alone, even with every stream slot taken
          const files = yield* Files.Files;
          const held = yield* Scope.make();
          yield* files.readBytes({ host, path: asset.path }, {}).pipe(Scope.provide(held));
          yield* files.readBytes({ host, path: asset.path }, {}).pipe(Scope.provide(held));
          expect(yield* respond({ "if-none-match": whole.headers.etag! })).toMatchObject({
            status: 304,
            body: "",
          });
          expect(yield* respond({}, "HEAD")).toMatchObject({
            status: 200,
            body: "",
            headers: { "content-length": "10", etag: whole.headers.etag },
          });
          yield* Scope.close(held, Exit.void);
          expect(yield* respond({ "if-none-match": 'W/"other"' })).toMatchObject({
            status: 200,
            body: "0123456789",
          });
          // A range the client can't validate gets the whole file
          expect(yield* respond({ range: "bytes=0-1", "if-range": "x" })).toMatchObject({
            status: 200,
            body: "0123456789",
          });
        }).pipe(Effect.provide(layerFiles(home)));
      }).pipe(Effect.scoped),
    );
  },
);

const SSHD = "/usr/sbin/sshd";
/** Whether this machine's sshd can run as this user with a throwaway config */
const sshdSkipReason = (() => {
  if (!NodeFS.existsSync(SSHD)) return `${SSHD} isn't installed`;
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3sshd-probe-"));
  try {
    const key = NodePath.join(folder, "host_key");
    NodeChildProcess.execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    const probe = NodeChildProcess.spawnSync(SSHD, [
      "-t",
      "-f",
      "/dev/null",
      "-o",
      `HostKey=${key}`,
      "-o",
      "UsePAM=no",
    ]);
    return probe.status === 0 ? null : `sshd -t failed: ${probe.stderr.toString().trim()}`;
  } catch (cause) {
    return `couldn't make a host key: ${String(cause)}`;
  } finally {
    NodeFS.rmSync(folder, { recursive: true });
  }
})();

/** A loopback sshd that allows 3 sessions per connection, and a master at `<home>/.ssh/4242` */
const startLoopbackSsh = Effect.fnUntraced(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3sshd" });
  const file = (name: string) => NodePath.join(folder, name);
  for (const key of ["host_key", "client_key"]) {
    NodeChildProcess.execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file(key)]);
  }
  NodeFS.copyFileSync(file("client_key.pub"), file("authorized_keys"));
  const port = yield* Effect.callback<number>((resume) => {
    const probe = NodeNet.createServer().listen(0, "127.0.0.1", () => {
      const address = probe.address() as NodeNet.AddressInfo;
      probe.close(() => resume(Effect.succeed(address.port)));
    });
  });
  NodeFS.writeFileSync(
    file("sshd_config"),
    [
      `Port ${port}`,
      "ListenAddress 127.0.0.1",
      `HostKey ${file("host_key")}`,
      `PidFile ${file("sshd.pid")}`,
      `AuthorizedKeysFile ${file("authorized_keys")}`,
      "UsePAM no",
      "StrictModes no",
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "PermitUserRC no",
      "MaxSessions 3",
    ].join("\n"),
  );
  // Killed by the pids captured here, never by name
  const spawnOwned = (command: string, args: ReadonlyArray<string>) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        NodeChildProcess.spawn(command, args, { stdio: ["pipe", "ignore", "pipe"] }),
      ),
      (child) =>
        child.exitCode !== null || child.signalCode !== null
          ? Effect.void
          : Effect.callback<void>((resume) => {
              child.once("exit", () => resume(Effect.void));
              child.kill("SIGKILL");
            }),
    );
  const sshd = yield* spawnOwned(SSHD, ["-D", "-e", "-f", file("sshd_config")]);
  let sshdLog = "";
  sshd.stderr!.on("data", (chunk) => (sshdLog += String(chunk)));
  /** Waits for sshd to log `text` */
  const waitForLog = (text: string) =>
    Effect.callback<void>((resume) => {
      const check = () => {
        if (!sshdLog.includes(text)) return;
        sshd.stderr!.off("data", check);
        resume(Effect.void);
      };
      sshd.stderr!.on("data", check);
      sshd.once("exit", () => resume(Effect.die(`sshd exited: ${sshdLog}`)));
      check();
    });
  yield* waitForLog("Server listening");

  const socketPath = NodePath.join(home, ".ssh", "4242");
  const master = yield* spawnOwned("ssh", [
    "-F",
    "none",
    "-M",
    "-S",
    socketPath,
    "-N",
    "-i",
    file("client_key"),
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "IdentityAgent=none",
    "-o",
    `UserKnownHostsFile=${file("known_hosts")}`,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "BatchMode=yes",
    "-p",
    String(port),
    "127.0.0.1",
  ]);
  // The master binds its socket once it has logged in
  yield* Effect.callback<void>((resume) => {
    const watcher = NodeFS.watch(NodePath.dirname(socketPath), () => {
      if (NodeFS.existsSync(socketPath)) {
        watcher.close();
        resume(Effect.void);
      }
    });
    master.once("exit", (code) => {
      watcher.close();
      resume(Effect.die(`the ssh master exited with ${code}`));
    });
  });
  /** A session like the user's shell, open until its scope closes */
  const holdSession = Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* spawnOwned("ssh", [
      "-F",
      "none",
      "-o",
      "ControlMaster=no",
      "-o",
      `ControlPath=${socketPath}`,
      "-o",
      "ProxyCommand=false",
      "t3-warp-ssh",
      // Ends when the channel closes, freeing the session
      "cat",
    ]).pipe(Scope.provide(scope));
    return scope;
  });
  return { master, waitForLog, holdSession };
});

it.layer(NodeServices.layer, { excludeTestServices: true })("SSH hosts over real ssh", (it) => {
  it.effect("real ssh ends a host whose socket has no master behind it, without a network", () =>
    Effect.gen(function* () {
      const { home, socketPath } = yield* makeHome;
      yield* Effect.gen(function* () {
        const files = yield* Files.Files;
        expect((yield* files.hosts).hosts).toEqual([]);
        const ended = yield* files
          .resolveSshPaths({
            socketPath,
            hostname: null,
            cwd: "/",
            home: null,
            candidates: ["/tmp"],
          })
          .pipe(Effect.flip);
        expect(ended.reason).toBe("host-ended");
      }).pipe(Effect.provide(layerFiles(home)));
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(sshdSkipReason !== null)(
    `works over a real ssh master on a loopback sshd${sshdSkipReason === null ? "" : ` (skipped: ${sshdSkipReason})`}`,
    () =>
      Effect.gen(function* () {
        const { home } = yield* makeEmptyHome;
        const { master, waitForLog, holdSession } = yield* startLoopbackSsh(home);
        yield* Effect.gen(function* () {
          const files = yield* Files.Files;
          const host = yield* onlyHost;
          expect((yield* files.hosts).hosts[0]!.label).toBe(LABEL);
          const remote = yield* exerciseOperations(host);

          // The user's shell and two open streams fill sshd's three sessions, so the next
          // operation is refused until one closes, and the host stays live
          const shell = yield* holdSession;
          const huge = { host, path: NodePath.join(remote.root, "huge.bin") };
          const streams = yield* Scope.make();
          yield* files.readBytes(huge, {}).pipe(Scope.provide(streams));
          yield* files.readBytes(huge, {}).pipe(Scope.provide(streams));
          const refused = yield* files.stat({ host, paths: [remote.root] }).pipe(Effect.forkChild);
          yield* waitForLog("no more sessions");
          yield* Scope.close(shell, Exit.void);
          expect(yield* Fiber.join(refused)).toEqual({ kinds: ["directory"] });
          yield* Scope.close(streams, Exit.void);

          master.kill("SIGKILL");
          yield* Effect.callback<void>((resume) => {
            if (master.exitCode !== null || master.signalCode !== null) resume(Effect.void);
            else master.once("exit", () => resume(Effect.void));
          });
          const ended = yield* files.stat({ host, paths: [remote.root] }).pipe(Effect.flip);
          expect(ended.reason).toBe("host-ended");
          expect((yield* files.hosts).hosts).toEqual([]);
        }).pipe(Effect.provide(layerFiles(home)));
      }).pipe(Effect.scoped),
  );
});
