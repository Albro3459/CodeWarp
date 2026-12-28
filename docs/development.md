# Working on CodeWarp

How this repo is put together, how to pull upstream changes, and how to build and test from source. The [README](../README.md) covers installing a release.

`warp/` is the only copy of the Warp changes. Upstream panelwarp ships them as patch files in `warp-patches/`, and this repo deletes that folder.

File paths inside `docs/` still point at the old separate checkouts.

## Naming

What a user sees in the web UI says CodeWarp. [T3's trademark policy](../t3code/TRADEMARK.md) asks forks to use their own branding, and CodeWarp shouldn't look like an official T3 Code build.

Everything else keeps T3 Code's names. That includes the server and its output, what agents and subagents are told, `T3CODE_*` variables and `~/.t3`. They're reliable as they are, and upstream imports conflict less. [CodeLaunch](https://github.com/Albro3459/CodeLaunch) runs CodeWarp the same way it runs T3, with only a different `T3_PACKAGE`, and it waits for the server's `T3 Code server is ready.` line, so that line stays. A hint that names a command says `codewarp`, since that's what the user types.

## Remotes

| Remote | Repo |
| --- | --- |
| `origin` | `Albro3459/CodeWarp` |
| `upstream-t3` | `pingdotgg/t3code` |
| `upstream-warp` | `warpdotdev/warp` |
| `upstream-panelwarp` | `Albro3459/panelwarp` |

The upstream remotes and the `git fetch --all` skip live in `.gitconfig` at the repo root. Git does not read that file until a clone turns it on.

## Setting up a clone

```sh
git clone git@github.com:Albro3459/CodeWarp.git
cd CodeWarp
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
git subtree merge --prefix=t3code --squash -m "Update T3 Code under t3code to vX.Y.Z" refs/upstream/t3code/vX.Y.Z
```

Replace `X.Y.Z` with the version you are importing, and keep the upstream tag under `refs/upstream/`. Resolve the conflicts first, then set T3's package manifests to the version and install. Upstream tags still carry the previous version in the manifests, and the merge can bring it in without a conflict, so this step runs on every import. Then set CodeWarp's version, which restarts at `-warp.1`:

```sh
(cd t3code && node .github/scripts/set-release-version.cjs X.Y.Z && vp i)
npm run version:update
```

A single `vX.Y.Z` tag at this repo's HEAD overrides the manifest version in T3 builds when the release manifests are clean. Rebuild T3's Warp bundle (step 2 of [Running Warp in T3](#running-warp-in-t3)), so Warp's About page shows the new version. Update `vp` too when the import moves `vite-plus` in `t3code/pnpm-workspace.yaml` (`vp upgrade`).

The `ws` pin in `t3code/pnpm-workspace.yaml`'s catalog is ahead of T3 v0.1.18's 8.22.0, for GHSA-37g9-w4hg-h9qr, GHSA-w7p6-25gg-jppr and GHSA-rx28-c24h-x234. When an import conflicts on that line, keep the newer version.

Node is 26.15.1, the same as T3 v0.1.18's, with Node's December 2026 security fixes: the HTTP parser in 26.15.0 and `JSON.parse` (CVE-2026-143945) in 26.15.1. `.nvmrc` and `engines.node` in `t3code/package.json` must match: `build:release` checks the running Node against `.nvmrc`, and T3's single-executable build checks it against `engines.node`. When an import conflicts on `engines.node`, keep the newer version in both.

CodeWarp saves the right panel's tabs under its own key, `codewarp:right-panel-state`, in `t3code/apps/web/src/rightPanelStore.ts`. T3 and CodeWarp share browser storage when they're served from the same address, and their saved tabs differ, so keep that key when an import changes the store.

T3's `t3code/oxlint-plugin-t3code/legacy-mock-soup-allowlist.json` lists the test files still allowed to use `vi.mock`, `Layer.mock` or stub services that die. CodeWarp's suites that mock its file, SSH host and Warp services, including the Warp HTTP tests, are in it, so keep those entries when an import changes the list.

T3 v0.1.18 dropped the `@t3tools/contracts` root export and the `effect` barrels. CodeWarp's file types are at `@t3tools/contracts/files`, listed in `t3code/packages/contracts/package.json`, and Effect modules import as `import * as X from "effect/<path>"`.

CodeWarp's lines in `t3code/AGENTS.md` and the `test-t3-app` skill send agents to [testing.md](testing.md) to test in a browser, so keep them when an import changes those files.

CodeWarp's UI strings have keys in T3's translation catalogs (`t3code/apps/{web,mobile}/src/i18n/translations/*.json`). When those files conflict, or `i18n:check` says they don't match the source, take upstream's copies and regenerate them, which adds CodeWarp's keys back in English. Then copy CodeWarp's translations back from the commit before the merge, which is `HEAD` until the merge is committed:

```sh
git checkout --theirs -- t3code/apps/web/src/i18n/translations t3code/apps/mobile/src/i18n/translations
(cd t3code/apps/web && vp run i18n:generate)
(cd t3code/apps/mobile && vp run i18n:generate)
node scripts/restore-translations.mjs HEAD
(cd t3code && vp fmt apps/web/src/i18n/translations apps/mobile/src/i18n/translations)
(cd t3code && vp run i18n:check)
```

T3's web tests share one Vite cache, so run one Vitest process at a time in `t3code/apps/web`. On a fresh checkout the first browser run can fail with "Failed to fetch dynamically imported module" while that cache builds. Run it again.

Warp, to a newer upstream commit. Fetching a commit takes its full hash, and each import gets a ref of its own, so a worktree still on an older import keeps the commit it needs:

```sh
git fetch --depth 1 upstream-warp <full hash>:refs/upstream/warp/<short hash>
git subtree merge --prefix=warp --squash refs/upstream/warp/<short hash>
```

`warp/Cargo.lock` is ahead of `f2ca97a` for security fixes: `url`, `anyhow`, `crossbeam-epoch`, `event-listener`, `plist` and `quick-xml` from Warp's #17015, and `serde_json` 1.0.157 for RUSTSEC-2026-0650 and RUSTSEC-2026-0649. Keep the newer side of any conflict there. `warp/` also has Warp's #17050, which detects newer OpenAI and Anthropic API keys in secret redaction. It also has #17098, which keeps Bash's preexec flag when a prompt callback runs after Warp's. If a pull conflicts in `warp/crates/secret_redaction` or `warp/app/assets/bundled/bootstrap/bash.sh`, take upstream's side.

When a Warp pull changes the pin in `warp/rust-toolchain.toml`, install that toolchain and make it the default. rustup does not download a missing toolchain on its own here, so the build fails until this is done:

```sh
cd warp
rustup toolchain install
rustup default <new version>
```

panelwarp, after new commits on `dev`:

```sh
GIT_LFS_SKIP_SMUDGE=1 git subtree pull --prefix=panelwarp upstream-panelwarp dev
```

The fetched upstream commits live under `refs/upstream/`. `git subtree` needs the last imported commit to still exist locally, so keep those refs.

panelwarp keeps four of its fallback fonts in Git LFS, and this repo keeps them as plain files without panelwarp's `.gitattributes`. A pull that changes one of those fonts or `.gitattributes` conflicts. Keep the plain files, delete `panelwarp/.gitattributes` again, and copy a changed font from a panelwarp clone that has its LFS objects. When upstream moves another font into LFS, its `.gitattributes` conflicts and the font itself arrives as a small pointer file without a conflict. Without `GIT_LFS_SKIP_SMUDGE=1`, git-lfs tries to download that font from this repo instead, and the pull stops. If that happened, delete `panelwarp/.gitattributes` and `git restore` the font before pulling again.

Check for pointers after every pull. This should print nothing:

```sh
git grep -l 'git-lfs.github.com/spec' -- ':/panelwarp'
```

Restore each file it prints with `git checkout HEAD -- <path>`, or copy it from a panelwarp clone if the font changed.

A changed font or one newly in LFS keeps its pointer in panelwarp's history, so git-lfs and GitHub refuse the push until this repo's LFS storage has that font. Fetch it from panelwarp before pushing, and the push uploads it:

```sh
git lfs fetch upstream-panelwarp upstream-panelwarp/dev
```

## Warp changes that arrive through panelwarp

The folder `panelwarp/warp-patches/` is deleted here, so check for it after every panelwarp pull. A new patch comes back without a conflict, and a changed patch or `UPSTREAM_COMMIT` conflicts. Upstream rewrites every patch header on each build, so compare the patch contents to find what really changed.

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
| fnm and Node 26.15.1, pinned in `.nvmrc` and `t3code/package.json` | `brew install fnm`, then `fnm install 26.15.1` |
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

T3 starts panelwarp's PTY daemon on first use, and the daemon outlives dev server restarts. Its shells get the environment it started with. It keeps a closed page's shells for 10 minutes, and exits 5 minutes after its last shell once no page has Warp open. A daemon from before an update doesn't wait for the page.

Test against `~/.t3/dev`, never `~/.t3/userdata`.

## Releases

A release is a macOS arm64 archive on GitHub, `codewarp-<version>-darwin-arm64.tar.gz`, and the `@albro3459/codewarp` npm launcher that downloads it. The archive holds T3's single executable with Warp's bundle in `warp/` and panelwarp's PTY host in `panelwarp/`, which T3 finds beside the executable. The version in the root `package.json` is T3 Code's plus `-warp.N`, and the app reports it too.

It needs the tools from [Running Warp in T3](#running-warp-in-t3), Rust 1.95.0 for T3's resource monitor (`rustup toolchain install 1.95.0 --profile minimal`) and Xcode's command line tools for its C file (`xcode-select --install`), `cargo-about` 0.8.4 for the Rust crates' license notices (`cargo install cargo-about@0.8.4 --locked`), and `gh` and `npm` signed in. The build runs on Node 26.15.1:

```sh
npm run version:update      # -warp.N+1 after a release. After an import, its PR set it already
git commit -am "<version>"   # when the version changed
fnm exec --using 26.15.1 npm run build:release
npm run deploy
```

- `build:release` builds HEAD in a temporary worktree into `release/<version>/` (about 20 minutes, mostly Warp) and runs T3's archive smoke test. The worktree keeps out uncommitted edits and ignored env files, and the build drops the shell's `T3CODE_`, `VITE_` and `EXPO_PUBLIC_` variables, so no dev origins get baked in. T3 Connect's public settings come from `t3code/.env.example`, which holds the values T3's official builds use. The build fails if the executable is missing them, or if the archive or launcher names this machine's user, home folder or hostname, and records the commit and both files' hashes in `BUILD.json`
- `-- --allow-dirty` builds this checkout as it is, for testing, and `deploy` refuses that build
- `deploy` checks the files against `BUILD.json`, tags the built commit `v<version>` and pushes the tag, creates the GitHub release with the archive and `SHA256SUMS`, then publishes the launcher with `npm publish --tag latest`. npm needs the tag for a prerelease version. The launcher downloads from the release, so npm goes last. After a failure, run it again: it skips the steps that finished, once it has checked they match this build
- The tag is the release's complete source, which the AGPL requires the project to offer
- A release runs on the real data in `~/.t3`, through `npx` or [CodeLaunch](https://github.com/Albro3459/CodeLaunch)'s `T3_PACKAGE`. One whose T3 version adds database migrations upgrades that database on its first run, and an older T3 may not open it after that
- `T3CODE_RELEASE_BASE_URL` points the launcher at another copy of the release files, such as a local folder served over HTTP

## Building and testing

The wasm bundle for the standalone page and the bench, from `warp/`. T3 loads a different build, see [Running Warp in T3](#running-warp-in-t3). `wasm-fast` takes about a minute after the first build, `release-wasm` about ten:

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
- `bench/run.mjs check` drives the real page in Chrome. See [bench/README.md](../bench/README.md)
- Agents check changes in a real page with br0wser. See [testing.md](testing.md)
- Before committing T3 changes, run its checks from `t3code/` with `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=diff.relative GIT_CONFIG_VALUE_0=true vp run check:changed`. Without `diff.relative`, git prints paths from this repo's root, and the script checks none of T3's files. Confirm the file count it prints

## Notes

- Warp tracks seven files with Git LFS: the input classifier's ONNX models and the Windows PDBs. This repo keeps them as the small pointer files git stores, since their contents were never uploaded to its LFS storage, and `warp/.gitattributes` leaves them out of the LFS filter so a clone with git-lfs installed doesn't fail downloading them. The wasm builds work with the pointers
- `panelwarp/scripts/build-warp.sh --t3` with `WARP_SRC` at `warp/` builds T3's bundle from this checkout. Without `--t3`, it and `package.sh` regenerate the patch files from a separate Warp clone, which doesn't fit this layout
- T3's resource monitor needs rustc 1.95 (`sysinfo@0.39.3`), so dev on Warp's 1.92 runs without process telemetry
