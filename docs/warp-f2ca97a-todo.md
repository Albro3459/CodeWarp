# TODO: Warp to upstream f2ca97a, through panelwarp

Branch `warp-upstream-update`, from `t3-0.1.11` at `218fd0eb` (PR #15). One PR stacked on #15 when done.

Warp moves from `c75f182` (Oct 5) to `f2ca97a` (`f2ca97abb213e9484ea1c8ee3aea23929f546507`, Nov 20), 243 upstream commits. The whole pin moves, no cherry-picks. Rust 1.92.0 and wasm-bindgen 0.2.117 don't change, so the build setup stays the same.

What we get:

- Less generated code: one spawn path for all entity types (#16789, -4.7% IR), menus compiled once (#16850, -3.1%), faster trait checks on `ServerApi` (#16787). Measured upstream on native builds only, so bench measures the wasm before and after
- The Tab key behavior fix (#16529), which panelwarp carried as patch 0067
- Everything else is AI, cloud agent, billing and CI work, plus security bumps (rustls, rustls-webpki, aws-smithy-json, zip, busboy, shell-quote) for crates and tools the wasm build doesn't use

What breaks:

- `ExitReason::ShellProcessExited` became `ShellProcessExited { status: ObservedExitStatus }` (#16148). The remote_tty event loop maps `HostControl::Exited(code)` to `ObservedExitStatus::Code(code)`. `TerminalModel::exit` now matches every `ExitReason`, so T3's `ThreadClosed` needs an arm there (`ObservedExitStatus::Unavailable`, like the other non-exit reasons)
- `EventLoopMessage::ShutdownForReplacement` is new (#16539). Upstream's remote_tty ignores it, and ours does the same
- `Input::has_pending_command` became `pending_command: Option<PendingCommand>` with a `has_pending_command()` method (#16808). The queued-command patches set `Some(PendingCommand::InputBuffer)`, which runs the buffer like before
- `exit` now hands off to `finalize_exit` and holds back while a shell replacement is pending. That only happens in shared cloud agent sessions, so typing `exit` should still close the tab. Checked by hand below

## Working copies

Nothing in `~/GitHub/warp`, `~/GitHub/panelwarp` or the main `t3-code-warp` checkout changes.

| Copy | What |
| --- | --- |
| `~/.t3/worktrees/warp-stack/warp` | Blobless clone of `warpdotdev/warp`. `scripts/export-warp-patches.sh` reads the branch `vscode-panel`, and the user's own clone already has one, so the stacks live here |
| `~/.t3/worktrees/warp-stack/target` | Build output for the clone. Direct `./script/wasm/bundle` runs need both `WARP_TARGET_DIR` and `CARGO_BUILD_TARGET_DIR` set to it, or the script looks for the bundle where cargo didn't build it |
| `~/.t3/worktrees/panelwarp/warp-f2ca97a` | Worktree of `~/GitHub/panelwarp`, branch `warp-f2ca97a` from felkru `main` (`b1823a8`), with `npm install` run |
| This worktree | `t3-code-warp`, branch `warp-upstream-update` |

Branches in the Warp clone:

| Branch | Holds |
| --- | --- |
| `felkru-c75f182` | felkru's 74 patches on `c75f182`. Same tree as `settings-sync-fixes~1` in `~/GitHub/warp` |
| `dev-c75f182` | Plus Albro dev's patch 0075. Same tree as `settings-sync-fixes` |
| `felkru-f2ca97a` | felkru's stack rebased onto `f2ca97a`, 73 patches |
| `dev-f2ca97a` | `felkru-f2ca97a` plus 0075, 74 patches. Rebuilt by cherry-pick whenever `felkru-f2ca97a` changes, never committed on directly |
| `vscode-panel` | Points at whichever stack is being exported or packaged |

Rust fixes go into `felkru-f2ca97a`, or into 0075 when only dev needs them, so the two exports never drift apart.

## 1. Rebase the patch stacks

- [x] Clone Warp, rebuild both stacks from the patch files on `c75f182` and check their trees
- [x] `git rebase --onto f2ca97a c75f182` a copy of `felkru-c75f182` into `felkru-f2ca97a`
  - 0067 came out empty, since upstream has the same change as #16529, and rebase dropped it. 73 patches
  - Conflicts in 5 patches: the remote_tty send loop and `encode` match (26, 28, 64) take each patch's code plus the `ShutdownForReplacement` arm, `settings/mod.rs` (51) keeps both modules in order, and `cli_agent_sessions` (58) keeps upstream's `NeedsInput` guard around the patch's status check
- [x] Build: `./script/wasm/bundle --no-split --channel oss --profile wasm-fast --features remote_tty`. Two errors, both fixed in the patch that owns the code by amending it and cherry-picking the later patches back on (autosquash conflicts when a later patch rewrites the same lines)
  - `has_pending_command` in 20 and again in 43, which rewrote that code
  - `ExitReason` in 50, plus the rustfmt form of the same line in 51
- [ ] Clean wasm-fast build
- [ ] `git range-diff c75f182..felkru-c75f182 f2ca97a..felkru-f2ca97a` for review. Any patch that changes beyond conflict resolution gets a reason
- [ ] Cherry-pick 0075 onto `felkru-f2ca97a` as `dev-f2ca97a` and build it

## 2. Test the stacks

On `dev-f2ca97a`, which holds both stacks:

- [ ] `cargo test -p warp --lib -- terminal::model terminal::remote_tty terminal::settings terminal::history_memory_ledger context_chips::prompt workflows`
- [ ] `cargo test -p warp_terminal --lib -- --test-threads=1`
- [ ] A failure counts only if it also passes on `dev-c75f182`. Rerun just the failing tests there
- [ ] `npm test` in the panelwarp worktree
- [ ] Bench `smoke` and `check` against the `dev-f2ca97a` bundle. The default `BENCH_SERVER` (this worktree's `panelwarp/server.js`, Albro dev plus T3's changes) is right, since the update changes no panelwarp JS
- [ ] By hand in the bench page: `exit` closes the tab, Tab completes a command, and the settings pages show nothing new from upstream that embedded builds should hide (patch 19's flag list didn't change)
- [ ] The `felkru-f2ca97a` bundle builds too, since that's what felkru gets

## 3. felkru PR

- [ ] In the panelwarp worktree: `UPSTREAM_COMMIT` to the full `f2ca97a` hash, then export with `vscode-panel` at `felkru-f2ca97a` and `WARP_SRC` at the clone. 73 patches
- [ ] `git am` the exported patches onto `f2ca97a` in a scratch branch and check the tree matches `felkru-f2ca97a`
- [ ] Nothing else in panelwarp names the commit or the patch count. The PR changes only `warp-patches/`
- [ ] No `uncommitted.patch` in `warp-patches/` (the export writes one when the clone has uncommitted changes)
- [ ] PR text says why 0067 is gone, where the three fixes live, links the range-diff, and tells the maintainer to rebuild their `vscode-panel` before their next build, because `build-warp.sh` and `package.sh` export over `warp-patches/`:
  ```sh
  git branch vscode-panel-c75f182 vscode-panel
  git fetch origin f2ca97abb213e9484ea1c8ee3aea23929f546507
  git checkout -B vscode-panel f2ca97abb213e9484ea1c8ee3aea23929f546507
  git am <panelwarp>/warp-patches/0*.patch
  ```
- [ ] Review: range-diff, exported patches, PR text
- [ ] `git ls-remote` shows felkru `main` still at `b1823a8`
- [ ] Commit, push `warp-f2ca97a` to `Albro3459/panelwarp`, open the PR to `felkru/panelwarp` `main`. A reviewer approves the exact push and `gh` commands first

## 4. Albro dev and VS Code

Dev doesn't wait for felkru to merge. If felkru changes the PR, pull those changes into dev later.

- [ ] In the panelwarp worktree, a detached `origin/dev` runs `git merge --no-ff --no-commit warp-f2ca97a`, so no new local branch is needed. The merge may finish without conflicts and still leave the old 0075 (built on `c75f182`) beside 0001–0073, so the export always runs, with `vscode-panel` at `dev-f2ca97a`. Patch files are never edited by hand
- [ ] Before committing: 0001–0073 are byte-identical to `warp-f2ca97a`'s, the `git am` round trip onto `f2ca97a` gives `dev-f2ca97a`'s tree, and a second export leaves `git status` clean
- [ ] `npm test`, review
- [ ] `git ls-remote` shows Albro `dev` still at `be26673`, then a fast-forward push of `HEAD:dev`. A reviewer approves the exact push first
- [ ] `scripts/install-local.sh` from the panelwarp worktree at the new dev commit (it needs dev's `fork-version.sh`, so only after the merge commit), with `WARP_SRC` at the clone and `WARP_TARGET_DIR` at the clone's target. The clone has `vscode-panel` checked out at `dev-f2ca97a`: `build-warp.sh` builds the checked-out tree, `package.sh` compares the bundle with HEAD's commit time, and both export `vscode-panel`. The export must leave `git status` clean
- [ ] `code --list-extensions --show-versions` shows `0.1.19-fork.g<new dev>`. The user reloads the VS Code window themselves

## 5. t3-code-warp

- [ ] Before: release-wasm bundle of `t3-0.1.11`, its size raw and after the same `wasm-opt` pass `build-warp.sh --release` uses, and bench `load` and `check`
- [x] `git fetch --depth 1 upstream-warp f2ca97abb213e9484ea1c8ee3aea23929f546507:refs/upstream/warp/f2ca97a`. `refs/upstream/warp/base` stays at `c75f182`, since other worktrees share the refs and `git subtree` needs that commit
- [ ] `git subtree merge --prefix=warp --squash refs/upstream/warp/f2ca97a`. In a conflicting file, start from `dev-f2ca97a`'s version and reapply T3's change to it (the diff from `dev-c75f182` to the old `warp/`), which already carries the panelwarp fixes. T3's remote_tty match keeps its `Disconnect` arm, and `ThreadClosed` gets its arm in `TerminalModel::exit`
- [ ] `git subtree pull --prefix=panelwarp upstream-panelwarp dev` to the new dev commit. `warp-patches/` conflicts resolve by trashing the folder again
- [ ] Check the merge kept T3's changes: `git archive` `dev-c75f182` and `dev-f2ca97a` into the scratchpad, then `git diff --no-index` each against the matching `warp/`. The two diffs should match apart from context and the `ThreadClosed` arm
- [ ] README table: Warp at `f2ca97a` with 74 panelwarp patches, panelwarp at the new dev commit. The research notes in `docs/` that cite `c75f182` describe what was inspected then and stay as they are
- [ ] Build wasm-fast. Run the Rust tests from step 2, `npm test` in `panelwarp/`, bench `smoke` and `check`, stage 2 `check`, and the `exit` and Tab checks
- [ ] After: release-wasm, the same size and bench `load` numbers, recorded here
- [ ] Review, fix what's real
- [ ] Commit at checkpoints: the warp merge, the panelwarp pull, README and this TODO

## 6. Ship

- [ ] A reviewer approves the push and `gh pr create` commands and the PR text
- [ ] Push `warp-upstream-update`, open the PR against `t3-0.1.11`
- [ ] Link the felkru and t3-code-warp PRs to the thread
- [ ] The Warp clone, its target and the panelwarp worktree stay until the PRs merge
- [ ] Tell the user: `vscode-panel` in `~/GitHub/warp` is still on `c75f182`. A `build-warp.sh` or `package.sh` run from new dev against that clone exports the old stack over `warp-patches/`

Done when the felkru PR is open, Albro dev has the new pin, VS Code runs the new fork build, and the t3-code-warp PR is open on top of #15.
