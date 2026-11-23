# t3-code-warp

Warp as a surface in T3 Code. This repo holds the three codebases the work changes, each imported as a git subtree, so one commit can span all of them.

| Folder | What | Imported from | Licence |
| --- | --- | --- | --- |
| `t3code/` | T3 Code | `pingdotgg/t3code`, tag `v0.1.11` (`59651c1`) | MIT |
| `warp/` | Warp, the terminal app that builds to wasm | `warpdotdev/warp` at `f2ca97a`, with the 74 panelwarp patches and T3's changes on top | AGPL-3.0, some crates MIT |
| `panelwarp/` | PTY host, page host and VS Code extension | `Albro3459/panelwarp`, branch `dev` (`05e2621`) | AGPL-3.0 |
| `bench/` | Harness that measures Warp in a browser page | | |
| `docs/` | Browser measurements, the panelwarp host contract and how T3 guards Warp's routes and files | | |

Each folder keeps its own licence file. Serving the modified Warp to other people over a network falls under section 13 of the AGPL. This project is not affiliated with Warp or T3.

`warp/` is the only copy of the Warp changes. Upstream panelwarp ships them as patch files in `warp-patches/`, and this repo deletes that folder.

File paths inside `docs/` still point at the old separate checkouts.

Warp in T3 works locally, and CodeLaunch serves the fork on a custom domain behind Cloudflare Access and T3 pairing. [docs/security.md](docs/security.md) covers how T3 keeps Warp's routes to the signed-in user. Phone pairing and notification delivery over the custom domain haven't been checked.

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

`vp i` in `t3code/` points this whole repo's git hooks at `t3code/.vite-hooks`, whose pre-commit formats every staged file, including `docs/`, `panelwarp/` and `bench/`. Turn them off once per clone. The local git config records it, so a later `vp i` leaves them off:

```sh
(cd t3code && vp hooks disable)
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
git fetch --depth 1 upstream-t3 refs/tags/vX.Y.Z:refs/upstream/t3code/vX.Y.Z
git subtree merge --prefix=t3code --squash refs/upstream/t3code/vX.Y.Z
(cd t3code && node scripts/update-release-package-versions.ts X.Y.Z)
```

Replace `X.Y.Z` with the version you are importing. Upstream tags still carry the previous version in the package manifests, so update them after the merge. Keep the upstream tag under `refs/upstream/`. A single `vX.Y.Z` tag at this repo's HEAD overrides the manifest version in T3 builds when the release manifests are clean. Then rebuild T3's Warp bundle (step 2 of [Running Warp in T3](#running-warp-in-t3)), so Warp's About page shows the new version.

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

## Running Warp in T3

Tools, on macOS with Apple silicon:

| Tool | Install |
| --- | --- |
| fnm and Node 26.13.1, pinned in `.nvmrc` and `t3code/package.json` | `brew install fnm`, then `fnm install 26.13.1` |
| Vite+ (`vp`, which brings its own pnpm) | `curl -fsSL https://vite.plus \| bash` |
| rustup and the Rust pinned in `warp/rust-toolchain.toml` | `brew install rustup`, then `rustup toolchain install` and `rustup target add wasm32-unknown-unknown` in `warp/` |
| wasm-bindgen, exactly 0.2.117 | `cargo install wasm-bindgen-cli --version 0.2.117 --locked` |
| LLVM, binaryen (`wasm-opt`) and brotli | `brew install llvm binaryen brotli` |
| cargo-nextest, for Warp's tests | `cargo install cargo-nextest --locked` |

Homebrew's rustup is keg-only, so `/opt/homebrew/opt/rustup/bin` and `~/.cargo/bin` go on the `PATH`.

1. `vp i` in `t3code/`, and `npm ci` in `panelwarp/`. If node-pty's prebuilt `spawn-helper` lacks execute permission, Warp shells fail with `posix_spawnp failed`. Check it with `ls -l panelwarp/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper` and fix it with `chmod u+x`
2. Build T3's bundle from the repo root, about 10 minutes. `--t3` builds with `remote_tty,terminal_only`, writes the brotli copies T3 serves and skips the patch export:

   ```sh
   WARP_SRC="$PWD/warp" WARP_TARGET_DIR="$PWD/warp/target" panelwarp/scripts/build-warp.sh --release --t3 warp/target/t3-bundle/current
   ```

3. Start the dev server from `t3code/`. With no home set it uses `~/.t3/dev`, seeded read-only from the real database on first start. Don't set `T3CODE_HOME`, `VITE_HTTP_URL` or `VITE_WS_URL`. Agents add `T3CODE_DEV_SEED=0`, so nothing gets seeded from real data:

   ```sh
   T3CODE_WARP_BUNDLE_DIR="$PWD/../warp/target/t3-bundle/current" T3CODE_PANELWARP_DIR="$PWD/../panelwarp" vp run dev
   ```

4. Pair a browser with the pairing URL the server logs at startup. For a new one, run this from `t3code/apps/server`. Leave out `--base-dir` and `T3CODE_HOME`, since either one makes it use `~/.t3/userdata`:

   ```sh
   node src/bin.ts auth pairing create --dev-url http://localhost:5733 --base-url http://localhost:5733 --ttl 1h
   ```

5. Open a thread, open the right panel and press W

T3 starts panelwarp's PTY daemon on first use, and the daemon outlives dev server restarts. Its shells get the environment it started with. It exits 5 minutes after its last shell, and keeps a closed page's shells for 10 minutes.

Test against `~/.t3/dev`, never `~/.t3/userdata`. CodeLaunch runs T3 on the real data from a service copy of this repo (`T3_WARP_REPO`). That copy needs steps 1 and 2, plus the web client built with `VITE_HTTP_URL= VITE_WS_URL= vp run --filter @t3tools/web build` in `t3code/`. A T3 update that adds database migrations upgrades the real database on its first run there, and the installed T3 may not open it after that.

## Files in any folder and over SSH

T3's file panel opens any folder or file on T3's machine, and on any host with an `ssh` session in Warp. Both kinds work the same way:

- A folder tree, with `..` and breadcrumbs up to `/`
- Every preview T3 has, including HTML with its relative CSS and images
- Editing with autosave
- Name search, and "Search in folder" from a folder's menu
- Mentions, line comments and links in agent replies

There are several ways in:

- Cmd+click a path in Warp, locally or in a Warpified `ssh` session.
- Click a mention or a link in an agent's reply.
- Pick a search result.
- Use the host picker in the panel header. It lists this machine and every live Warp SSH session, and opens the host's home folder.

How it behaves:

- **Saves check for changes first.** When a file changed since T3 read it, nothing is written. A banner offers "Discard my edits" or "Save mine over it". Files in projects get this check too.
- **SSH tabs** are named `user@hostname`. They re-read when the window gets focus, from the refresh button, when a turn ends, and after an agent saves on that host.
- **When an SSH session ends,** its tabs say so and keep unsaved edits. If a live session has the same `user@hostname`, "Open in the current session" moves the edits there, and the first save runs the same check. Nothing moves without that click.
- **Agents:** mentions and line comments on SSH files carry a `t3-ssh://user@hostname/path?host=ssh-…` link. Agents follow it with the `t3_files_hosts`, `t3_files_list`, `t3_files_read`, `t3_files_search` and `t3_files_write` tools, which reach SSH hosts only. Agents use their own tools on T3's machine. Saving through `t3_files_write` needs a full-access thread.
- **Only Warp's own `ssh` sessions:** T3 reaches the sessions Warp's `ssh` wrapper starts, through the socket it keeps in `~/.ssh`. A plain `ssh` without the wrapper, `docker exec` and nested SSH aren't reached.

What each request needs, and how T3 keeps SSH requests on the right host, are in [docs/security.md](docs/security.md).

Known limits:

- A file over 1 MiB opens read-only, as upstream does.
- A save compares versions just before it writes, not atomically.
- The web app asks before a reload or close while edits are unsaved. The desktop app doesn't yet, since its window doesn't handle Electron's `will-prevent-unload`.
- Remote shells are tested under bash, zsh, dash, ksh, csh and tcsh. BusyBox and fish aren't tested.
- A host whose `uname -n` has characters outside `[A-Za-z0-9._-]` can't be opened.
- Name search outside a project's index ignores case only for ASCII letters.
- SSH HTML previews reload when a turn ends or an agent saves on that host.
- In a Warpified SSH session, Warp runs hidden commands right after each prompt, and a line typed in that moment is lost. It's Warp's behaviour. The bench waits for them to finish.

`node bench/surface.mjs links` checks it in the real app. With `BENCH_SSH_HOST` set it checks an SSH session too, and `BENCH_SSH_CONFIG` can point it at a throwaway `sshd` on loopback (see [bench/README.md](bench/README.md)).

## Building and testing

The wasm bundle for the standalone page and the bench, from `warp/`. T3 loads a different build, see "Running Warp in T3". `wasm-fast` takes about a minute after the first build, `release-wasm` about ten:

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
cargo test -p warp --lib -- terminal::model terminal::remote_tty terminal::settings terminal::history_memory_ledger context_chips::prompt workflows
cargo test -p warp_terminal --lib -- --test-threads=1
cd ../panelwarp && npm install && npm test
WARP_BUNDLE=<bundle dir> node ../bench/run.mjs check
```

- Warp's own CI runs each test in its own process. Under plain `cargo test` the `warp_terminal` secrets tests fail unless run on one thread, and 7 tests in `terminal::view` fail when the whole module runs together. Both are the same without the changes in this repo
- The native test build needs Xcode's Metal toolchain: `xcodebuild -downloadComponent MetalToolchain`
- `bench/run.mjs check` drives the real page in Chrome. See [bench/README.md](bench/README.md)
- Before committing T3 changes, run its checks from `t3code/` with `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=diff.relative GIT_CONFIG_VALUE_0=true vp run check:changed`. Without `diff.relative`, git prints paths from this repo's root, and the script checks none of T3's files. Confirm the file count it prints

## Notes

- Warp tracks four files with Git LFS (`crates/input_classifier/models/onnx/`). They are imported as the small pointer files git stores. The wasm builds so far worked with the pointers
- `panelwarp/scripts/build-warp.sh --t3` with `WARP_SRC` at `warp/` builds T3's bundle from this checkout. Without `--t3`, it and `package.sh` regenerate the patch files from a separate Warp clone, which doesn't fit this layout
- T3's resource monitor needs rustc 1.95 (`sysinfo@0.39.3`), so dev on Warp's 1.92 runs without process telemetry
