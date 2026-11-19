# bench

Measures Warp running in a browser page: load time, memory per tab and per block of output, how the page keeps up with fast output, and what tab events cost. Results from the first pass are in [docs/measurements.md](../docs/measurements.md).

It drives the standalone page host (`panelwarp/server.js` plus `panelwarp/media/host.html`), or with `BENCH_TARGET=t3` T3 Code's host page on the dev server (see [Warp in T3 Code](#warp-in-t3-code)). Nothing in `warp/` or `panelwarp/` is changed. A probe script is injected into the page before it loads.

## What it needs

- macOS. `footprint.py` reads process memory through `libproc`
- Node 22, Python 3, Google Chrome
- `npm install` in `panelwarp/`
- `playwright-core`, either installed where Node can find it or the copy that ships with `br0wser`
- A Warp wasm bundle built with `remote_tty`, the folder that holds `wasm/warp.js`

## Running

```sh
export WARP_BUNDLE=<bundle dir>
node bench/run.mjs <scenario>
```

The first run starts a separate Chrome with its own profile and leaves it open for later runs. It starts in the background, and each page opens in a window of its own behind the other windows on screen, so a run does not take the keyboard from whoever is at the machine. Keys go to the page over the debugging port, not through the system. The windows can be covered but must not be minimised, and it should be the only thing using that Chrome. Each run starts its own PTY host on fixed ports and stops it at the end.

The machine has to stay awake. A run that sits for minutes without output on an idle machine is usually the machine napping, and it carries on when the machine wakes.

Shells start with an empty zsh config, so prompt times do not depend on the machine's setup and bench commands stay out of the real shell history. Only the `load` scenario also runs with the real config.

Warp on the web keeps its settings in the page's localStorage. A scenario can set some before the page loads, and every run first removes the ones a scenario may set, so nothing carries over.

Raw results are written as JSON outside the repo, to `$BENCH_OUT_DIR` or the system temp folder. Screenshots go there too. They show the machine's user and host name, so keep them out of commits.

| Variable | Default |
| --- | --- |
| `WARP_BUNDLE` | none, or pass the bundle dir as the second argument |
| `BENCH_OUT_DIR` | `<tmp>/warp-bench` |
| `BENCH_CHROME` | Google Chrome in `/Applications` |
| `BENCH_CHROME_PORT` | `9241` |
| `BENCH_PROFILE_DIR` | `~/.br0wser/profiles/warpbench` |
| `BENCH_PTY_PORT`, `BENCH_STATIC_PORT` | `3041`, `8091` |
| `BENCH_SERVER` | `panelwarp/server.js`. Point it at another copy to compare two versions of the PTY host |
| `BENCH_TARGET` | unset. `t3` runs the scenarios against T3's host page |
| `BENCH_T3_ORIGIN` | `http://localhost:5733`, the dev page's origin from the `[dev-runner]` line |
| `BENCH_T3_STATE_DIR` | `~/.t3/dev`, the dev server's state folder. A dev server started in a linked worktree keeps it in `<worktree>/.t3/userdata` |
| `BENCH_T3_PAIRING_URL` | none. Needed once, to give the bench Chrome a session on the dev origin |
| `BENCH_DETACH_TIMEOUT_MS` | `60000`. What the dev server's `T3CODE_WARP_DETACH_TIMEOUT_MS` is set to, for `surface.mjs lease` |

## Scenarios

| Scenario | Reports |
| --- | --- |
| `smoke` | Checks that hooks, typing, a new tab and a split work |
| `load` | Time from navigation to each load phase and to the first usable prompt, cold and warm |
| `tabs` | Memory and idle CPU for 1 to 20 idle tabs, after closing them, and after opening them again |
| `splits` | Memory for 1 to 6 panes in one tab |
| `idle` | CPU of an idle page with 1 tab and with 20 |
| `scrollback` | Memory kept per large block of plain and coloured output, and whether clearing frees it |
| `ansi` | Memory kept per block of coloured output, from a fresh page |
| `blocks` | Memory kept per short command |
| `flood` | Fast and steady output, in the visible tab and in a hidden one |
| `sustained` | A longer flood, to see how far the page falls behind and what the PTY host buffers |
| `busy` | Typing latency in the visible tab while hidden tabs print |
| `switch` | Time to switch between tabs that hold output |
| `newtab` | Where the time goes when a tab is opened with up to 30 tabs open |
| `fanout` | What every other shell is sent when a tab is opened, switched to or closed |
| `churn` | Memory before and after 400 switches between 10 idle tabs |
| `budget` | Memory over 70 full plain blocks and 30 coloured ones in one pane, to see the history budget hold |
| `short` | Memory over 1,200 one line commands in a pane with an 8 MB history budget, to see short blocks counted at what they hold |
| `pages` | Memory while four tabs take turns printing 72 full blocks under a 64 MB limit on all history |
| `check` | Pass or fail checks for the fixes that came out of the measurements. Exits non-zero if one regresses |

## How things are measured

- **Usable prompt.** The first `Precmd` hook after `Bootstrapped` on the pane's WebSocket, plus two animation frames. The shell prints an earlier prompt before Warp's bootstrap has run, and that one does not count
- **Wasm memory.** The size of the instance's linear memory. It only grows. Space freed inside it is reused but never returned, so a series has to run until the growth per step settles
- **Process memory.** `phys_footprint`, the number Activity Monitor shows. The page's renderer is the Chrome renderer that used the most CPU while the page loaded
- **Key to frame.** From a `keydown` to the second animation frame after it. It can be up to one refresh interval too long
- **Flood timing.** `flood.py` records when its writes started and ended. The page is done when the command's `Precmd` hook has arrived and the main thread has gone quiet

The probe adds a frame clock that costs about 2.5% of a core. The `idle` scenario turns it off. The other CPU figures include it.

## Warp in T3 Code

These scripts check the Warp surface in the T3 Code dev server ([docs/warp-surface-plan.md](../docs/warp-surface-plan.md)). Start the dev server with `T3CODE_WARP_BUNDLE_DIR` (a folder built with `panelwarp/scripts/build-warp.sh --t3`) and `T3CODE_PANELWARP_DIR` set. The first run needs `BENCH_T3_PAIRING_URL`, a pairing link from the dev page's Settings, after which the bench Chrome keeps the cookie. The link and the cookie are never printed or saved.

| Script | Checks |
| --- | --- |
| `node bench/pty.mjs flood` | The PTY route from Node: no session gets 401, compression is off, T3's memory stays flat while a client ignores a `yes` flood, the shell pauses, and ctrl-c gets through |
| `node bench/pty.mjs restart` | Holds a shell while the dev server is restarted by hand, then reconnects to the same shell |
| `node bench/surface.mjs page` | The host page alone at `/api/warp/` reaches a prompt, writes only `warp:` keys, and sends nothing off the dev origin for 65 s |
| `node bench/surface.mjs surface` | Step 4 on the real surface, with T3's panel animations on for the run: W opens Warp in the thread's folder, ctrl-c, routed and Warp-owned chords, menus above Warp, Settings and Usage hide it, surface switches, panel close, maximize, the narrow-window sheet and drag resize never reload Warp or show it outside the panel, thread switches, Reload Warp |
| `node bench/surface.mjs layout` | Step 5: the layout is saved under the browser tab's id, a page reload and Reload Warp take over the shells, a second tab gets its own layout, a duplicated tab starts fresh, and "Restore Warp tabs" brings back a closed tab's shell |
| `node bench/surface.mjs settings` | Step 6: the first browser seeds T3's settings files, a zoom change made in Warp reaches settings.toml, another tab and another browser (a separate browser context) re-read it, keybindings, an edit on disk reaches running Warps, a fresh browser starts from the files. Moves the settings files aside for the run, which resets every open Warp on that T3 |
| `node bench/surface.mjs links` | Cmd+click on paths printed in Warp, on a thread whose workspace has a package.json (picked from the dev database): a workspace path and the same file as an absolute path open editable at their line, `/etc/hosts` opens read-only, a folder opens in the folder view, a path that doesn't exist never resolves, a plain click opens nothing, each resolve-paths answer matches the file system candidate by candidate, "Reveal in Explorer" opens the containing folder, and the panel switches back to the same Warp. Closes the panel's other tabs |
| `node bench/surface.mjs settings-file` | Warp's "Open settings file" and "Open keybindings file" buttons open the files in T3's file surface, editable: an edit autosaves and reaches Warp's storage, a change from Warp shows in the clean buffer, a change on disk behind an edit shows the conflict ("Discard my edits", "Save mine over it"), TOML that doesn't parse isn't saved. Copies the settings files to `$BENCH_OUT_DIR/settings-file-backup` and writes them back at the end, which resets every open Warp on that T3 |
| `node bench/surface.mjs restart` | Holds a shell in the surface while T3's server restarts (`touch t3code/apps/server/src/bin.ts`), then checks the pane reconnects to the same shell |
| `node bench/surface.mjs threads` | Warp tabs per thread, step 1 of [docs/thread-tabs-plan.md](../docs/thread-tabs-plan.md): two threads in one folder each show only their own tab and get the same shell back, new panes carry their thread, and a thread in another folder gets a tab there. Switching between known threads stays as fast as in step 1, timed from the `warp-thread` message to the second frame after the host page calls Warp's hook. Measures that switch time, wasm and renderer memory with 1, 3, 6 and 10 live threads, and T3's main thread while a hidden thread floods. Needs a Warp bundle with `warpPanelShowThread`, two threads in one folder and one in another, and 10 threads on the dev server's environment for the whole memory series. Every thread it visits shows Warp from then on |
| `node bench/surface.mjs waits` | New threads wait 300 ms ("Switching" in the plan). On a fresh page, clicking through 7 new threads 30 ms apart starts a shell only for the last. On a second fresh page: a new thread gets its tab in its folder about 300 ms later with Warp hidden until it draws, keys typed during the wait reach no shell, a routed key (Cmd+Alt+B) still reaches T3, going back to a known thread mid-wait switches right away, a mouse click during the wait leaves typing working, and a new thread passed on the way to a thread without Warp gets no shell until it's shown again. Needs 9 threads Warp runs on in the sidebar, then one without Warp |
| `node bench/surface.mjs hidden` | Step 2: in thread A a closed tab doesn't come back when reopen closed tab runs in B, closing and reopening in B works, and back in A its tab reopens with its shell. A shell that exits in a hidden thread leaves the shown thread's tabs and typing alone, the emptied thread gets a fresh tab when shown, and its exited tab still reopens there. A split pane's shell that exits in a hidden thread leaves typing in the shown thread. Warp's Settings opened in A and then in B opens in B and leaves A, checked by where typing goes, since Warp saves no Settings tab. Needs 3 threads Warp runs on. A title set in a hidden thread isn't checked, since Warp's titles show only on its canvas |
| `node bench/surface.mjs lease` | Step 3: the layout keeps every thread's tabs in `groups` and the page's lease lists all their panes. A reload brings back the shown thread right away with its shell, threads not shown since keep their shells past the detach timeout, and one comes back on show with the same shell. T3's server restarts (it touches `t3code/apps/server/src/bin.ts`) while a thread has no socket: the lease reconnects and resends its list, and that thread's shell outlives the timeout. Closing the page ends its shells after the timeout. A layout with no `groups`, as stage 1 saved it, gives its tabs to the thread T3 shows. Needs the dev server started with `T3CODE_WARP_DETACH_TIMEOUT_MS` at `BENCH_DETACH_TIMEOUT_MS` (60000), which makes T3 start a PTY daemon with that timeout, and 3 threads Warp runs on. A T3 restart plus the lease's reconnect can take over 20 s, so keep the timeout well above that. Takes about 5 minutes |
| `node bench/surface.mjs restore` | Step 3, what `lease` leaves out. A reload on A brings back all 10 threads on show with the same shells and no new-thread wait. A thread with two tabs, one split, comes back with its splits, its active tab and each tab's focused pane. A page whose saved layout has no group for the thread T3 shows starts there with no wait and keeps the other groups. Prints the layout's size. Needs 10 threads Warp runs on |
| `node bench/surface.mjs unload` | Step 4: with an idle shell in thread A and five more threads shown, A stays live, and a seventh live thread unloads it. Its sockets close, the saved layout marks it unloaded, the lease still lists its panes, and no socket reconnects in the next 25 s. Coming back takes over the same shell, each pane within 1 s of connecting (an attached pane makes the daemon wait 1.5 s and start a second shell). Then three cycles through all 10 threads, after which every thread still has its shell and every restored pane got its shell within 1 s. Prints wasm memory along the way, its peak and its growth per cycle. Needs 10 threads Warp runs on. Takes about 5 minutes |
| `node bench/surface.mjs unloadstate` | Step 4, what `unload` leaves out. A thread with a second tab split in two and a thread with a tab just closed both unload, and the closed tab's shell ends with it. Coming back, typing works at once in the focused split, and the splits, active tab and focused pane are the same. Reopen closed tab brings back nothing from before the unload. A reload with several threads unloaded brings all 10 back on show with their shells. Then prints wasm memory after each of `BENCH_CYCLES` (6) cycles through `BENCH_CYCLE_THREADS` (10) threads, and checks every thread still has its shell. Set `BENCH_CYCLE_THREADS` to 6 for cycles that unload nothing, to compare, and `BENCH_BLOCK_LINES` to print that many lines in each thread first, so restores carry blocks. Needs 10 threads Warp runs on |
| `node bench/surface.mjs fastkeys` | Keys typed right after a switch, before Warp draws it, go to the new tab's shell and none to the old one's editor: after Cmd+1 and Cmd+2, after a switch to a live or an unloaded thread, and after Cmd+Shift+[ and ] in a thread restored with a split tab. Each command is typed into Warp's canvas from inside its frame a few microtasks after the switch, and Enter follows 300 ms later. A kind whose rounds mostly came after Warp drew the switch fails as inconclusive. Rounds per kind: `BENCH_ROUNDS` (10 tab switches, 8 live threads, 8 split tab switches; always 4 unloaded threads). Needs 10 threads Warp runs on |
| `node bench/surface.mjs blocks` | Step 5: every finished block is saved on T3's server. A thread unloaded after 6 others comes back with its last command's output once, in the blocks Warp gets and not in the shell's replay, on the same shell. A command that ends while its thread is unloaded shows once when the thread comes back, and once again after a second unload with nothing typed in between. A reload hands Warp the current thread's blocks at startup, and another thread's when it's shown. While an unloaded thread's blocks load (delayed 2 s), typed keys reach no shell, a click on Warp doesn't reach its canvas, Cmd+Alt+B still closes T3's panel, and Shift and Alt pressed meanwhile don't stick. Blocks delayed past 3 s are skipped and typing works after. Prints the switch time to an unloaded thread with blocks and with an empty answer. Needs 10 threads Warp runs on |
| `node bench/surface.mjs blockreload` | Step 5, what `blocks` leaves out. A reload with output in every thread brings each one's back once, the current thread's at startup and the others' on show, on the same shells. A thread whose panes have no stored blocks (moved into `BENCH_OUT_DIR` for the run) restores like the rest. Then the blocks GET answers 200 with an HTML page, like the app page an older T3 process serves: a reload still starts with the current thread's tabs, every other thread comes back on show with its shells, and the next save still lists every thread. Needs 10 threads Warp runs on |
| `node bench/surface.mjs leaseclient` | Step 3, "A dead client's lease ends", with leases opened from Node: one that stops reading closes after 60 s of silence and its shell ends a timeout later, one that answers T3's pings keeps its shell, and closing a lease starts the timeout. A page paused in the debugger past 60 s plus the timeout keeps its hidden threads' shells and its lease. It stands in for a frozen tab, since the bench Chrome runs with renderer backgrounding off and `Page.setWebLifecycleState` doesn't freeze it. Needs the same detach timeout as `lease` and 3 threads Warp runs on. Takes about 5 minutes |
| `node bench/surface.mjs bootfocus` | A shell that prints while it starts takes the focus, even in a hidden thread. Passes through a new thread, waits out its 300 ms, leaves before its shell bootstraps, and types in the thread it lands on, `BENCH_TRIES` times (10). When the first Enter runs nothing it presses a second one, since Warp sometimes drops an Enter pressed soon after typing. Needs the PTY daemon started with a `ZDOTDIR` whose `.zshrc` sleeps about 0.5 s and then prints, and 1 + `BENCH_TRIES` threads Warp runs on |
| `node bench/surface.mjs archive` | Step 6, archive and delete in one page, from the sidebar's thread menu. The shown thread's shells end, a closed tab's too, its tabs stay with the banner, typing runs nowhere, no shell starts, reopen closed tab brings nothing back and Cmd+T opens a working shell. T3 leaves an archived thread's route for a new draft and hides Warp, so the bench keeps the frame pinned and T3's thread messages from Warp to see that. Switching away deletes the dead set, and after an unarchive the thread gets one fresh tab. A pane split into a dead tab after the archive works, and only it is left once hidden. A hidden thread's shells end and its set is deleted, reopen closed tab in another thread brings nothing from it, and shown again after an unarchive it gets one fresh tab. Deleting a hidden thread ends its shells and set. Every dead pane's blocks are gone, and other threads keep their shells. Creates its own threads with `thread.create` over T3's `/ws` RPC, in the first Warp thread's project, and deletes them at the end. Saves a screenshot of the banner to `BENCH_OUT_DIR` |
| `node bench/surface.mjs archivetabs` | Step 6: a thread unloaded in one browser tab and live in another is archived. Its shells end in both, neither tab opens a socket for it, and its blocks are gone. Creates and deletes its own threads |
| `node bench/surface.mjs archiveoffline` | Step 6: the page goes offline (CDP network emulation), its pane's socket drops, and its thread is archived over T3's RPC. Back online, the reattach with `session=` gets `thread_closed` and the exit from the daemon's ended sessions, the pane shows the banner, and nothing reconnects or hits a 404 for 30 s. Creates and deletes its own thread |
| `node bench/surface.mjs archiveold` | Step 6 with a Warp bundle from before it: run on a dev server whose `T3CODE_WARP_BUNDLE_DIR` is a step 5 bundle. An archived shown thread's pane gets the exit and closes, and its last tab is replaced by a new shell, as before. A hidden thread's tab closes and nothing starts. Prints the daemon's pid. Creates and deletes its own threads |
| `node bench/surface.mjs archivehup` | Step 6: a program that prints on SIGHUP in a shown thread, archived over T3's RPC. A zsh `trap … HUP` between short sleeps and a Python child with a SIGHUP handler both print before `thread_closed`, and the output shows above the banner. A zsh trap waiting on a long foreground `sleep` can't run until the child ends, so the shell gets SIGKILL 2 s later with nothing printed, and still gets the banner. Saves a screenshot of each to `BENCH_OUT_DIR`. Creates and deletes its own threads |
| `node bench/surface.mjs drafts` | Step 7, drafts. A draft shown and left within the 300 ms new-thread wait isn't listed and gets no row. A shown draft is listed in `sessionStorage['warp:drafts']` and gets an "Empty draft" row. Discarded from its row, hidden or shown, its shell lives through the 5 s undo and closes after it, with the close route sent this tab's id, and it leaves the list and its blocks are gone. Undo within 5 s keeps its shell, row and tabs, and nothing closes. An empty listed draft is reopened by "New thread", isn't dropped when a draft with text is moved into its project, and keeps its row, shell, tab id and list over a reload. A reload during the undo closes it at startup. A sent draft keeps its shell, and a reload's sweep drops it from the list. The same draft in two browser tabs: each discard closes only that tab's shell. A duplicated tab (the original's `sessionStorage` copied in before load) gets a new tab id, drops the copied list, closes nothing of the original's even for a draft the original is discarding, and its own discard closes only its own shell. Removing a project closes its listed draft's shell right away. Also checks `warp-ready` without and then with the tab id, `page=` on every pane's socket, that a close for another page closes nothing, and one `warp-thread-shown` per show. Other drafts and threads keep their shells throughout. Creates two projects under `BENCH_OUT_DIR` with a thread each and removes them at the end, along with its drafts in the bench Chrome. Sends one draft, which starts a short agent turn. Takes about 5 minutes |
| `node bench/surface.mjs draftshown` | Step 7, what `drafts` leaves out. A tab duplicated with `window.open`, which copies its `sessionStorage`, posts one `warp-thread-shown` for its first thread, and "Reload Warp" on the same thread posts one more. A draft with text is discarded from its row at `BENCH_OFFSETS` ms (200, 298–301) after Warp is told its key. T3's route change reaches the host page within a few ms of the click, so only clicks at about 300 ms race Warp's show. The check needs at least one draft shown after its discard, and wants each such draft's shell closed with none left and the draft off the list. Prints each round. Creates a project with a thread and removes them at the end |
| `node bench/surface.mjs notify` | Step 8. An OSC 9 notification from a hidden thread shows as a browser notification while Warp isn't focused, and its click opens that thread in T3 with Warp shown and the notified pane (not the split that took the thread's focus) focused. The shown thread's notification focuses its pane and asks T3 for its thread, which T3 is already on, and from a thread without Warp T3 goes back to it. A toast from a hidden thread while Warp is focused opens it when clicked on Warp's canvas, at a fixed spot below the tab bar, with a screenshot of the toast in `BENCH_OUT_DIR`. After an archive a click does nothing, and after an unload it opens the thread, with its closed panel opened on Warp, and the same shell. After every click that opens a thread, Warp's frame must still have the focus a second later, with nothing giving it back, since T3 focuses an empty thread's composer as its route opens. Grants the bench Chrome notification permission for the origin, and clicks browser notifications with a synthetic click event, since CDP can't click the system's. Creates its own threads and deletes them at the end. Needs one thread Warp runs on in the sidebar |
| `node bench/terminal.mjs [screenshot dir]` | Step 7, done-when item 11: `#` types a literal `#`, a failed command makes no host call, Shift-Enter, Tab completion, history autosuggestions, Ctrl-R, nothing off the dev origin. Saves screenshots of what only shows on Warp's canvas (the palette and settings searches, the settings sidebar, the Warpify footer, the block menu) to the folder, which must stay out of the repo |
| `node bench/embed.mjs` | A throwaway iframe on the dev page: T3's typing and thread switching with Warp idle and flooding, and what a flooding iframe costs while hidden, with and without the host page holding its frames. It closes the Warp surface on the first two threads first |
| `BENCH_TARGET=t3 node bench/run.mjs <scenario>` | The scenarios above, against T3's host page |

On T3 the PTY host is panelwarp's daemon, which T3 starts on first use and which outlives dev server restarts. Its shells get the environment it started with, so compare with the standalone page only from a daemon started by a dev server with `ZDOTDIR` pointing at an empty config. Shells of closed pages stay with it for 10 minutes.

### By hand

What the scripts can't check, for a person in T3's dev page:

- A thread on another environment shows the Warp row disabled with "Warp runs on the machine serving this page." The dev database links no second environment, so only the unit test covers it.
- In an app window or T3's desktop app, Cmd+T, Cmd+W and Cmd+Shift+[ and ] reach Warp. A normal Chrome tab keeps them for itself.
- `ssh` to a host offers Warpify, and the remote prompt gets Warp's blocks.
- Running `claude` in a pane shows no agent footer.
- A keybinding changed on Warp's Keyboard shortcuts page lands in T3's `keybindings.yaml`. The settings scenario writes the stored value the way Warp does, not through that page.
- Warp's Keyboard shortcuts page lists no code review, code editor, notebook or agent rows. `terminal.mjs` screenshots the settings search, which covers most of it.
- "Restore Warp tabs" and "Reload Warp" in T3's desktop app, whose native menus the bench can't open.
