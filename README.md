# t3-code-warp

Warp as a surface in T3 Code. This repo holds the three codebases the work changes, each imported as a git subtree, so one commit can span all of them.

| Folder | What | Imported from | Licence |
| --- | --- | --- | --- |
| `t3code/` | T3 Code | `pingdotgg/t3code`, tag `v0.1.9` (`24e7747`) | MIT |
| `warp/` | Warp with the panelwarp patches applied | Local Warp clone, branch `vscode-panel` (`7bd5fcc6b`), which is upstream `c75f182` plus 67 commits | AGPL-3.0, some crates MIT |
| `panelwarp/` | PTY host, page host and VS Code extension | `Albro3459/panelwarp`, branch `dev` (`1c57c6a`) | AGPL-3.0 |
| `docs/` | Research from Nov 9 to 10, 2026. Nothing is built yet | | |

Each folder keeps its own licence file. This project is not affiliated with Warp or T3.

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

Updating an import also needs the commit that was imported last, and a clone does not have it:

- `panelwarp/` needs nothing extra, its history is in this repo
- `t3code/` can fetch it from GitHub:

  ```sh
  last=$(git log -1 --format=%B --grep='git-subtree-dir: t3code$' | sed -n 's/^git-subtree-split: //p')
  git fetch --depth 1 upstream-t3 "${last}:refs/upstream/t3code/last"
  ```

- `warp/` was imported from a branch that only exists in the local Warp clone on the first machine. Update the Warp import there, or copy that clone over

## Updating an import

`t3code/` and `warp/` are squashed, so their upstream history stays out of this repo. `panelwarp/` keeps its full history. Use the same mode for a folder every time.

The fetched upstream commits live under `refs/upstream/`. `git subtree` needs the last imported commit to still exist locally, so keep those refs.

T3 Code, to a new release tag:

```sh
git fetch --depth 1 upstream-t3 refs/tags/v0.1.10:refs/upstream/t3code/v0.1.10
git subtree merge --prefix=t3code --squash refs/upstream/t3code/v0.1.10
```

Warp, after rebuilding `vscode-panel` in the local clone from a newer upstream commit or newer panelwarp patches:

```sh
git fetch --depth 1 "file://$HOME/GitHub/warp" +refs/heads/vscode-panel:refs/upstream/warp/vscode-panel
git subtree merge --prefix=warp --squash refs/upstream/warp/vscode-panel
```

panelwarp, after new commits on `dev`:

```sh
git subtree pull --prefix=panelwarp upstream-panelwarp dev
```

## Sending a fix back to panelwarp

Make the fix in `Albro3459/panelwarp` and pull it in here. A fix that started here can go the other way:

```sh
git subtree push --prefix=panelwarp upstream-panelwarp <branch>
```

## Notes

- Warp tracks four files with Git LFS (`crates/input_classifier/models/onnx/`). They are imported as the pointer files the local clone had. The wasm builds so far worked with the pointers
- `panelwarp/warp-patches/` is the same Warp delta as patch files. It is only needed when a pull request to upstream panelwarp includes Warp changes
