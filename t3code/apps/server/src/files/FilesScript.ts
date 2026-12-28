import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** Printed first, so whatever a login shell's rc files print before it can be dropped */
const SCRIPT_MARKER = "t3-files-script-1f0c9e2a";
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 400;

/**
 * The one POSIX sh program every invocation runs, read from stdin, then the operation, the host's
 * mtime tool, a search time limit and the operation's values, one per line. Answers frame
 * themselves, so tools' exit codes are ignored. Searches walk `.` from the root and skip `.git`,
 * `node_modules` and names with a newline
 */
const SCRIPT = `LC_ALL=C
export LC_ALL
# rc-file output may not end its last line
printf '\\n%s\\n' '${SCRIPT_MARKER}'
nl='
'
fail() { printf 'error %s\\n' "$1"; exit 0; }
enter() {
  [ -d "$1" ] || fail missing
  cd "$1" 2>/dev/null || fail denied
}
size_of() { wc -c < "$1" 2>/dev/null | tr -d ' '; }
IFS= read -r op || exit 0
IFS= read -r mt
IFS= read -r secs
to=
case $secs in [1-9]*) to="timeout $secs" ;; esac
mtime_of() {
  case $mt in
  stat-c) stat -c %Y "$1" ;;
  stat-f) stat -f %m "$1" ;;
  date-r) date -r "$1" +%s ;;
  *) echo 0 ;;
  esac 2>/dev/null
}
# Sets s to the size and v to the version: cksum's CRC and size up to max bytes, past it size and
# mtime, so a large file isn't read twice
version_of() {
  s=$(size_of "$1")
  [ -n "$s" ] || return 1
  if [ "$s" -gt "$max" ]; then
    t=$(mtime_of "$1")
    v="m $s \${t:-0}"
  else
    v=$(cksum < "$1") || return 1
  fi
}
# Stops a search that outran its time limit short of its cap, so the answer says it's partial
timed_out() { [ -n "$to" ] && [ $(($(date +%s) - started)) -ge "$secs" ]; }
case $op in
hello)
  u=$(id -un 2>/dev/null) || u=$(whoami 2>/dev/null)
  printf '%s\\n' "$u" "$(uname -n 2>/dev/null)" "$HOME" "$(uname -s 2>/dev/null)"
  # Host keys too, since a VM cloned from another can keep its machine-id
  m=$({ cat /etc/machine-id /var/lib/dbus/machine-id /etc/ssh/ssh_host_*_key.pub
    /usr/sbin/ioreg -rd1 -c IOPlatformExpertDevice | grep IOPlatformUUID; } 2>/dev/null | cksum)
  case $m in *" 0") m= ;; esac
  printf '%s\\n' "$m"
  if command -v rg >/dev/null 2>&1; then echo 1; else echo 0; fi
  if timeout 1 true >/dev/null 2>&1; then echo 1; else echo 0; fi
  if stat -c %Y / >/dev/null 2>&1; then echo stat-c
  elif stat -f %m / >/dev/null 2>&1; then echo stat-f
  elif date -r / +%s >/dev/null 2>&1; then echo date-r
  else echo none; fi
  echo end
  ;;
preview-folder)
  IFS= read -r p
  IFS= read -r h
  # Without -ef every check below reads as false and the folder would always be claimed
  [ / -ef / ] 2>/dev/null || fail missing
  r=$(cd "$p" 2>/dev/null && pwd -P) || fail missing
  h=$(cd "$h" 2>/dev/null && pwd -P) || fail missing
  # Identity also catches symlinks and letter-case aliases on case-insensitive disks
  while :; do
    if [ "$r" -ef "$h" ]; then printf 'exact\\nend\\n'; exit 0; fi
    [ "$h" = / ] && break
    h=\${h%/*}
    [ -n "$h" ] || h=/
  done
  printf 'folder\\n%s\\nend\\n' "$r"
  ;;
stat)
  IFS= read -r count
  i=0
  while [ "$i" -lt "$count" ] && IFS= read -r p; do
    if [ -d "$p" ]; then echo d; elif [ -e "$p" ]; then echo f; else echo -; fi
    i=$((i + 1))
  done
  echo end
  ;;
list)
  IFS= read -r max
  IFS= read -r count
  i=0
  while [ "$i" -lt "$count" ] && IFS= read -r p; do
    t=0
    if [ ! -d "$p" ]; then
      printf 'error %s missing\\n' "$i"
    elif [ ! -r "$p" ] || [ ! -x "$p" ]; then
      printf 'error %s denied\\n' "$i"
    else
      printf 'dir %s\\n' "$i"
      n=0
      for f in "$p"/* "$p"/.[!.]* "$p"/..?*; do
        { [ -e "$f" ] || [ -L "$f" ]; } || continue
        name=\${f##*/}
        case $name in *"$nl"*) continue ;; esac
        if [ "$n" -ge "$max" ]; then t=1; break; fi
        n=$((n + 1))
        if [ -L "$f" ] && [ -d "$f" ]; then printf 'l %s\\n' "$name"
        elif [ -d "$f" ]; then printf 'd %s\\n' "$name"
        else printf 'f %s\\n' "$name"; fi
      done
    fi
    printf 'end %s %s\\n' "$i" "$t"
    i=$((i + 1))
  done
  ;;
read)
  IFS= read -r p
  IFS= read -r max
  [ -e "$p" ] || fail missing
  [ -f "$p" ] || fail not-file
  [ -r "$p" ] || fail denied
  version_of "$p" || fail denied
  w=0
  [ -w "$p" ] && w=1
  c=$s
  [ "$c" -gt "$max" ] && c=$max
  printf 'file %s %s %s %s\\n' "$w" "$s" "$c" "$v"
  # BSD head fails on -c 0
  [ "$c" -eq 0 ] || head -c "$c" < "$p"
  ;;
bytes)
  IFS= read -r p
  IFS= read -r first
  IFS= read -r last
  IFS= read -r body
  IFS= read -r within
  [ -e "$p" ] || fail missing
  # A FIFO or a device would never end
  [ -f "$p" ] || fail not-file
  [ -r "$p" ] || fail denied
  # A folder claim serves only what's really under its folder
  if [ -n "$within" ]; then
    [ -L "$p" ] && fail denied
    d=$(cd "\${p%/*}/" 2>/dev/null && pwd -P) || fail missing
    r=$(cd "$within" 2>/dev/null && pwd -P) || fail missing
    # The claim holds the folder's real path, so a folder swapped for a symlink since is refused
    [ "$r" = "$within" ] || fail denied
    case $d/ in "\${r%/}"/*) ;; *) fail denied ;; esac
    relative=\${d#"\${r%/}"}
    case $relative/ in */.*) fail denied ;; esac
  fi
  s=$(size_of "$p")
  [ -n "$s" ] || fail denied
  if [ -z "$first" ] && [ -z "$last" ]; then
    a=0
    c=$s
  elif [ -z "$first" ]; then
    if [ "$s" -eq 0 ] || [ "$last" -eq 0 ]; then printf 'unsatisfiable %s\\n' "$s"; exit 0; fi
    if [ "$last" -ge "$s" ]; then a=0; else a=$((s - last)); fi
    c=$((s - a))
  elif [ "$first" -ge "$s" ]; then
    printf 'unsatisfiable %s\\n' "$s"
    exit 0
  else
    a=$first
    if [ -z "$last" ] || [ "$last" -ge "$s" ]; then c=$((s - a)); else c=$((last - a + 1)); fi
  fi
  t=$(mtime_of "$p")
  printf 'bytes %s %s %s %s\\n' "$s" "\${t:-0}" "$a" "$c"
  [ "$body" = 0 ] || [ "$c" -eq 0 ] || tail -c "+$((a + 1))" < "$p" | head -c "$c"
  ;;
write)
  IFS= read -r p
  IFS= read -r expected
  IFS= read -r max
  IFS= read -r keepbom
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
  bom=$(printf '\\357\\273\\277')
  if [ "$keepbom" = 1 ] && [ "$(head -c 3 "$p" 2>/dev/null)" = "$bom" ]; then
    printf '%s' "$bom" > "$tmp" || fail staging
    length=$((length + 3))
  fi
  cat >> "$tmp" || fail staging
  [ "$(size_of "$tmp")" = "$length" ] || fail short
  version_of "$p" || fail denied
  if [ "$v" != "$expected" ]; then
    case $v in
    m*) printf 'conflict - %s\\n' "$v" ;;
    *)
      printf 'conflict %s %s\\n' "$s" "$v"
      [ "$s" -eq 0 ] || head -c "$s" < "$p"
      ;;
    esac
    exit 0
  fi
  case $v in m*) fail too-large ;; esac
  cat "$tmp" > "$p" || fail write-failed
  version_of "$p" || fail denied
  printf 'saved %s\\n' "$v"
  ;;
find)
  IFS= read -r root
  IFS= read -r mode
  IFS= read -r pattern
  IFS= read -r max
  enter "$root"
  [ -z "$to" ] || started=$(date +%s)
  case $mode in path) match=-path ;; *) match=-name ;; esac
  $to find . \\( -name .git -o -name node_modules -o -name "*$nl*" \\) -prune -o "$match" "$pattern" -print 2>/dev/null | {
    n=0
    t=0
    while IFS= read -r p; do
      [ "$p" = . ] && continue
      if [ "$n" -ge "$max" ]; then t=1; break; fi
      n=$((n + 1))
      if [ -d "$p" ]; then printf 'd %s\\n' "$p"; else printf 'f %s\\n' "$p"; fi
    done
    timed_out && t=1
    printf 'end %s\\n' "$t"
  }
  ;;
grep)
  IFS= read -r root
  IFS= read -r query
  IFS= read -r flags
  IFS= read -r max
  enter "$root"
  [ -z "$to" ] || started=$(date +%s)
  set --
  case $flags in
  *r*)
    case $flags in *i*) set -- -i ;; *) set -- -s ;; esac
    case $flags in *w*) set -- "$@" -w ;; esac
    case $flags in *E*) ;; *) set -- "$@" -F ;; esac
    # rg wraps each match in bytes 1 and 2, so its own engine finds the ranges
    so=$(printf '\\001')
    eo=$(printf '\\002')
    printf 'rg\\n'
    $to rg --no-config --hidden --no-ignore -g '!.git' -g '!node_modules' -g "!*$nl*" -0 -n --no-heading --color never -M ${MAX_LINE_BYTES} --max-columns-preview -r "$so\\\${0}$eo" "$@" -e "$query" -- . 2>/dev/null | head -n "$((max + 1))"
    if timed_out; then printf 'end 1\\n'; else printf 'end 0\\n'; fi
    ;;
  *)
    case $flags in *i*) set -- -i ;; esac
    case $flags in *w*) set -- "$@" -w ;; esac
    case $flags in *E*) set -- "$@" -E ;; *) set -- "$@" -F ;; esac
    $to find . \\( -name .git -o -name node_modules -o -name "*$nl*" \\) -prune -o -type f -exec grep -l -I "$@" -e "$query" -- {} + 2>/dev/null | {
      n=0
      t=0
      while IFS= read -r f; do
        if [ "$n" -ge "$max" ]; then t=1; break; fi
        left=$((max - n))
        lines=$(grep -n "$@" -e "$query" -- "$f" 2>/dev/null | head -n "$((left + 1))" | cut -c 1-${MAX_LINE_BYTES + 12})
        [ -n "$lines" ] || continue
        c=$(printf '%s\\n' "$lines" | wc -l | tr -d ' ')
        printf 'file %s\\n' "$f"
        if [ "$c" -gt "$left" ]; then
          printf '%s\\n' "$lines" | head -n "$left"
          t=1
          break
        fi
        printf '%s\\n' "$lines"
        n=$((n + c))
      done
      timed_out && t=1
      printf 'end %s\\n' "$t"
    }
    ;;
  esac
  ;;
esac
`;

const encoder = new TextEncoder();
const SCRIPT_BYTES = encoder.encode(SCRIPT);
const MARKER_LINE = encoder.encode(`${SCRIPT_MARKER}\n`);

/**
 * The remote command, the same for every request. Every login shell passes the single-quoted
 * part to sh unchanged, and `dd bs=1` reads exactly the script, leaving the data on stdin
 */
export const REMOTE_COMMAND = `sh -c 'eval "$(dd bs=1 count=${SCRIPT_BYTES.byteLength} 2>/dev/null)"'`;

export const ScriptErrorCode = Schema.Literals([
  "missing",
  "not-file",
  "denied",
  "too-large",
  "failed",
]);
export type ScriptErrorCode = typeof ScriptErrorCode.Type;

export class FilesScriptError extends Schema.TaggedError<FilesScriptError>()("FilesScriptError", {
  code: ScriptErrorCode,
  /** The stage that failed: the run itself or its answer */
  stage: Schema.Literals(["run", "timeout", "answer"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.stage === "timeout"
      ? "The file script didn't finish in time."
      : `The file script failed (${this.code}).`;
  }
}

const isFilesScriptError = Schema.is(FilesScriptError);

/** How `hello` found a host's way to read a file's mtime, which POSIX lacks */
export type MtimeTool = "stat-c" | "stat-f" | "date-r" | "none";

/** The script and its data, as one stdin */
const scriptInput = (
  op: string,
  lines: ReadonlyArray<string>,
  options?: {
    readonly mtime?: MtimeTool;
    readonly timeoutSeconds?: number;
    readonly bytes?: Uint8Array;
  },
) => {
  const header = [op, options?.mtime ?? "none", String(options?.timeoutSeconds ?? 0)];
  const data = encoder.encode([...header, ...lines].map((line) => `${line}\n`).join(""));
  const bytes = options?.bytes ?? new Uint8Array();
  const input = new Uint8Array(SCRIPT_BYTES.byteLength + data.byteLength + bytes.byteLength);
  input.set(SCRIPT_BYTES);
  input.set(data, SCRIPT_BYTES.byteLength);
  input.set(bytes, SCRIPT_BYTES.byteLength + data.byteLength);
  return input;
};

export const helloRequest = () => scriptInput("hello", []);

export const previewFolderRequest = (folder: string, home: string) =>
  scriptInput("preview-folder", [folder, home]);

export const statRequest = (paths: ReadonlyArray<string>) =>
  scriptInput("stat", [String(paths.length), ...paths]);

export const listRequest = (paths: ReadonlyArray<string>, max: number) =>
  scriptInput("list", [String(max), String(paths.length), ...paths]);

export const readRequest = (path: string, max: number, mtime: MtimeTool) =>
  scriptInput("read", [path, String(max)], { mtime });

/**
 * An HTTP range's ends, a suffix length when only `last` is given. `headOnly` answers without the
 * bytes, and `within` refuses a file whose real folder isn't under that one
 */
export const bytesRequest = (
  path: string,
  range: { readonly first?: number; readonly last?: number },
  mtime: MtimeTool,
  options?: { readonly headOnly?: boolean; readonly within?: string },
) =>
  scriptInput(
    "bytes",
    [
      path,
      String(range.first ?? ""),
      String(range.last ?? ""),
      options?.headOnly ? "0" : "1",
      options?.within ?? "",
    ],
    { mtime },
  );

const UTF8_BOM = "﻿";

/** A file that starts with a BOM keeps it unless the new text brings its own, as on this machine */
export const writeRequest = (input: {
  readonly path: string;
  readonly expectedVersion: string;
  readonly max: number;
  readonly contents: string;
  readonly mtime: MtimeTool;
}) => {
  const bytes = encoder.encode(input.contents);
  return scriptInput(
    "write",
    [
      input.path,
      input.expectedVersion,
      String(input.max),
      input.contents.startsWith(UTF8_BOM) ? "0" : "1",
      String(bytes.byteLength),
    ],
    { mtime: input.mtime, bytes },
  );
};

/**
 * A substring glob for find's `-name` or `-path`, case-insensitive for ASCII letters. Under
 * LC_ALL=C a bracket holds bytes, so `[éÉ]` would match any name sharing a byte with them
 */
const nameGlob = (query: string) =>
  `*${Array.from(query, (char) => {
    if ("*?[\\".includes(char)) return `\\${char}`;
    return /^[a-z]$/i.test(char) ? `[${char.toLowerCase()}${char.toUpperCase()}]` : char;
  }).join("")}*`;

export const findRequest = (input: {
  readonly root: string;
  readonly query: string;
  readonly max: number;
  /** Run under `timeout`, on hosts that have one */
  readonly timeoutSeconds?: number;
}) =>
  scriptInput(
    "find",
    [
      input.root,
      input.query.includes("/") ? "path" : "name",
      nameGlob(input.query),
      String(input.max),
    ],
    input.timeoutSeconds === undefined ? undefined : { timeoutSeconds: input.timeoutSeconds },
  );

export const grepRequest = (input: {
  readonly root: string;
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly useRegex: boolean;
  readonly useRg: boolean;
  readonly max: number;
  readonly timeoutSeconds?: number;
}) =>
  scriptInput(
    "grep",
    [
      input.root,
      input.query,
      `${input.caseSensitive ? "" : "i"}${input.wholeWord ? "w" : ""}${input.useRegex ? "E" : ""}${input.useRg ? "r" : ""}`,
      String(input.max),
    ],
    input.timeoutSeconds === undefined ? undefined : { timeoutSeconds: input.timeoutSeconds },
  );

const fatalDecoder = new TextDecoder("utf-8", { fatal: true });
const lenientDecoder = new TextDecoder("utf-8");

/** Names that aren't UTF-8 are dropped */
const decodePath = (bytes: Uint8Array) => {
  try {
    return fatalDecoder.decode(bytes);
  } catch {
    return null;
  }
};

/** The answer: everything after the marker line */
const afterMarker = (output: Uint8Array) => {
  const buffer = Buffer.from(output.buffer, output.byteOffset, output.byteLength);
  let index = buffer.indexOf(MARKER_LINE);
  while (index > 0 && output[index - 1] !== 10) index = buffer.indexOf(MARKER_LINE, index + 1);
  return index === -1 ? null : output.subarray(index + MARKER_LINE.byteLength);
};

/** The answer's lines after the marker, without the trailing newline */
const answerLines = (output: Uint8Array) => {
  const answer = afterMarker(output);
  if (answer === null) return null;
  const lines: Array<Uint8Array> = [];
  let start = 0;
  for (let index = answer.indexOf(10); index !== -1; index = answer.indexOf(10, start)) {
    lines.push(answer.subarray(start, index));
    start = index + 1;
  }
  return lines;
};

/** An answer's first line and the bytes after it */
const splitHeader = (answer: Uint8Array) => {
  const end = answer.indexOf(10);
  if (end === -1) return null;
  return { header: lenientDecoder.decode(answer.subarray(0, end)), body: answer.subarray(end + 1) };
};

const failedAnswer = () => new FilesScriptError({ code: "failed", stage: "answer" });

const scriptErrorCode = (line: string): ScriptErrorCode | null => {
  if (!line.startsWith("error ")) return null;
  const code = line.slice("error ".length);
  return code === "missing" || code === "denied" || code === "not-file" || code === "too-large"
    ? code
    : "failed";
};

const failIfError = (line: string) => {
  const code = scriptErrorCode(line);
  return code === null ? Effect.void : Effect.fail(new FilesScriptError({ code, stage: "answer" }));
};

/** `end <0|1>` closes every multi-line answer; one without it failed */
const endOf = (lines: ReadonlyArray<Uint8Array>) => {
  const last = lines.at(-1);
  const text = last === undefined ? "" : lenientDecoder.decode(last);
  return text === "end 0" || text === "end 1" ? { truncated: text === "end 1" } : null;
};

const NUMBER = /^\d+$/;
const HOSTNAME = /^[A-Za-z0-9._-]+$/;
const CKSUM = /^\d+ \d+$/;

export type HostHello = {
  readonly user: string;
  readonly hostname: string;
  readonly home: string;
  readonly os: string;
  /** `cksum` of the host's machine-id, SSH host keys or hardware UUID, null when it has none */
  readonly machineId: string | null;
  readonly rg: boolean;
  readonly timeout: boolean;
  readonly mtime: MtimeTool;
};

export const parseHello = Effect.fn("FilesScript.parseHello")(function* (output: Uint8Array) {
  const lines = answerLines(output)?.map((line) => lenientDecoder.decode(line));
  if (lines?.length !== 9 || lines[8] !== "end") return yield* failedAnswer();
  const [user = "", hostname = "", home = "", os = "", machineId = "", rg, timeout, mtime = ""] =
    lines;
  // The hostname labels the host in `t3-ssh://` links and matches an ended session to a live one
  if (!HOSTNAME.test(hostname)) return yield* failedAnswer();
  return {
    user,
    hostname,
    home,
    os,
    machineId: CKSUM.test(machineId) ? machineId : null,
    rg: rg === "1",
    timeout: timeout === "1",
    mtime: mtime === "stat-c" || mtime === "stat-f" || mtime === "date-r" ? mtime : "none",
  } satisfies HostHello;
});

export const parsePreviewFolder = Effect.fn("FilesScript.parsePreviewFolder")(function* (
  output: Uint8Array,
) {
  const lines = answerLines(output)?.map((line) => lenientDecoder.decode(line));
  if (lines === undefined || lines === null) return yield* failedAnswer();
  yield* failIfError(lines[0] ?? "");
  if (lines.length === 2 && lines[0] === "exact" && lines[1] === "end") return null;
  if (
    lines.length === 3 &&
    lines[0] === "folder" &&
    lines[1]?.startsWith("/") &&
    lines[2] === "end"
  )
    return lines[1];
  return yield* failedAnswer();
});

export const parseStat = Effect.fn("FilesScript.parseStat")(function* (
  output: Uint8Array,
  count: number,
) {
  const lines = answerLines(output)?.map((line) => lenientDecoder.decode(line));
  if (lines?.length !== count + 1 || lines[count] !== "end") return yield* failedAnswer();
  return lines
    .slice(0, count)
    .map((kind): "directory" | "file" | "missing" =>
      kind === "d" ? "directory" : kind === "f" ? "file" : "missing",
    );
});

/** `isLink` marks a link to a folder */
type ListedEntry = { readonly name: string; readonly isDir: boolean; readonly isLink: boolean };

export type ListedFolder =
  | {
      readonly _tag: "listed";
      readonly entries: ReadonlyArray<ListedEntry>;
      readonly truncated: boolean;
    }
  | { readonly _tag: "failed"; readonly code: ScriptErrorCode };

export const parseList = Effect.fn("FilesScript.parseList")(function* (
  output: Uint8Array,
  count: number,
) {
  const lines = answerLines(output);
  if (lines === null) return yield* failedAnswer();
  const folders: Array<ListedFolder> = [];
  let entries: Array<ListedEntry> | null = null;
  let failed: ScriptErrorCode | null = null;
  for (const line of lines) {
    const text = lenientDecoder.decode(line);
    const index = folders.length;
    if (text === `dir ${index}`) {
      entries = [];
      continue;
    }
    if (text.startsWith(`error ${index} `)) {
      failed = scriptErrorCode(`error ${text.slice(`error ${index} `.length)}`);
      continue;
    }
    const end = /^end (\d+) ([01])$/.exec(text);
    if (end !== null && Number(end[1]) === index) {
      if (failed !== null) folders.push({ _tag: "failed", code: failed });
      else if (entries !== null) {
        folders.push({ _tag: "listed", entries, truncated: end[2] === "1" });
      } else return yield* failedAnswer();
      entries = null;
      failed = null;
      continue;
    }
    // `d`, `f` or `l`, then a space
    if (entries === null || ![100, 102, 108].includes(line[0] ?? 0) || line[1] !== 32) {
      return yield* failedAnswer();
    }
    const name = decodePath(line.subarray(2));
    if (name !== null && name !== "" && !name.includes("/")) {
      entries.push({ name, isDir: line[0] !== 102, isLink: line[0] === 108 });
    }
  }
  if (folders.length !== count) return yield* failedAnswer();
  return folders;
});

export type ReadFile = {
  readonly writable: boolean;
  readonly size: number;
  readonly version: string;
  /** Up to the cap the request named */
  readonly bytes: Uint8Array;
  /** Past the cap, whose version is size and mtime */
  readonly truncated: boolean;
};

export const parseRead = Effect.fn("FilesScript.parseRead")(function* (output: Uint8Array) {
  const answer = afterMarker(output);
  const split = answer === null ? null : splitHeader(answer);
  if (split === null) return yield* failedAnswer();
  yield* failIfError(split.header);
  const match = /^file ([01]) (\d+) (\d+) (.+)$/.exec(split.header);
  if (match === null || Number(match[3]) !== split.body.byteLength) {
    return yield* failedAnswer();
  }
  const version = match[4]!;
  return {
    writable: match[1] === "1",
    size: Number(match[2]),
    version,
    bytes: split.body,
    truncated: version.startsWith("m "),
  } satisfies ReadFile;
});

export type WriteAnswer =
  | { readonly status: "saved"; readonly version: string }
  | {
      readonly status: "conflict";
      readonly version: string;
      /** Null past the text cap */
      readonly bytes: Uint8Array | null;
    };

export const parseWrite = Effect.fn("FilesScript.parseWrite")(function* (output: Uint8Array) {
  const answer = afterMarker(output);
  const split = answer === null ? null : splitHeader(answer);
  if (split === null) return yield* failedAnswer();
  yield* failIfError(split.header);
  if (split.header.startsWith("saved ") && split.body.byteLength === 0) {
    return { status: "saved", version: split.header.slice("saved ".length) } satisfies WriteAnswer;
  }
  const conflict = /^conflict (\d+|-) (.+)$/.exec(split.header);
  if (conflict === null) return yield* failedAnswer();
  const count = conflict[1] === "-" ? null : Number(conflict[1]);
  if ((count ?? 0) !== split.body.byteLength) return yield* failedAnswer();
  return {
    status: "conflict",
    version: conflict[2]!,
    bytes: count === null ? null : split.body,
  } satisfies WriteAnswer;
});

export type BytesHead =
  | {
      readonly _tag: "bytes";
      readonly size: number;
      readonly mtime: number;
      readonly start: number;
      readonly count: number;
    }
  | { readonly _tag: "unsatisfiable"; readonly size: number };

/** The answer line before a byte range's bytes */
export const parseBytesHead = Effect.fn("FilesScript.parseBytesHead")(function* (line: string) {
  yield* failIfError(line);
  const fields = line.split(" ");
  if (fields.slice(1).some((field) => !NUMBER.test(field))) return yield* failedAnswer();
  const [kind, ...numbers] = fields;
  const [size = 0, mtime = 0, start = 0, count = 0] = numbers.map(Number);
  if (kind === "unsatisfiable" && numbers.length === 1) {
    return { _tag: "unsatisfiable", size } satisfies BytesHead;
  }
  if (kind !== "bytes" || numbers.length !== 4) return yield* failedAnswer();
  return { _tag: "bytes", size, mtime, start, count } satisfies BytesHead;
});

/** The first line of an answer whose bytes weren't asked for */
export const parseAnswerHead = Effect.fn("FilesScript.parseAnswerHead")(function* (
  output: Uint8Array,
) {
  const split = splitAnswerHead(output);
  if (split === null || split.body.byteLength > 0) return yield* failedAnswer();
  return split.header;
});

/**
 * Splits streamed output at the end of the answer's first line, once it has arrived: the line and
 * the bytes after it. Null while more output is needed
 */
export const splitAnswerHead = (output: Uint8Array) => {
  const answer = afterMarker(output);
  return answer === null ? null : splitHeader(answer);
};

/** Paths relative to the root, as `./name` */
export type FoundPath = { readonly path: string; readonly isDir: boolean };

export const parseFind = Effect.fn("FilesScript.parseFind")(function* (output: Uint8Array) {
  const lines = answerLines(output);
  if (lines === null) return yield* failedAnswer();
  yield* failIfError(lenientDecoder.decode(lines[0] ?? new Uint8Array()));
  const end = endOf(lines);
  if (end === null) return yield* failedAnswer();
  const found: Array<FoundPath> = [];
  for (const line of lines.slice(0, -1)) {
    const path = decodePath(line.subarray(2));
    if (path === null || !path.startsWith("./")) continue;
    found.push({ path, isDir: line[0] === 100 /* d */ });
  }
  return { found, truncated: end.truncated };
});

export type MatchRange = { readonly start: number; readonly end: number };

/** Lines are cut at 400 bytes, which can split a character, so their text decodes leniently */
export type GrepLine = {
  readonly path: string;
  readonly lineNumber: number;
  readonly text: string;
  /** In UTF-16 units, from rg's markers. grep's answers have none */
  readonly ranges?: ReadonlyArray<MatchRange>;
};

const MATCH_START = 1;
const MATCH_END = 2;
// rg ends a line cut at the column limit with one of these
const PREVIEW_SUFFIX = / \[\.\.\. (?:omitted end of long line|\d+ more match(?:es)?)\]$/;

/** A line's text and match ranges from rg's markers. A match the cut left open runs to the end */
const parseMarkedText = (bytes: Uint8Array) => {
  const textBytes: Array<number> = [];
  const byteRanges: Array<[number, number]> = [];
  let start: number | null = null;
  for (const byte of bytes) {
    if (byte === MATCH_START) start = textBytes.length;
    else if (byte === MATCH_END && start !== null) {
      byteRanges.push([start, textBytes.length]);
      start = null;
    } else textBytes.push(byte);
  }
  const raw = Uint8Array.from(textBytes);
  const text = lenientDecoder.decode(raw).replace(PREVIEW_SUFFIX, "");
  if (start !== null) byteRanges.push([start, raw.byteLength]);
  const toIndex = (byteOffset: number) =>
    Math.min(lenientDecoder.decode(raw.subarray(0, byteOffset)).length, text.length);
  const ranges = byteRanges
    .map(([startByte, endByte]) => ({ start: toIndex(startByte), end: toIndex(endByte) }))
    .filter((range) => range.end > range.start);
  return { text, ranges };
};

const parseNumberedLine = (bytes: Uint8Array) => {
  const colon = bytes.indexOf(58);
  const lineNumber = Number(lenientDecoder.decode(bytes.subarray(0, colon)));
  if (colon <= 0 || !Number.isInteger(lineNumber) || lineNumber < 1) return null;
  return { lineNumber, bytes: bytes.subarray(colon + 1) };
};

export const parseGrep = Effect.fn("FilesScript.parseGrep")(function* (
  output: Uint8Array,
  max: number,
) {
  const lines = answerLines(output);
  if (lines === null) return yield* failedAnswer();
  yield* failIfError(lenientDecoder.decode(lines[0] ?? new Uint8Array()));
  const end = endOf(lines);
  if (end === null) return yield* failedAnswer();
  const body = lines.slice(0, -1);
  const matches: Array<GrepLine> = [];
  if (body[0] !== undefined && lenientDecoder.decode(body[0]) === "rg") {
    // `./path\0<line>:<text>`, so a `:` in a name can't be misread
    for (const line of body.slice(1)) {
      const nul = line.indexOf(0);
      const path = nul === -1 ? null : decodePath(line.subarray(0, nul));
      const numbered = nul === -1 ? null : parseNumberedLine(line.subarray(nul + 1));
      if (path === null || numbered === null || !path.startsWith("./")) continue;
      matches.push({ path, lineNumber: numbered.lineNumber, ...parseMarkedText(numbered.bytes) });
    }
    return { matches: matches.slice(0, max), truncated: end.truncated || matches.length > max };
  }
  let path: string | null = null;
  for (const line of body) {
    if (lenientDecoder.decode(line.subarray(0, 5)) === "file ") {
      path = decodePath(line.subarray(5));
      continue;
    }
    const numbered = parseNumberedLine(line);
    if (path === null || !path.startsWith("./") || numbered === null) continue;
    matches.push({
      path,
      lineNumber: numbered.lineNumber,
      text: lenientDecoder.decode(numbered.bytes),
    });
  }
  return { matches, truncated: end.truncated };
});

const endsAnswer = (output: Uint8Array) => {
  const tail = lenientDecoder.decode(output.subarray(Math.max(0, output.byteLength - 8)));
  return /\nend [01]\n$/.test(tail);
};

/**
 * Runs the script under local `sh` in its own process group. Closing the scope, on a timeout,
 * an interrupt or once the answer's `end` line arrives, kills the whole group: macOS has no
 * `timeout`, and killing only `sh` would leave its `find` and `grep` running
 */
export const runLocal = Effect.fn("FilesScript.runLocal")(function* (
  input: Uint8Array,
  timeout: Duration.Input,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const output = yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make("/bin/sh", ["-c", REMOTE_COMMAND], {
          stdin: { stream: Stream.make(input), endOnDone: true },
          stderr: "ignore",
          detached: true,
          killSignal: "SIGKILL",
        }),
      );
      let collected = new Uint8Array(0);
      // Once per chunk, under runLocal's span
      yield* child.stdout.pipe(
        Stream.runForEachWhile((chunk) => {
          if (collected.byteLength + chunk.byteLength > MAX_OUTPUT_BYTES) {
            return Effect.fail(new FilesScriptError({ code: "failed", stage: "answer" }));
          }
          const next = new Uint8Array(collected.byteLength + chunk.byteLength);
          next.set(collected);
          next.set(chunk, collected.byteLength);
          collected = next;
          return Effect.succeed(!endsAnswer(collected));
        }),
      );
      return collected;
    }),
  ).pipe(
    Effect.mapError((cause) =>
      isFilesScriptError(cause)
        ? cause
        : new FilesScriptError({ code: "failed", stage: "run", cause }),
    ),
    Effect.timeoutOption(timeout),
  );
  if (Option.isNone(output)) {
    return yield* new FilesScriptError({ code: "failed", stage: "timeout" });
  }
  return output.value;
});

export const SEARCH_TIMEOUT = Duration.seconds(15);
