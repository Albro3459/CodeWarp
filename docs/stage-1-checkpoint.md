# Stage 1 checkpoint

Nov 16, 2026, branch `warp-surface`. Stage 1 of [warp-surface-plan.md](warp-surface-plan.md) is built and committed. W opens Warp in T3's right panel, and its shells survive T3 server restarts, page reloads and "Reload Warp". 10 of the 11 done-when items pass in automated checks. Item 2 has a unit test only, and a few checks are left for a person.

The plan's "Stage 1 results" section has the full done-when table and every measurement. This page records the rest: the commits, how to run it, the tests, review findings left as they are, and what's still open.

## Commits

| Step | Commits |
| --- | --- |
| 1, server routes and PTY proxy | `659dd783` |
| 2, host config global and T3's host page | `fb6017e9`, `a3b9f6ad` |
| 3, measurements and the go/no-go gate | `4942bd01` |
| Settings revision of the plan | `afd030e3` |
| 4, the surface | `338067b1` (surface), `6a7a57cc` (bench, hidden Warp holds its frames) |
| 5, saved layout | `77cd71d8` (daemon), `7ca095db` (saved layout), `797dcc03` (bench) |
| 6, settings sync | `79a67add` (panelwarp store), `ad45e408` (route and host page sync), `ebbbc7e7` (bench) |
| 7, terminal only | `c8cac007` (terminal-only gates), `74b2d0a8` (bench) |
| Results | `68db0d32` (Stage 1 results in the plan) |

## What it needs

macOS on Apple silicon, like the machine stage 1 was built on. The versions are the ones it was built with.

| Tool | Version | Install |
| --- | --- | --- |
| Homebrew | | [brew.sh](https://brew.sh) |
| fnm and Node | Node 26.13.1, pinned in `t3code/package.json` | `brew install fnm`, then `fnm install 26.13.1` |
| Vite+ (`vp`, which brings its own pnpm) | 1.6.0 | `curl -fsSL https://vite.plus \| bash` |
| rustup and Rust | 1.92.0, pinned in `warp/rust-toolchain.toml` | `brew install rustup`, then the commands below |
| wasm-bindgen | exactly 0.2.117 | `cargo install wasm-bindgen-cli --version 0.2.117 --locked` |
| LLVM, binaryen (`wasm-opt`) and brotli | | `brew install llvm binaryen brotli` |
| cargo-nextest | 0.9 | `cargo install cargo-nextest --locked`, for Warp's tests |
| Google Chrome | | For `bench/` |

Rust, after rustup is on the PATH:

```sh
rustup default stable
rustup toolchain install 1.92.0 --profile minimal --component rustfmt,clippy
rustup target add wasm32-unknown-unknown --toolchain 1.92.0
```

`~/.zshrc`:

```sh
export PATH="/opt/homebrew/bin:$PATH"
export PATH="/opt/homebrew/opt/rustup/bin:$PATH" # Homebrew's rustup is keg-only
export PATH="$HOME/.cargo/bin:$PATH" # wasm-bindgen and cargo-nextest
eval "$(fnm env --use-on-cd --shell zsh)" # picks Node 26.13.1 in t3code/ from its package.json
. "$HOME/.config/vite-plus/env" # the Vite+ installer adds this line
```

Warp's bundle script finds LLVM's clang at `/opt/homebrew/opt/llvm/bin/clang` by itself. Warp's native tests also need Xcode's Metal toolchain (see the root README).

## Running it

Agents test against the dev home, `~/.t3/dev`. A run on the real data in `~/.t3/userdata` happens only when the user asks for one, and agents don't use it for testing.

1. `vp i` in `t3code/`, and `npm ci` in `panelwarp/`.

   Newer npm may skip node-pty's install script. If its prebuilt `spawn-helper` lacks execute permission, Warp shells fail with `posix_spawnp failed`. Stage 2 preflight reports the selected helper path and repair command. On Apple silicon, you can also check it after install:

   ```sh
   ls -l panelwarp/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper
   ```

   If your user lacks execute permission, run `chmod u+x` on the helper. You can also run `npm install-scripts approve node-pty` and install again. npm records the approval in `panelwarp/package.json`.
2. Build the bundle from the repo root. It takes about 10 minutes:

   ```sh
   WARP_SRC="$PWD/warp" WARP_TARGET_DIR="$PWD/warp/target" panelwarp/scripts/build-warp.sh --release --t3 warp/target/t3-bundle/current
   ```

   `--t3` builds with `remote_tty,terminal_only` and writes the brotli copies T3 serves.
3. Start the dev server from `t3code/`. With no home set, `vp run dev` uses `~/.t3/dev`. Don't set `T3CODE_HOME`, `VITE_HTTP_URL` or `VITE_WS_URL`:

   ```sh
   T3CODE_WARP_BUNDLE_DIR="$PWD/../warp/target/t3-bundle/current" T3CODE_PANELWARP_DIR="$PWD/../panelwarp" vp run dev
   ```

4. Pair a browser with the pairing URL the server logs at startup. It lasts 24 hours. For a new one, run this from `t3code/apps/server` with the Node version `t3code/package.json` pins (26.13.1):

   ```sh
   node src/bin.ts auth pairing create --dev-url http://localhost:5733 --base-url http://localhost:5733 --ttl 1h
   ```

   Leave out `--base-dir` and run it without `T3CODE_HOME`. Either one makes the command use `userdata` instead of `dev`.
5. Open a thread, open the right panel, and press W.

T3 starts panelwarp's PTY daemon on first use, and the daemon outlives dev server restarts. Its shells get the environment it started with. It exits 5 minutes after its last shell, and keeps a closed page's shells for 10 minutes.

### On real data

The user runs T3 on `~/.t3/userdata` through CodeLaunch. On CodeLaunch's `t3-code-warp` branch, `T3_WARP_REPO` points to the service copy that runs T3 from source. That needs steps 1 and 2 above and the web client, built with `VITE_HTTP_URL= VITE_WS_URL= vp run --filter @t3tools/web build` in `t3code/`. A full `vp run build` also builds T3's marketing site. See the [Stage 2 checkpoint](stage-2-checkpoint.md#repeat-deployment-and-operator-checks) for the live setup and rollback.

This checkout's database schema matches T3 0.1.10 (migrations up to 096). After a merge from upstream T3 that adds migrations, running it on real data upgrades the database, and the installed T3 may not open it after that. A checkout still on 0.1.9 stops at 081, so its first run after this update upgrades `~/.t3/userdata` to 096.

## Tests

- **T3**
  - `vp test run apps/server/src/warp/`: 33 of 33 pass.
  - The web store and routed-key tests pass.
  - `check:changed` covered 26 files. Format, lint, typecheck, knip and the React Compiler check pass, and 257 of 257 tests pass in 14 files. The 5 browser test files, `RightPanelTabs.browser` among them, didn't start (see [Open](#open)).
- **panelwarp:** `npm test`, 69 of 69.
- **Warp**
  - The wasm `cargo check` passes with and without `terminal_only`.
  - Targeted nextest runs show no new failures. 3 teams-page tests fail in the default build, and 18 tests that expect AI on fail in the `remote_tty` build. Both sets fail the same way without `terminal_only`.
  - No new Clippy warnings, and `cloud_object_models` passes 41 of 41.
- **Bench**, on the final bundle (commands in [bench/README.md](../bench/README.md)):

  | Scenario | Result |
  | --- | --- |
  | `surface.mjs page` | 5 of 5 |
  | `surface.mjs surface` | 19 of 19 |
  | `surface.mjs layout` | 6 of 6 |
  | `surface.mjs settings` | 9 of 9 |
  | `surface.mjs restart` | 3 of 3 |
  | `terminal.mjs` | 7 of 7, twice in a row |
  | `pty.mjs flood` | All pass |
  | `run.mjs check` | 15 of 15, on the step 2 and step 7 bundles |

## Done-when list

| # | Item | Result | How it was checked |
| --- | --- | --- | --- |
| 1 | W opens Warp in the thread's folder, typing works, Ctrl-C stops `yes` | Pass, with a caveat | `surface`. Ctrl-C after `yes` takes 0.5–0.7 s through Warp, under a second but not instant. A plain Node client gets it in 44 ms |
| 2 | Disabled row on another environment | Unit test only | The dev database has no second environment |
| 3–6 | The iframe never reloads or shows outside the panel, thread switches, hiding, menus, keys | Pass | `surface`. With panel animations on, Warp never showed outside the panel in about 1,400 frames |
| 7, 9 | Reload Warp and a page reload bring back the shells | Pass | `layout`, 2 of 2 shells taken over each time |
| 8 | A dev server restart keeps the shells | Pass | `restart`, with a server-only restart. Restarting all of `vp run dev` also reloads the page through Vite, which item 9 covers |
| 10 | Settings sync through T3's files | Pass | `settings`. A setting changed in Warp reaches `settings.toml` in about 200 ms, and other tabs and browsers pick it up |
| 11 | Warp is only a terminal | Pass, except ssh and `claude` | `terminal.mjs`, plus its screenshots of the palette, settings, Warpify and the block menu |

## Measurements

Same machine (Apple M4 Pro, Chrome 157). The full tables are in the plan.

| | T3's page | Standalone page |
| --- | --- | --- |
| Prompt, warm | 779 ms | 795 ms |
| Prompt, cold | 885 ms | 816 ms |

- Cold loads on T3 are slower because the browser decodes the brotli wasm.
- Against step 2's bundle, step 7's wasm is 0.26 MB smaller, a fresh page uses 24.8 MB of wasm memory instead of 26.6 MB, and the warm prompt is about 20 ms faster.
- Floods run at 31–49 MB/s through T3's proxy, and T3's server memory stays flat.
- Key to frame in Warp while a hidden Warp tab floods: 12 / 16 / 18 ms (median, 95th percentile, max).
- Typing in T3's composer during a hidden flood: 8 / 12 / 32 ms.
- A hidden Warp draws nothing. Its main thread sits at 0.9% idle and 2.4% at 50 KB/s, but reaches 97% during a full-speed flood, because Warp still parses everything it receives.
- Renderer memory is 539 MB for T3 alone and 652 MB with Warp open.

## Departures from the plan

Each one is also recorded in the plan.

- **Settings (decision 10):** rewritten at the user's direction before step 6. Editing stays in Warp, and the files live on T3's server through panelwarp's store. T3 has no settings page, RPC or contract change.
- **Hidden Warp (decision 12):** the host page holds Warp's animation frames while the frame is hidden. No Rust change.
- **Keys (decision 9):** Cmd+B, Cmd+Shift+T and keys without Cmd or Alt stay with Warp or the shell. A click into Warp used to leave the keyboard with T3, and the host page now focuses Warp's canvas on a mouse press.
- **Reload Warp (decision 2):** the daemon waits up to 1.5 s for a pane's old socket before it gives the pane a new shell.
- **Saved layout (decision 11):** restoring a layout reloads the frame under the chosen tab id. The page works without Web Locks on plain HTTP.
- **Terminal only (decision 13):** local shells keep `TERM_PROGRAM`. The wasm shrank by 0.26 MB, not the 1 MB the plan guessed.
- **Compression (decision 5):** the switch for the tunnel measurement moved to stage 2.

## Review findings left as they are

- Restoring a layout that's live in another browser gave two pages one tab id in Stage 1. [Stage 2](stage-2-checkpoint.md) copies the layout under new IDs.
- Settings sync: a page that saves into a broken `settings.toml` isn't told what the store kept, and the folder watcher can die on Linux. Both are known limits.
- Narrow races, accepted for the PoC: read-modify-rename against an editor's save, keepalive ordering at `pagehide`, and polling for the old socket where an event would do.
- Kept on purpose in Warp: needs-attention notifications (they also cover password prompts), the analytics and crash-reporting toggles (telemetry is off anyway), and the pane-focus keys.
- Routed keys can't include Option plus a symbol, or Space.
- Two suggestions from the step 1 and 2 reviews weren't taken: building Warp's shell environment with T3's terminal environment builder, and having the bench pair itself again.

## By hand

The list is in [bench/README.md](../bench/README.md#by-hand):

- The disabled Warp row on a thread from another environment.
- Cmd+T and Cmd+W in an app window.
- Warpify over `ssh`.
- `claude` in a pane shows no agent footer.
- A keybinding changed on Warp's own shortcuts page lands in `keybindings.yaml`.
- The shortcuts page has no code review, editor, notebook or agent rows.
- "Restore Warp tabs" and "Reload Warp" in T3's desktop app menus.

## Open

- T3's 5 browser test files needed Playwright's Chromium 1248. Once it was installed (Nov 18, `npx playwright install chromium` in `t3code/apps/web`), they passed with the rest of the web browser tests, 966 tests in 199 files, on the per-thread tabs branch.
- A full-speed flood in a hidden Warp keeps T3's main thread 97% busy. T3 stays responsive through it. Pausing the socket reads while hidden would fix it.
- [Stage 2](stage-2-checkpoint.md) serves the custom frontend through the existing Cloudflare Tunnel. Per-thread tab sets remain a candidate for the evaluation.
