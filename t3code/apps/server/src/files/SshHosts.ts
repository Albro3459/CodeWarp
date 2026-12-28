// oxlint-disable effecttsgo/node-builtin-import -- remote paths follow POSIX rules whatever this server runs on, and host ids hash synchronously
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { type FileHost, FilesError } from "@t3tools/contracts/files";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { baseSshArgs, resolveSshCommand } from "@t3tools/ssh/command";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Pull from "effect/Pull";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as FilesScript from "./FilesScript.ts";

const posix = NodePath.posix;

// Warp's SSH wrapper names its ControlMaster socket after the local shell's session id
const SESSION_NAME = /^\d{1,20}$/;
// The master ignores the destination, and the ProxyCommand keeps ssh from resolving it
const DESTINATION = "t3-warp-ssh";
// sshd allows 10 sessions per connection by default, and the user's shell holds one
const OPERATION_SLOTS = 3;
const STREAM_SLOTS = 2;
const SCAN_CONCURRENCY = 8;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_HEAD_BYTES = 64 * 1024;
const HELLO_TIMEOUT = Duration.seconds(10);
const CHECK_TIMEOUT = Duration.seconds(5);
const FIRST_BYTE_TIMEOUT = Duration.seconds(30);
// Waits before retrying a session sshd refused while the master is alive
const BUSY_BACKOFF = [250, 500, 1000, 2000].map((millis) => Duration.millis(millis));

export type SshHostId = `ssh-${string}`;

/** A live Warp SSH session and what `hello` found on its host */
export type SshHost = FileHost & {
  readonly id: SshHostId;
  readonly tools: FilesScript.HostHello;
};

type Entry = {
  readonly id: SshHostId;
  readonly socketPath: string;
  readonly identity: string;
  readonly operations: Semaphore.Semaphore;
  readonly streams: Semaphore.Semaphore;
  readonly helloLock: Semaphore.Semaphore;
  host: SshHost | null;
  ended: boolean;
};

type Collected = { readonly output: Uint8Array; readonly exitCode: number };

const hostEnded = (path?: string) =>
  new FilesError({ reason: "host-ended", ...(path === undefined ? {} : { path }) });

const failed = (cause?: unknown) =>
  new FilesError({ reason: "failed", ...(cause === undefined ? {} : { cause }) });

const concatBytes = (left: Uint8Array, right: Uint8Array) => {
  const joined = new Uint8Array(left.byteLength + right.byteLength);
  joined.set(left);
  joined.set(right, left.byteLength);
  return joined;
};

/** A remote home as a `FilePath`, or `/` when the host reported none */
const normalizedHome = (home: string) => {
  if (!home.startsWith("/") || home.includes("\n") || home.includes("\0")) return "/";
  const normalized = posix.normalize(home);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
};

export class SshHosts extends Context.Service<
  SshHosts,
  {
    /** Live Warp SSH sessions in the server's `~/.ssh` */
    readonly list: Effect.Effect<ReadonlyArray<SshHost>>;
    /** The host behind a Warp SSH session's socket, as a terminal link names it */
    readonly fromSocket: (socketPath: string) => Effect.Effect<SshHost, FilesError>;
    readonly host: (id: SshHostId) => Effect.Effect<SshHost, FilesError>;
    /**
     * Runs one request in one of the host's operation slots. The answer's own failures come back
     * as `FilesScriptError`; a session that ended is `host-ended`
     */
    readonly run: <A>(
      id: SshHostId,
      request: (host: SshHost) => Uint8Array,
      timeout: Duration.Duration,
      parse: (output: Uint8Array) => Effect.Effect<A, FilesScript.FilesScriptError>,
    ) => Effect.Effect<A, FilesError | FilesScript.FilesScriptError>;
    /**
     * Starts a request whose answer streams: its first line, then the bytes after it. The ssh
     * child and a stream slot live until the body ends or the caller's scope closes
     */
    readonly stream: (
      id: SshHostId,
      request: (host: SshHost) => Uint8Array,
    ) => Effect.Effect<
      { readonly head: string; readonly body: Stream.Stream<Uint8Array, FilesError> },
      FilesError,
      Scope.Scope
    >;
  }
>()("t3/files/SshHosts") {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const sshCommand = yield* resolveSshCommand;
  const sshFolder = posix.join(yield* HostProcess.HomeDirectory, ".ssh");
  const uid = process.getuid?.() ?? null;
  const entries = new Map<SshHostId, Entry>();

  /**
   * The master behind a socket Warp's SSH wrapper made: a socket owned by this server's user.
   * A new master makes a new socket file, also at the same path. Without a birth time, as on
   * NFS, Node reports 0 or ctime and a freed inode can come back, but mtime is when it bound
   */
  const socketIdentity = Effect.fnUntraced(function* (socketPath: string) {
    const info = yield* fileSystem.lstat(socketPath).pipe(Effect.option);
    if (Option.isNone(info)) return yield* hostEnded();
    const owner = Option.getOrNull(info.value.uid);
    if (info.value.type !== "Socket" || (uid !== null && owner !== uid)) {
      return yield* new FilesError({ reason: "denied" });
    }
    const time = (date: Option.Option<Date>) => Option.getOrNull(date)?.getTime() ?? null;
    return `${info.value.dev}:${Option.getOrNull(info.value.ino)}:${time(info.value.birthtime)}:${time(info.value.mtime)}`;
  });

  const entryFor = Effect.fnUntraced(function* (socketPath: string) {
    const identity = yield* socketIdentity(socketPath);
    const hash = NodeCrypto.createHash("sha256").update(`${socketPath}\0${identity}`).digest("hex");
    const id: SshHostId = `ssh-${hash.slice(0, 16)}`;
    const existing = entries.get(id);
    if (existing !== undefined) return existing;
    const entry: Entry = {
      id,
      socketPath,
      identity,
      operations: yield* Semaphore.make(OPERATION_SLOTS),
      streams: yield* Semaphore.make(STREAM_SLOTS),
      helloLock: yield* Semaphore.make(1),
      host: null,
      ended: false,
    };
    entries.set(id, entry);
    return entry;
  });

  /** A pane reuses its socket path for `ssh a` then `ssh b`, so an id never outlives its master */
  const checkLive = Effect.fnUntraced(function* (entry: Entry) {
    if (entry.ended) return yield* hostEnded();
    const identity = yield* socketIdentity(entry.socketPath).pipe(
      Effect.catchTags({ FilesError: () => Effect.succeed(null) }),
    );
    if (identity !== entry.identity) {
      entry.ended = true;
      return yield* hostEnded();
    }
  });

  const sshArgs = (socketPath: string) => [
    "-F",
    "none",
    ...baseSshArgs(
      { alias: DESTINATION, hostname: DESTINATION, username: null, port: null },
      { batchMode: "yes" },
    ),
    "-o",
    "ControlMaster=no",
    "-o",
    `ControlPath=${socketPath.replaceAll("%", "%%")}`,
    "-o",
    "ProxyCommand=false",
    "--",
    DESTINATION,
    FilesScript.REMOTE_COMMAND,
  ];

  /** Checks the master is still the entry's right before each session, after any wait */
  const spawnSsh = (entry: Entry, input: Uint8Array) =>
    checkLive(entry).pipe(
      Effect.andThen(
        spawner.spawn(
          ChildProcess.make(sshCommand, sshArgs(entry.socketPath), {
            stdin: { stream: Stream.make(input), endOnDone: true },
            stderr: "ignore",
            forceKillAfter: "1 second",
          }),
        ),
      ),
    );

  /** Asks the master whether it's alive without opening a session */
  const isMasterAlive = Effect.fnUntraced(function* (socketPath: string) {
    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(
            sshCommand,
            [
              "-F",
              "none",
              "-o",
              `ControlPath=${socketPath.replaceAll("%", "%%")}`,
              "-O",
              "check",
              DESTINATION,
            ],
            { stdin: "ignore", stdout: "ignore", stderr: "ignore", forceKillAfter: "1 second" },
          ),
        );
        return Number(yield* child.exitCode);
      }),
    ).pipe(Effect.timeoutOption(CHECK_TIMEOUT), Effect.orElseSucceed(Option.none));
    // A master too wedged to answer isn't known to be gone
    return Option.match(exitCode, { onNone: () => true, onSome: (code) => code === 0 });
  });

  /** Exit 255 is ssh's own failure: the master is gone, or sshd refused another session */
  const isEnded = Effect.fnUntraced(function* (entry: Entry) {
    // A new master at the path ended this one, whatever the new one says
    const isSameMaster = yield* checkLive(entry).pipe(
      Effect.as(true),
      Effect.catchTags({ FilesError: () => Effect.succeed(false) }),
    );
    if (!isSameMaster) return true;
    if (yield* isMasterAlive(entry.socketPath)) return false;
    entry.ended = true;
    return true;
  });

  const collect = Effect.fnUntraced(function* (
    entry: Entry,
    input: Uint8Array,
    timeout: Duration.Duration,
  ) {
    const collected = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawnSsh(entry, input);
        let output = new Uint8Array(0);
        // Once per chunk, under the operation's span
        yield* child.stdout.pipe(
          Stream.runForEach((chunk) => {
            if (output.byteLength + chunk.byteLength > MAX_OUTPUT_BYTES) {
              return Effect.fail(failed());
            }
            output = concatBytes(output, chunk);
            return Effect.void;
          }),
        );
        return { output, exitCode: Number(yield* child.exitCode) } satisfies Collected;
      }),
    ).pipe(
      Effect.mapError((cause) => (cause._tag === "FilesError" ? cause : failed(cause))),
      Effect.timeoutOption(timeout),
    );
    if (Option.isNone(collected)) return yield* failed();
    return collected.value;
  });

  /** Retries a session sshd refused, and gives up on a master that's gone */
  const runAttempts = Effect.fnUntraced(function* <A>(
    entry: Entry,
    input: Uint8Array,
    timeout: Duration.Duration,
    parse: (output: Uint8Array) => Effect.Effect<A, FilesScript.FilesScriptError>,
  ) {
    for (let attempt = 0; ; attempt++) {
      const { output, exitCode } = yield* entry.operations.withPermits(1)(
        collect(entry, input, timeout),
      );
      const parsed = yield* parse(output).pipe(Effect.result);
      if (parsed._tag === "Success") return parsed.success;
      if (exitCode !== 255) return yield* parsed.failure;
      if (yield* isEnded(entry)) return yield* hostEnded();
      const wait = BUSY_BACKOFF[attempt];
      if (wait === undefined) return yield* failed();
      yield* Effect.sleep(wait);
    }
  });

  const helloOf = (entry: Entry) =>
    entry.helloLock.withPermits(1)(
      Effect.suspend(() =>
        entry.host !== null
          ? Effect.succeed(entry.host)
          : runAttempts(
              entry,
              FilesScript.helloRequest(),
              HELLO_TIMEOUT,
              FilesScript.parseHello,
            ).pipe(
              Effect.mapError((cause) => (cause._tag === "FilesError" ? cause : failed(cause))),
              Effect.map((tools) => {
                const host: SshHost = {
                  id: entry.id,
                  label: `${tools.user.trim()}@${tools.hostname.trim()}`,
                  home: normalizedHome(tools.home),
                  ...(tools.machineId === null ? {} : { machineId: tools.machineId }),
                  tools,
                };
                entry.host = host;
                return host;
              }),
            ),
      ),
    );

  const scanSockets = Effect.gen(function* () {
    const names = yield* fileSystem.readDirectory(sshFolder).pipe(Effect.orElseSucceed(() => []));
    return names
      .filter((name) => SESSION_NAME.test(name))
      .map((name) => posix.join(sshFolder, name));
  });

  const liveEntry = Effect.fnUntraced(function* (id: SshHostId) {
    // Ids outlive a server restart, so one the registry hasn't seen yet may still be live
    if (!entries.has(id)) {
      yield* Effect.forEach(
        yield* scanSockets,
        (socketPath) => Effect.option(entryFor(socketPath)),
        {
          concurrency: SCAN_CONCURRENCY,
        },
      );
    }
    const entry = entries.get(id);
    if (entry === undefined) return yield* hostEnded();
    yield* checkLive(entry);
    return entry;
  });

  const list: SshHosts["Service"]["list"] = Effect.gen(function* () {
    const sockets = yield* scanSockets;
    const hosts = yield* Effect.forEach(
      sockets,
      (socketPath) =>
        entryFor(socketPath).pipe(Effect.tap(checkLive), Effect.flatMap(helloOf), Effect.option),
      { concurrency: SCAN_CONCURRENCY },
    );
    // Ended masters stay known by identity, so a stale socket costs nothing on the next scan
    const live = new Set(sockets);
    for (const [id, entry] of entries) {
      if (!live.has(entry.socketPath)) entries.delete(id);
    }
    return hosts.flatMap(Option.toArray).toSorted((a, b) => a.label.localeCompare(b.label));
  }).pipe(Effect.withSpan("SshHosts.list"));

  const fromSocket: SshHosts["Service"]["fromSocket"] = Effect.fn("SshHosts.fromSocket")(
    function* (socketPath) {
      if (
        posix.dirname(socketPath) !== sshFolder ||
        !SESSION_NAME.test(posix.basename(socketPath))
      ) {
        return yield* new FilesError({ reason: "denied" });
      }
      const entry = yield* entryFor(socketPath);
      yield* checkLive(entry);
      return yield* helloOf(entry);
    },
  );

  const host: SshHosts["Service"]["host"] = Effect.fn("SshHosts.host")(function* (id) {
    return yield* helloOf(yield* liveEntry(id));
  });

  const run: SshHosts["Service"]["run"] = Effect.fn("SshHosts.run")(function* <A>(
    id: SshHostId,
    request: (host: SshHost) => Uint8Array,
    timeout: Duration.Duration,
    parse: (output: Uint8Array) => Effect.Effect<A, FilesScript.FilesScriptError>,
  ) {
    const entry = yield* liveEntry(id);
    const target = yield* helloOf(entry);
    return yield* runAttempts(entry, request(target), timeout, parse);
  });

  /** Starts ssh in `scope` and reads up to the answer's first line */
  const startStream = Effect.fnUntraced(function* (
    entry: Entry,
    input: Uint8Array,
    scope: Scope.Scope,
  ) {
    const child = yield* spawnSsh(entry, input).pipe(Scope.provide(scope));
    const pull = yield* Stream.toPull(child.stdout).pipe(Scope.provide(scope));
    let buffered = new Uint8Array(0);
    while (buffered.byteLength <= MAX_HEAD_BYTES) {
      const chunks = yield* pull.pipe(Pull.catchDone(() => Effect.succeed(null)));
      if (chunks === null) {
        return { _tag: "exited", exitCode: Number(yield* child.exitCode) } as const;
      }
      for (const chunk of chunks) buffered = concatBytes(buffered, chunk);
      const split = FilesScript.splitAnswerHead(buffered);
      if (split !== null) {
        return { _tag: "started", head: split.header, rest: split.body, pull } as const;
      }
    }
    return yield* failed();
  });

  const stream: SshHosts["Service"]["stream"] = Effect.fn("SshHosts.stream")(
    function* (id, request) {
      const entry = yield* liveEntry(id);
      const input = request(yield* helloOf(entry));
      // Closed by the body when it ends, or by the caller's scope on an abort
      const streamScope = yield* Scope.fork(yield* Effect.scope, "sequential");
      return yield* Effect.gen(function* () {
        // A client that gives up while waiting for a slot stops waiting
        yield* Effect.acquireRelease(entry.streams.take(1), () => entry.streams.release(1), {
          interruptible: true,
        }).pipe(Scope.provide(streamScope));
        for (let attempt = 0; ; attempt++) {
          const attemptScope = yield* Scope.fork(streamScope, "sequential");
          const started = yield* startStream(entry, input, attemptScope).pipe(
            Effect.mapError((cause) => (cause._tag === "FilesError" ? cause : failed(cause))),
            Effect.timeoutOption(FIRST_BYTE_TIMEOUT),
          );
          if (Option.isNone(started)) return yield* failed();
          if (started.value._tag === "started") {
            const { head, rest, pull } = started.value;
            const body = Stream.concat(
              Stream.make(rest),
              Stream.fromPull(Effect.succeed(pull)),
            ).pipe(
              Stream.filter((chunk) => chunk.byteLength > 0),
              Stream.mapError(failed),
              Stream.ensuring(Scope.close(streamScope, Exit.void)),
            );
            return { head, body };
          }
          yield* Scope.close(attemptScope, Exit.void);
          if (started.value.exitCode !== 255) return yield* failed();
          if (yield* isEnded(entry)) return yield* hostEnded();
          const wait = BUSY_BACKOFF[attempt];
          if (wait === undefined) return yield* failed();
          yield* Effect.sleep(wait);
        }
      }).pipe(Effect.onError(() => Scope.close(streamScope, Exit.void)));
    },
  );

  return SshHosts.of({ list, fromSocket, host, run, stream });
});

export const layer = Layer.effect(SshHosts, make);
