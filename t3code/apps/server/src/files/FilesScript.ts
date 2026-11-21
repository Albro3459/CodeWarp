import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** Printed first, so whatever a login shell's rc files print before it can be dropped */
const SCRIPT_MARKER = "t3-files-script-1f0c9e2a";
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 400;

/**
 * The one POSIX sh program every invocation runs, read from stdin. The data after it is the
 * operation and its values, one per line. Paths are absolute with no newline. `find` and `grep`
 * walk `.` from the root, so a symlinked root works, and skip `.git`, `node_modules` and names
 * with a newline. Every multi-line answer ends with an `end` line
 */
const SCRIPT = `LC_ALL=C
export LC_ALL
printf '%s\\n' '${SCRIPT_MARKER}'
nl='
'
fail() { printf 'error %s\\n' "$1"; exit 0; }
enter() {
  [ -d "$1" ] || fail missing
  cd "$1" 2>/dev/null || fail denied
}
IFS= read -r op || exit 0
case $op in
find)
  IFS= read -r root
  IFS= read -r mode
  IFS= read -r pattern
  IFS= read -r max
  enter "$root"
  case $mode in path) match=-path ;; *) match=-name ;; esac
  find . \\( -name .git -o -name node_modules -o -name "*$nl*" \\) -prune -o "$match" "$pattern" -print 2>/dev/null | {
    n=0
    t=0
    while IFS= read -r p; do
      [ "$p" = . ] && continue
      if [ "$n" -ge "$max" ]; then t=1; break; fi
      n=$((n + 1))
      if [ -d "$p" ]; then printf 'd %s\\n' "$p"; else printf 'f %s\\n' "$p"; fi
    done
    printf 'end %s\\n' "$t"
  }
  ;;
grep)
  IFS= read -r root
  IFS= read -r query
  IFS= read -r flags
  IFS= read -r max
  enter "$root"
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
    rg --no-config --hidden --no-ignore -g '!.git' -g '!node_modules' -g "!*$nl*" -0 -n --no-heading --color never -M ${MAX_LINE_BYTES} --max-columns-preview -r "$so\\\${0}$eo" "$@" -e "$query" -- . 2>/dev/null | head -n "$((max + 1))"
    printf 'end 0\\n'
    ;;
  *)
    case $flags in *i*) set -- -i ;; esac
    case $flags in *w*) set -- "$@" -w ;; esac
    case $flags in *E*) set -- "$@" -E ;; *) set -- "$@" -F ;; esac
    find . \\( -name .git -o -name node_modules -o -name "*$nl*" \\) -prune -o -type f -exec grep -l -I "$@" -e "$query" -- {} + 2>/dev/null | {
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
      printf 'end %s\\n' "$t"
    }
    ;;
  esac
  ;;
esac
`;

const encoder = new TextEncoder();
const SCRIPT_BYTES = encoder.encode(SCRIPT);

/**
 * The remote command, the same for every request. Every login shell passes the single-quoted
 * part to sh unchanged, and `dd bs=1` reads exactly the script, leaving the data on stdin
 */
export const REMOTE_COMMAND = `sh -c 'eval "$(dd bs=1 count=${SCRIPT_BYTES.byteLength} 2>/dev/null)"'`;

export const ScriptErrorCode = Schema.Literals(["missing", "denied", "failed"]);
export type ScriptErrorCode = typeof ScriptErrorCode.Type;

export class FilesScriptError extends Schema.TaggedError<FilesScriptError>()("FilesScriptError", {
  code: ScriptErrorCode,
  /** The stage that failed: the run itself or its answer */
  stage: Schema.Literals(["run", "timeout", "answer"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.stage === "timeout"
      ? "The search didn't finish in time."
      : `The file script failed (${this.code}).`;
  }
}

const isFilesScriptError = Schema.is(FilesScriptError);

/** The script and its data, as one stdin */
const scriptInput = (lines: ReadonlyArray<string>) => {
  const data = encoder.encode(lines.map((line) => `${line}\n`).join(""));
  const input = new Uint8Array(SCRIPT_BYTES.byteLength + data.byteLength);
  input.set(SCRIPT_BYTES);
  input.set(data, SCRIPT_BYTES.byteLength);
  return input;
};

/** A case-insensitive substring glob for find's `-name` or `-path` */
const nameGlob = (query: string) =>
  `*${Array.from(query, (char) => {
    if ("*?[\\".includes(char)) return `\\${char}`;
    const lower = char.toLowerCase();
    const upper = char.toUpperCase();
    return lower === upper || lower.length !== 1 || upper.length !== 1
      ? char
      : `[${lower}${upper}]`;
  }).join("")}*`;

export const findRequest = (input: {
  readonly root: string;
  readonly query: string;
  readonly max: number;
}) =>
  scriptInput([
    "find",
    input.root,
    input.query.includes("/") ? "path" : "name",
    nameGlob(input.query),
    String(input.max),
  ]);

export const grepRequest = (input: {
  readonly root: string;
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly useRegex: boolean;
  readonly useRg: boolean;
  readonly max: number;
}) =>
  scriptInput([
    "grep",
    input.root,
    input.query,
    `${input.caseSensitive ? "" : "i"}${input.wholeWord ? "w" : ""}${input.useRegex ? "E" : ""}${input.useRg ? "r" : ""}`,
    String(input.max),
  ]);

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

/** The answer's lines after the marker, without the trailing newline */
const answerLines = (output: Uint8Array) => {
  const lines: Array<Uint8Array> = [];
  let start = 0;
  for (let index = output.indexOf(10); index !== -1; index = output.indexOf(10, start)) {
    lines.push(output.subarray(start, index));
    start = index + 1;
  }
  const marker = lines.findIndex((line) => lenientDecoder.decode(line) === SCRIPT_MARKER);
  return marker === -1 ? null : lines.slice(marker + 1);
};

const failedAnswer = () => new FilesScriptError({ code: "failed", stage: "answer" });

const scriptErrorCode = (line: string): ScriptErrorCode | null => {
  if (!line.startsWith("error ")) return null;
  const code = line.slice("error ".length);
  return code === "missing" || code === "denied" ? code : "failed";
};

/** `end <0|1>` closes every multi-line answer; one without it failed */
const endOf = (lines: ReadonlyArray<Uint8Array>) => {
  const last = lines.at(-1);
  const text = last === undefined ? "" : lenientDecoder.decode(last);
  return text === "end 0" || text === "end 1" ? { truncated: text === "end 1" } : null;
};

/** Paths relative to the root, as `./name` */
export type FoundPath = { readonly path: string; readonly isDir: boolean };

export const parseFind = Effect.fn("FilesScript.parseFind")(function* (output: Uint8Array) {
  const lines = answerLines(output);
  if (lines === null) return yield* failedAnswer();
  const code = scriptErrorCode(lenientDecoder.decode(lines[0] ?? new Uint8Array()));
  if (code !== null) return yield* new FilesScriptError({ code, stage: "answer" });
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
  const code = scriptErrorCode(lenientDecoder.decode(lines[0] ?? new Uint8Array()));
  if (code !== null) return yield* new FilesScriptError({ code, stage: "answer" });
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
    return { matches: matches.slice(0, max), truncated: matches.length > max };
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
