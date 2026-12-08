#!/bin/bash
# Releases dev on Albro3459/panelwarp under its fork version (scripts/fork-version.sh), so any Apple
# silicon Mac can install it with one command. Packages the release Warp bundle that's already
# built in the Warp checkout, like scripts/install-fork.sh, but brotli-compressed. Doesn't build
# Warp: run scripts/build-warp.sh --release first when the Warp source changed.
#   scripts/release-fork.sh
#   WARP_SRC: the Warp checkout (default ~/GitHub/warp); WARP_TARGET_DIR: its build output
#   (default $WARP_SRC/target)
# Install or update to the newest release anywhere with:
#   gh release download -R Albro3459/panelwarp --pattern '*.vsix' --dir /tmp --clobber && code --install-extension /tmp/panelwarp-darwin-arm64.vsix --force
set -euo pipefail
cd "$(dirname "$0")/.."
export WARP_SRC="${WARP_SRC:-$HOME/GitHub/warp}"
export WARP_TARGET_DIR="${WARP_TARGET_DIR:-$WARP_SRC/target}"
REPO=Albro3459/panelwarp
VSIX=panelwarp-darwin-arm64.vsix
INSTALL="gh release download -R $REPO --pattern '*.vsix' --dir /tmp --clobber && code --install-extension /tmp/$VSIX --force"

# The version names the commit, so release only dev as pushed.
git fetch -q --tags origin
[ -z "$(git status --porcelain)" ] || { echo "commit or stash your changes first"; exit 2; }
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/dev)" ] || {
  echo "check out dev as pushed to origin first"
  exit 2
}
VERSION=$(scripts/fork-version.sh)
TAG="v$VERSION"
if gh release view "$TAG" -R "$REPO" >/dev/null 2>&1; then echo "$TAG is already released"; exit 2; fi

# package.sh exports warp-patches/ from the Warp checkout's vscode-panel branch and ships that
# copy, so refuse to release when it differs from dev's. The export gives every patch new commit
# hashes and counters, so those lines don't count. Put the tracked patches back afterwards.
trap 'git checkout -q -- warp-patches' EXIT
scripts/export-warp-patches.sh >/dev/null
CHANGED=$(git diff --no-color --no-ext-diff -U0 -- warp-patches | grep -E '^[-+]' |
  grep -vE '^(\+\+\+|---) |^[-+](From [0-9a-f]{40} |index [0-9a-f]+\.\.|Subject: \[PATCH )' || true)
NEW=$(git ls-files --others --exclude-standard -- warp-patches)
if [ -n "$CHANGED$NEW" ]; then
  echo "the Warp checkout's patches differ from dev's warp-patches/:"
  printf '%s\n' "$NEW" "$CHANGED" | grep . | head -20
  exit 2
fi

PACKAGE_VERSION=$VERSION scripts/package.sh darwin-arm64 release-wasm

PREVIOUS=$(git describe --tags --abbrev=0 --match 'v*-fork.*' 2>/dev/null || true)
NOTES="Build of dev at $(git rev-parse --short HEAD) for Apple silicon Macs. Install or update with:

\`\`\`sh
$INSTALL
\`\`\`

Then reload the VS Code window."
[ -z "$PREVIOUS" ] || NOTES="$NOTES

Changes since $PREVIOUS:

$(git log --first-parent --format='- %s' "$PREVIOUS..HEAD")"

gh release create "$TAG" -R "$REPO" --target "$(git rev-parse HEAD)" \
  --title "$VERSION for Apple silicon Macs" --notes "$NOTES" --latest "$VSIX"
echo "released $TAG; install it anywhere with:"
echo "  $INSTALL"
