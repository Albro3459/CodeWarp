# t3-code-warp

Warp as a surface in T3 Code. This repo holds the three codebases the work changes, each imported as a git subtree, so one commit can span all of them.

| Folder | What | Imported from | Licence |
| --- | --- | --- | --- |
| `t3code/` | T3 Code | `pingdotgg/t3code`, tag `v0.1.9` (`24e7747`) | MIT |
| `warp/` | Warp, the terminal app that builds to wasm | `warpdotdev/warp` at `c75f182`, with the 67 panelwarp patches applied on top as commits | AGPL-3.0, some crates MIT |
| `panelwarp/` | PTY host, page host and VS Code extension | `Albro3459/panelwarp`, branch `dev` (`1c57c6a`) | AGPL-3.0 |
| `bench/` | Harness that measures Warp in a browser page | | |
| `docs/` | Research from Nov 9 to 10, 2026 and the first measurements. The T3 integration is not built yet | | |

Each folder keeps its own licence file. This project is not affiliated with Warp or T3.

`warp/` is the only copy of the Warp changes. Upstream panelwarp ships them as patch files in `warp-patches/`, and this repo deletes that folder.

File paths inside `docs/` still point at the old separate checkouts.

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

Warp, to a newer upstream commit:

```sh
git fetch --depth 1 upstream-warp <commit>:refs/upstream/warp/base
git subtree merge --prefix=warp --squash refs/upstream/warp/base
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

## Notes

- Warp tracks four files with Git LFS (`crates/input_classifier/models/onnx/`). They are imported as the small pointer files git stores. The wasm builds so far worked with the pointers
- `panelwarp/scripts/build-warp.sh` and `package.sh` regenerate the patch files from a separate Warp clone. They do not fit this layout. Build from `warp/` once the T3 build script exists
