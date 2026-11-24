#!/bin/bash
# Builds the Warp web bundle the panel loads (remote_tty) and plays a sound + notification when a
# new version is ready to test (or a different one on failure).
#   (default)  wasm-fast profile: no LTO, incremental, no wasm-opt. ~20-30 s per edit.
#   --thin     wasm-thin profile: thin LTO + wasm-opt. ~1.5 min per edit, close to release.
#   --release  release-wasm profile: fat LTO + wasm-opt, the build to ship. ~9 min.
#   --note "Shells other than zsh"  what the build adds, shown in the notification (default: the
#              newest Warp commit's subject, marked "+ uncommitted" when the tree has changes)
#   --features LIST  cargo features (default remote_tty, or remote_tty,terminal_only with --t3)
#   --t3 DIR   packages the build for T3 Code in DIR instead of optimizing it in place: wasm-opt -Os
#              (skipped for wasm-fast), brotli copies of the wasm and fallback fonts next to the raw
#              files, laid out under the URL paths Warp requests (assets/client/wasm,
#              assets/client/static). Each file is replaced whole, the wasm before warp.js, which
#              narrows the moment when T3 serves a warp.js with the wrong wasm. The profile's own
#              bundle is left unoptimized and its warp.js moved aside, so the panel skips it.
#              Warp's About page shows T3 Code's version: APP_VERSION when set, else the version
#              of the T3 Code checkout at T3_SRC, which must exist either way (default: the t3code
#              folder next to panelwarp)
# The panel loads whichever bundle was built most recently (see resolveBundleDir in extension.js).
set -o pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WARP_SRC="${WARP_SRC:-$HOME/Documents/programming/warp}"
LOG="${LOG:-/tmp/warp-panel-build.log}"
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:$PATH"
# Build output lives outside the source folder (~60 GB; Google Drive syncs ~/Documents).
export WARP_TARGET_DIR="${WARP_TARGET_DIR:-$HOME/Library/Caches/warp-target}"
# Cargo itself (Warp's bundle script only uses WARP_TARGET_DIR to find the output).
export CARGO_BUILD_TARGET_DIR="$WARP_TARGET_DIR"
PROFILE=wasm-fast
NOTE=""
FEATURES=""
T3_OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --thin) PROFILE=wasm-thin ;;
    --release) PROFILE=release-wasm ;;
    --note) NOTE="$2"; shift ;;
    --features) FEATURES="$2"; shift ;;
    --t3) T3_OUT="$2"; shift ;;
    *) echo "usage: $0 [--thin|--release] [--note TEXT] [--features LIST] [--t3 DIR]"; exit 2 ;;
  esac
  shift
done
[ -n "$T3_OUT" ] && { mkdir -p "$T3_OUT" && T3_OUT="$(cd "$T3_OUT" && pwd)" || exit 1; }
if [ -z "$FEATURES" ]; then
  FEATURES=remote_tty
  [ -n "$T3_OUT" ] && FEATURES=remote_tty,terminal_only
fi
if [ -n "$T3_OUT" ]; then
  T3_SRC="${T3_SRC:-$SCRIPT_DIR/../../t3code}"
  [ -f "$T3_SRC/scripts/lib/tagged-source-version.ts" ] \
    || { echo "no T3 Code checkout at $T3_SRC; set T3_SRC"; exit 2; }
  HOST_VERSION=$(node -p '
    const root = require("node:path").resolve(process.argv[1]);
    const { version } = require(root + "/apps/server/package.json");
    const { resolveTaggedSourceVersion } = require(root + "/scripts/lib/tagged-source-version.ts");
    process.env.APP_VERSION?.trim() || resolveTaggedSourceVersion(root, version)
  ' "$T3_SRC") || exit 1
else
  HOST_VERSION=$(node -p 'require(process.argv[1]).version' "$SCRIPT_DIR/../package.json") || exit 1
fi
cd "$WARP_SRC" || exit 1
if [ -z "$NOTE" ]; then
  NOTE="$(git log -1 --format=%s)"
  [ -n "$(git status --porcelain --untracked-files=no)" ] && NOTE="$NOTE + uncommitted"
fi
# T3 builds use this checkout directly and do not export the extension's old patch set
if [ -z "$T3_OUT" ]; then
  "$SCRIPT_DIR/export-warp-patches.sh" >/dev/null || echo "warning: patch export failed"
fi
B="$WARP_TARGET_DIR/wasm32-unknown-unknown/$PROFILE/bundle"
# Arguments go through argv, so quotes in the note can't break the AppleScript.
notify() {
  osascript -e 'on run argv' -e 'display notification (item 1 of argv) with title "Warp panel build" subtitle (item 2 of argv)' -e 'end run' "$1" "$NOTE" >/dev/null 2>&1
}
optimize() {
  # The fast loop skips wasm-opt: a ~200 MB unoptimized wasm loads just as quickly locally.
  [ "$PROFILE" = wasm-fast ] && return 0
  wasm-opt --strip-debug --strip-producers -O2 --enable-bulk-memory \
    --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals \
    --enable-reference-types --enable-multivalue "$B/wasm/warp_bg.wasm" -o "$B/wasm/warp_bg.opt.wasm" >>"$LOG" 2>&1 \
    && mv "$B/wasm/warp_bg.opt.wasm" "$B/wasm/warp_bg.wasm"
}
# Writes <dest>, the brotli copy of <file>, unless a copy newer than <file> is there. A symlink at
# <dest> is a Bold font's link to the Regular copy, so it is always replaced. -n gives the copy
# the current time instead of the source's. [quality] is 11 unless given
brotli_copy() {
  [ ! -L "$2" ] && [ "$2" -nt "$1" ] && return 0
  brotli -f -n -q "${3:-11}" -w 24 -o "$2.tmp" "$1" && mv -f "$2.tmp" "$2"
}
# Copies a file over <dest> with a rename, which replaces a symlink at <dest> instead of writing
# through it. -p keeps the time, so the font brotli copies are reused
replace_file() {
  cp -p "$1" "$2.tmp" && mv -f "$2.tmp" "$2"
}
package_t3() {
  local wasm_dir="$T3_OUT/assets/client/wasm" static_dir="$T3_OUT/assets/client/static" wasm_tmp
  mkdir -p "$wasm_dir" "$static_dir/fallback-fonts" || return 1
  wasm_tmp="$wasm_dir/warp_bg.wasm.new"
  if [ "$PROFILE" = wasm-fast ]; then
    cp "$B/wasm/warp_bg.wasm" "$wasm_tmp" || return 1
  else
    wasm-opt --strip-debug --strip-producers -Os --enable-bulk-memory \
      --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals \
      --enable-reference-types --enable-multivalue "$B/wasm/warp_bg.wasm" -o "$wasm_tmp" >>"$LOG" 2>&1 \
      || return 1
  fi
  # The brotli copy first, so it is never older than the raw file T3 checks it against, and
  # warp.js last, since it only works with its own wasm. The fast loop trades size for time
  local quality=11
  [ "$PROFILE" = wasm-fast ] && quality=5
  brotli_copy "$wasm_tmp" "$wasm_dir/warp_bg.wasm.br" "$quality" || return 1
  mv -f "$wasm_tmp" "$wasm_dir/warp_bg.wasm" || return 1
  replace_file "$B/wasm/warp.js" "$wasm_dir/warp.js" || return 1
  cp -R "$B/assets/." "$static_dir/" || return 1
  local src family font
  for src in "$SCRIPT_DIR"/../media/fallback-fonts/*; do
    family="$static_dir/fallback-fonts/$(basename "$src")"
    if [ -d "$src" ]; then
      mkdir -p "$family" || return 1
      for font in "$src"/*; do replace_file "$font" "$family/$(basename "$font")" || return 1; done
    else
      replace_file "$src" "$family" || return 1
    fi
  done
  for font in "$static_dir"/fallback-fonts/*/*.ttf; do
    [ -L "$font" ] && continue
    brotli_copy "$font" "$font.br" || return 1
  done
  # Most fallback families ship only a regular weight, and Warp asks for bold too
  for font in "$static_dir"/fallback-fonts/*/*-Regular.ttf; do
    local bold="${font%-Regular.ttf}-Bold.ttf" name
    name="$(basename "$font")"
    [ -e "$bold" ] && continue
    ln -s "$name" "$bold" && ln -s "$name.br" "$bold.br" || return 1
  done
  # The profile's bundle is terminal_only and unoptimized, so the panel and package.sh, which
  # look for wasm/warp.js, skip it until a plain build writes it again
  mv -f "$B/wasm/warp.js" "$B/wasm/warp.js.t3"
}
finish() {
  if [ -n "$T3_OUT" ]; then package_t3; else optimize; fi
}
start=$(date +%s)
if WARP_ABOUT_VERSION="v$HOST_VERSION" \
  ./script/wasm/bundle --no-split --channel oss --profile "$PROFILE" --features "$FEATURES" >"$LOG" 2>&1 \
  && finish; then
  secs=$(( $(date +%s) - start ))
  echo "build ok ($PROFILE) in ${secs}s: $NOTE"
  if [ -n "$T3_OUT" ]; then
    notify "T3 bundle ready ($PROFILE, ${secs}s) in $T3_OUT."
  else
    notify "New version ready ($PROFILE, ${secs}s). Reload the VS Code window to test."
  fi
  afplay /System/Library/Sounds/Glass.aiff
else
  echo "build FAILED, see $LOG"; grep -E '^error' -A8 "$LOG" | head -40
  notify "Build failed. See $LOG"
  afplay /System/Library/Sounds/Basso.aiff
  exit 1
fi
