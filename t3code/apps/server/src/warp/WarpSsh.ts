// @effect-diagnostics-next-line nodeBuiltinImport:off -- remote paths follow POSIX rules whatever this server runs on
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { baseSshArgs, resolveSshCommand } from "@t3tools/ssh/command";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { ResolvedPath } from "./WarpFiles.ts";

const posix = NodePath.posix;

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FOLDER_ENTRIES = 5000;
// Room for the header line before a file's bytes
const MAX_OUTPUT_BYTES = MAX_FILE_BYTES + 64 * 1024;
const RESOLVE_TIMEOUT = Duration.seconds(10);
const TRANSFER_TIMEOUT = Duration.seconds(30);
// The master ignores the destination, and the ProxyCommand keeps ssh from resolving it
const DESTINATION = "t3-warp-ssh";
const SESSION_NAME = /^\d{1,20}$/;

/**
 * The one program every invocation runs, read from stdin. The data after it on stdin is the
 * operation and its values, one per line, then a file's bytes to EOF for a write. Paths are
 * absolute and have no newline, which the server checks
 */
export const REMOTE_SCRIPT = `LC_ALL=C
export LC_ALL
fail() { printf 'error %s\\n' "$1"; exit 0; }
size_of() { wc -c < "$1" | tr -d ' '; }
IFS= read -r op || exit 0
case $op in
stat)
  IFS= read -r count
  i=0
  while [ "$i" -lt "$count" ] && IFS= read -r p; do
    if [ -d "$p" ]; then echo d; elif [ -e "$p" ]; then echo f; else echo -; fi
    i=$((i + 1))
  done
  ;;
read)
  IFS= read -r p
  if [ -d "$p" ]; then
    { [ -r "$p" ] && [ -x "$p" ]; } || fail denied
    echo dir
    n=0
    for f in "$p"/* "$p"/.[!.]* "$p"/..?*; do
      { [ -e "$f" ] || [ -L "$f" ]; } || continue
      name=\${f##*/}
      case $name in *'
'*) continue ;; esac
      n=$((n + 1))
      [ "$n" -gt ${MAX_FOLDER_ENTRIES} ] && break
      if [ -d "$f" ]; then printf 'd %s\\n' "$name"; else printf 'f %s\\n' "$name"; fi
    done
    exit 0
  fi
  [ -e "$p" ] || fail missing
  [ -f "$p" ] || fail not-file
  [ -r "$p" ] || fail denied
  [ "$(size_of "$p")" -le ${MAX_FILE_BYTES} ] || fail too-large
  version=$(cksum < "$p") || fail denied
  printf 'file %s\\n' "$version"
  cat "$p"
  ;;
write)
  IFS= read -r p
  IFS= read -r version
  IFS= read -r length
  [ -e "$p" ] || fail missing
  [ -f "$p" ] || fail not-file
  [ -w "$p" ] || fail denied
  dir=\${p%/*}
  [ -w "\${dir:-/}" ] || dir=\${TMPDIR:-/tmp}
  tmp=$(mktemp "\${dir:-/}/.t3-warp-save.XXXXXX") || fail staging
  trap 'rm -f "$tmp"' EXIT
  # dash skips EXIT traps when a signal kills it, like SIGPIPE from a dropped channel
  trap 'exit 1' HUP PIPE TERM
  cat > "$tmp" || fail staging
  [ "$(size_of "$tmp")" = "$length" ] || fail short
  current=$(cksum < "$p") || fail denied
  if [ "$current" != "$version" ]; then
    printf 'conflict %s\\n' "$current"
    [ "$(size_of "$p")" -le ${MAX_FILE_BYTES} ] && cat "$p"
    exit 0
  fi
  cat "$tmp" > "$p" || fail write-failed
  printf 'saved %s\\n' "$(cksum < "$p")"
  ;;
esac
`;

const encoder = new TextEncoder();
const SCRIPT_BYTES = encoder.encode(REMOTE_SCRIPT);

/**
 * The remote command, the same for every request. Every remote login shell (sh, bash, zsh,
 * fish, csh) passes the single-quoted part to sh unchanged, and `dd bs=1` reads exactly the
 * script, leaving the data on stdin
 */
export const REMOTE_COMMAND = `sh -c 'eval "$(dd bs=1 count=${SCRIPT_BYTES.byteLength} 2>/dev/null)"'`;

const WarpSshErrorReason = Schema.Literals([
  "invalid-socket",
  "ended",
  "moved",
  "missing",
  "not-file",
  "denied",
  "too-large",
  "binary",
  "failed",
]);
export type WarpSshErrorReason = typeof WarpSshErrorReason.Type;

export class WarpSshError extends Schema.TaggedError<WarpSshError>()("WarpSshError", {
  reason: WarpSshErrorReason,
  message: Schema.String,
}) {}

const isWarpSshError = Schema.is(WarpSshError);

const fail = (reason: WarpSshErrorReason, message: string) =>
  Effect.fail(new WarpSshError({ reason, message }));

type RemoteFolderEntry = { readonly name: string; readonly isDir: boolean };

export type RemoteRead =
  | {
      readonly kind: "file";
      readonly contents: string;
      readonly version: string;
      /** The SSH connection it was read through, which a save must still go through */
      readonly connection: string;
    }
  | { readonly kind: "folder"; readonly entries: ReadonlyArray<RemoteFolderEntry> };

export type RemoteWrite =
  | { readonly status: "saved"; readonly version: string }
  | { readonly status: "conflict"; readonly version: string; readonly current: string | null };

/** Checks a path from the browser before it reaches the remote script */
export const isRemotePath = (path: string) =>
  path.startsWith("/") && !path.includes("\n") && !path.includes("\0");

/**
 * Where a path from remote output points: `~` against the remote home, relative paths against
 * the block's remote folder. Null when it can't be sent to the remote script
 */
function remoteAbsolutePath(cwd: string, home: string | null, candidate: string): string | null {
  if (candidate === "") return null;
  const isHome = candidate === "~" || candidate.startsWith("~/");
  if (isHome && home === null) return null;
  const absolutePath = isHome
    ? posix.resolve(home!, candidate.slice(2))
    : posix.resolve(cwd, candidate);
  return isRemotePath(absolutePath) ? absolutePath : null;
}

/** The text after a header line, or null when it isn't UTF-8, like a binary file */
const decodeText = (bytes: Uint8Array): string | null => {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
};

/** The output's first line and the bytes after it */
const splitHeader = (output: Uint8Array) => {
  const end = output.indexOf(10);
  const headerEnd = end < 0 ? output.byteLength : end;
  return {
    header: new TextDecoder().decode(output.subarray(0, headerEnd)),
    body: output.subarray(Math.min(headerEnd + 1, output.byteLength)),
  };
};

const scriptError = (header: string, path: string) => {
  const code = header.slice("error ".length);
  switch (code) {
    case "missing":
      return fail("missing", `${path} doesn't exist.`);
    case "not-file":
      return fail("not-file", `${path} isn't a regular file.`);
    case "denied":
      return fail("denied", `Permission denied: ${path}`);
    case "too-large":
      return fail("too-large", `${path} is larger than 5 MiB.`);
    case "short":
      return fail("failed", "The file didn't arrive whole, so nothing was written.");
    case "staging":
      return fail("failed", "Couldn't make a temporary file on the remote machine.");
    default:
      return fail("failed", `Couldn't write ${path}.`);
  }
};

export class WarpSsh extends Context.Service<
  WarpSsh,
  {
    /** The paths under the mouse in a Warpified SSH session's output that exist on its host */
    readonly resolvePaths: (input: {
      readonly socketPath: string;
      readonly cwd: string;
      readonly home: string | null;
      readonly candidates: ReadonlyArray<string>;
    }) => Effect.Effect<ReadonlyArray<ResolvedPath>, WarpSshError>;
    readonly read: (socketPath: string, path: string) => Effect.Effect<RemoteRead, WarpSshError>;
    /** Writes only if the file still has `version`, the one its read or last save returned */
    readonly write: (input: {
      readonly socketPath: string;
      readonly path: string;
      readonly version: string;
      /** The connection the file was read through. Another one, like a new master at the same
       * socket path after an ssh to a host with the same user and hostname, refuses the save */
      readonly connection: string;
      readonly contents: string;
    }) => Effect.Effect<RemoteWrite, WarpSshError>;
  }
>()("t3/warp/WarpSsh") {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const sshCommand = yield* resolveSshCommand;
  const sshFolder = posix.join(yield* HostProcess.HomeDirectory, ".ssh");
  const uid = process.getuid?.() ?? null;

  /**
   * A ControlMaster socket Warp's SSH wrapper made: `~/.ssh/<session id>`, a socket owned by
   * this server's user. A missing one means the SSH session ended. Returns an id for the master
   * behind it: a new one makes a new socket file, also at the same path
   */
  const checkSocket = Effect.fnUntraced(function* (socketPath: string) {
    if (posix.dirname(socketPath) !== sshFolder || !SESSION_NAME.test(posix.basename(socketPath))) {
      return yield* fail("invalid-socket", "That isn't a Warp SSH session.");
    }
    const info = yield* fileSystem.lstat(socketPath).pipe(Effect.option);
    if (Option.isNone(info)) {
      return yield* fail("ended", "The SSH session ended. Open the file again from a live one.");
    }
    const owner = Option.getOrNull(info.value.uid);
    if (info.value.type !== "Socket" || (uid !== null && owner !== uid)) {
      return yield* fail("invalid-socket", "That isn't a Warp SSH session.");
    }
    // Without a birth time, as on NFS, Node reports 0 or ctime, and a freed inode can come back.
    // A socket's mtime is when its master bound it
    const time = (date: Option.Option<Date>) => Option.getOrNull(date)?.getTime() ?? null;
    return `${info.value.dev}:${Option.getOrNull(info.value.ino)}:${time(info.value.birthtime)}:${time(info.value.mtime)}`;
  });

  const runInScope = Effect.fnUntraced(function* (
    socketPath: string,
    input: Uint8Array,
    scope: Scope.Scope,
  ) {
    const args = [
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
      REMOTE_COMMAND,
    ];
    const child = yield* spawner
      .spawn(
        ChildProcess.make(sshCommand, args, {
          forceKillAfter: "1 second",
          stdin: { stream: Stream.make(input), endOnDone: true },
        }),
      )
      .pipe(Effect.provideService(Scope.Scope, scope));
    const chunks: Uint8Array[] = [];
    let outputBytes = 0;
    let stderr = "";
    const [, , exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(
          Stream.runForEach((chunk) => {
            outputBytes += chunk.byteLength;
            if (outputBytes > MAX_OUTPUT_BYTES) {
              return fail("too-large", "The remote machine sent more than 5 MiB.");
            }
            chunks.push(chunk);
            return Effect.void;
          }),
        ),
        child.stderr.pipe(
          Stream.decodeText(),
          Stream.runForEach((text) =>
            Effect.sync(() => {
              stderr = (stderr + text).slice(-2000);
            }),
          ),
        ),
        child.exitCode.pipe(Effect.map(Number)),
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) {
      // ssh's own failures exit 255: a master that's gone, or sshd refusing another session
      return yield* exitCode === 255
        ? fail(
            "ended",
            "The SSH session ended or refused a new connection. Open the file again from a live one.",
          )
        : fail("failed", stderr.trim() || `The remote command failed (exit ${exitCode}).`);
    }
    const output = new Uint8Array(outputBytes);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  });

  /** Runs the remote script with `data` after it on stdin, through the session's own connection */
  const run = Effect.fnUntraced(function* (
    socketPath: string,
    data: Uint8Array,
    timeout: Duration.Duration,
    expectedConnection?: string,
  ) {
    const connection = yield* checkSocket(socketPath);
    if (expectedConnection !== undefined && connection !== expectedConnection) {
      return yield* fail(
        "moved",
        "This file was read over an earlier SSH session. Choose whether to save it over this one.",
      );
    }
    const input = new Uint8Array(SCRIPT_BYTES.byteLength + data.byteLength);
    input.set(SCRIPT_BYTES);
    input.set(data, SCRIPT_BYTES.byteLength);
    const output = yield* Effect.scopedWith((scope) => runInScope(socketPath, input, scope)).pipe(
      Effect.mapError((cause) =>
        isWarpSshError(cause)
          ? cause
          : new WarpSshError({ reason: "failed", message: `Couldn't run ssh: ${cause.message}` }),
      ),
      Effect.timeoutOption(timeout),
    );
    if (Option.isNone(output)) {
      return yield* fail("failed", "The remote machine didn't answer in time.");
    }
    return { output: output.value, connection };
  });

  const resolvePaths: WarpSsh["Service"]["resolvePaths"] = Effect.fn("WarpSsh.resolvePaths")(
    function* ({ socketPath, cwd, home, candidates }) {
      const absolutePaths = candidates.map((candidate) => remoteAbsolutePath(cwd, home, candidate));
      const unique = [...new Set(absolutePaths.filter((path) => path !== null))];
      if (unique.length === 0) return absolutePaths.map(() => null);
      const { output } = yield* run(
        socketPath,
        encoder.encode(`stat\n${unique.length}\n${unique.map((path) => `${path}\n`).join("")}`),
        RESOLVE_TIMEOUT,
      );
      const kinds = new TextDecoder().decode(output).split("\n");
      const byPath = new Map(unique.map((path, index) => [path, kinds[index]]));
      return absolutePaths.map((absolutePath) => {
        const kind = absolutePath === null ? undefined : byPath.get(absolutePath);
        return absolutePath !== null && (kind === "d" || kind === "f")
          ? { absolutePath, isDir: kind === "d" }
          : null;
      });
    },
  );

  const read: WarpSsh["Service"]["read"] = Effect.fn("WarpSsh.read")(function* (socketPath, path) {
    const { output, connection } = yield* run(
      socketPath,
      encoder.encode(`read\n${path}\n`),
      TRANSFER_TIMEOUT,
    );
    const { header, body } = splitHeader(output);
    if (header === "dir") {
      const entries = new TextDecoder()
        .decode(body)
        .split("\n")
        .flatMap((line) =>
          /^[df] ./.test(line) ? [{ name: line.slice(2), isDir: line[0] === "d" }] : [],
        )
        .toSorted((a, b) =>
          a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1,
        );
      return { kind: "folder", entries } satisfies RemoteRead;
    }
    if (header.startsWith("file ")) {
      const contents = decodeText(body);
      if (contents === null) return yield* fail("binary", `${path} isn't a text file.`);
      return {
        kind: "file",
        contents,
        version: header.slice("file ".length),
        connection,
      } satisfies RemoteRead;
    }
    return yield* scriptError(header, path);
  });

  const write: WarpSsh["Service"]["write"] = Effect.fn("WarpSsh.write")(function* ({
    socketPath,
    path,
    version,
    connection,
    contents,
  }) {
    const bytes = encoder.encode(contents);
    const head = encoder.encode(`write\n${path}\n${version}\n${bytes.byteLength}\n`);
    const data = new Uint8Array(head.byteLength + bytes.byteLength);
    data.set(head);
    data.set(bytes, head.byteLength);
    const { output } = yield* run(socketPath, data, TRANSFER_TIMEOUT, connection);
    const { header, body } = splitHeader(output);
    if (header.startsWith("saved ")) {
      return { status: "saved", version: header.slice("saved ".length) } satisfies RemoteWrite;
    }
    if (header.startsWith("conflict ")) {
      return {
        status: "conflict",
        version: header.slice("conflict ".length),
        current: decodeText(body),
      } satisfies RemoteWrite;
    }
    return yield* scriptError(header, path);
  });

  return WarpSsh.of({ resolvePaths, read, write });
});

export const layer = Layer.effect(WarpSsh, make);
