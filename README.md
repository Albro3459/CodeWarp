# t3-code-warp

Warp as a surface in T3 Code. This repo holds the three codebases the work changes, each imported as a git subtree, so one commit can span all of them.

| Folder | What | Imported from | Licence |
| --- | --- | --- | --- |
| `t3code/` | T3 Code | `pingdotgg/t3code`, tag `v0.1.11` (`59651c1`) | MIT |
| `warp/` | Warp, the terminal app that builds to wasm | `warpdotdev/warp` at `f2ca97a`, with the 74 panelwarp patches and T3's changes on top | AGPL-3.0, some crates MIT |
| `panelwarp/` | PTY host, page host and VS Code extension | `Albro3459/panelwarp`, branch `dev` (`05e2621`) | AGPL-3.0 |
| `bench/` | Harness that measures Warp in a browser page | | |
| `docs/` | Browser measurements, the panelwarp host contract and how T3 guards Warp's routes | | |

Each folder keeps its own licence file. This project is not affiliated with Warp or T3.

`warp/` is the only copy of the Warp changes. Upstream panelwarp ships them as patch files in `warp-patches/`, and this repo deletes that folder.

File paths inside `docs/` still point at the old separate checkouts.

Warp in T3 works locally, and CodeLaunch serves the fork on a custom domain behind Cloudflare Access and T3 pairing. [docs/security.md](docs/security.md) covers how T3 keeps Warp's routes to the signed-in user.

## Remotes

| Remote | Repo |
| --- | --- |
| `origin` | `Albro3459/t3-code-warp` (private) |
| `upstream-t3` | `pingdotgg/t3code` |
| `upstream-warp` | `warpdotdev/warp` |
| `upstream-panelwarp` | `Albro3459/panelwarp` |

The upstream remotes and the `git fetch --all` skip live in `.gitconfig` at the repo root. Git does not read that file until a clone turns it on.

## Setting up a clone

```sh
git clone git@github.com:Albro3459/t3-code-warp.git
cd t3-code-warp
git config --local include.path ../.gitconfig
```

Check it with `git remote -v`. The commit identity is not shared. Set it per clone if the global one is wrong for this repo:

```sh
git config --local user.name "<name>"
git config --local user.email "<email>"
```

Updating `t3code/` or `warp/` also needs the upstream commit that was imported last, and a clone does not have it. Fetch it once, with `dir` set to `t3code` and the remote `upstream-t3`, or `warp` and `upstream-warp`:

```sh
dir=t3code remote=upstream-t3
last=$(git log -1 --format=%B --grep="git-subtree-dir: ${dir}\$" | sed -n 's/^git-subtree-split: //p')
git fetch --depth 1 "${remote}" "${last}:refs/upstream/${dir}/last"
```

`panelwarp/` needs nothing extra, its history is in this repo.

## Pulling upstream changes

`t3code/` and `warp/` are squashed, so their upstream history stays out of this repo. `panelwarp/` keeps its full history. Use the same mode for a folder every time.

Each pull is a three-way merge. It conflicts only where this repo changed the same lines as upstream.

T3 Code, to a new release tag:

```sh
git fetch --depth 1 upstream-t3 refs/tags/v0.1.10:refs/upstream/t3code/v0.1.10
git subtree merge --prefix=t3code --squash refs/upstream/t3code/v0.1.10
```

Warp's UI strings have keys in T3's translation catalogs (`t3code/apps/web/src/i18n/translations/*.json`). When those files conflict, take upstream's copies and regenerate them, which adds the Warp keys back with English values:

```sh
git checkout --theirs -- t3code/apps/web/src/i18n/translations
(cd t3code/apps/web && vp run i18n:generate)
(cd t3code && vp run i18n:check)
```

Warp, to a newer upstream commit. Fetching a commit takes its full hash, and each import gets a ref of its own, so a worktree still on an older import keeps the commit it needs:

```sh
git fetch --depth 1 upstream-warp <full hash>:refs/upstream/warp/<short hash>
git subtree merge --prefix=warp --squash refs/upstream/warp/<short hash>
```

When a Warp pull changes the pin in `warp/rust-toolchain.toml`, install that toolchain and make it the default. rustup does not download a missing toolchain on its own here, so the build fails until this is done:

```sh
cd warp
rustup toolchain install
rustup default <new version>
```

panelwarp, after new commits on `dev`:

```sh
git subtree pull --prefix=panelwarp upstream-panelwarp dev
```

The fetched upstream commits live under `refs/upstream/`. `git subtree` needs the last imported commit to still exist locally, so keep those refs.

## Warp changes that arrive through panelwarp

A panelwarp pull conflicts on `panelwarp/warp-patches/` when upstream changed its patches, because the folder is deleted here. Upstream rewrites every patch header on each build, so compare the patch contents to find what really changed.

Apply a new patch to `warp/`, then delete the folder again:

```sh
git am --directory=warp panelwarp/warp-patches/<new patch>
git rm -r -q panelwarp/warp-patches
```

When `panelwarp/warp-patches/UPSTREAM_COMMIT` moves, upstream rebuilt its patches on a newer Warp commit. Pull that Warp commit first with the command above.

## Sending a fix back to panelwarp

Make the fix in `Albro3459/panelwarp` and pull it in here. A fix that started here can go the other way:

```sh
git subtree push --prefix=panelwarp upstream-panelwarp <branch>
```

## Building and testing

The wasm bundle the page loads, from `warp/`. `wasm-fast` takes about a minute after the first build, `release-wasm` about ten:

```sh
cd warp
./script/wasm/bundle --no-split --channel oss --profile wasm-fast --features remote_tty
```

The bundle lands in `warp/target/wasm32-unknown-unknown/<profile>/bundle`. It needs Homebrew's `llvm`, `wasm-bindgen` 0.2.117 and the toolchain pinned in `warp/rust-toolchain.toml`. A `release-wasm` bundle keeps its debug info and is about 450 MB. `wasm-opt` from Homebrew's `binaryen` drops it and optimises the rest, down to 50 MB with fast output 4 to 9% quicker:

```sh
cd target/wasm32-unknown-unknown/release-wasm/bundle/wasm
wasm-opt -Os --strip-debug --strip-producers warp_bg.wasm -o warp_bg.wasm
```

Tests:

```sh
cd warp
cargo test -p warp --lib -- terminal::model terminal::settings terminal::history_memory_ledger context_chips::prompt workflows
cargo test -p warp_terminal --lib -- --test-threads=1
cd ../panelwarp && npm install && npm test
WARP_BUNDLE=<bundle dir> node ../bench/run.mjs check
```

- Warp's own CI runs each test in its own process. Under plain `cargo test` the `warp_terminal` secrets tests fail unless run on one thread, and 7 tests in `terminal::view` fail when the whole module runs together. Both are the same without the changes in this repo
- The native test build needs Xcode's Metal toolchain: `xcodebuild -downloadComponent MetalToolchain`
- `bench/run.mjs check` drives the real page in Chrome. See [bench/README.md](bench/README.md)

## Notes

- Warp tracks four files with Git LFS (`crates/input_classifier/models/onnx/`). They are imported as the small pointer files git stores. The wasm builds so far worked with the pointers
- `panelwarp/scripts/build-warp.sh` and `package.sh` regenerate the patch files from a separate Warp clone. They do not fit this layout. Build from `warp/` as shown above
