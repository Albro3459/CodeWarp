# Warp in a browser page: first measurements

Measured Nov 11, 2026 with the harness in [bench/](../bench/README.md). This is the measurement pass that [performance.md](performance.md) asked for before choosing an architecture.

The page under test is the standalone host, `panelwarp/server.js` plus `panelwarp/media/host.html`, in one Chrome tab. T3 Code is not involved yet.

The findings and every section after [After the fixes](#after-the-fixes) describe the code before any change. Fixes followed in two passes, and that section has the numbers with them in place.

## Findings

1. **Every tab event runs commands in every shell.** Opening, switching to or closing a tab makes Warp run three hidden commands in every open shell, six for a new tab. The cost of one tab event grows with the number of terminals in the runtime, not with the number on screen
2. **That output is never freed.** 400 switches between 10 idle tabs grew wasm memory from 125 MB to 553 MB, about 1 MB per switch. A runtime that stays open for a day would run out of its 4 GB address space
3. **Output history has no total limit.** One full block of plain output holds 9 MB, a coloured one 18 MB, a one line command 0.28 MB. A block is capped at 50,000 rows, the number of blocks is not capped
4. **Wasm memory never shrinks.** Closing tabs and clearing blocks frees space that later work reuses, but the page stays at its highest size until it reloads
5. **The PTY host has no backpressure.** The page takes 17 MB/s. A program that prints faster fills the host's memory: a 4 s flood of 305 MB took the host to 743 MB and the page finished 13.5 s after the program did
6. **Startup, idle cost and responsiveness are fine.** A usable prompt takes under 1 s. Idle tabs use no CPU. Typing and tab switching stay at one or two frames even while a hidden tab floods

Findings 1 and 2 decide whether one runtime can hold every thread's terminals. They come from one small piece of Warp code and look fixable there. See [Tab events](#tab-events).

## After the fixes

Findings 1, 2, 3 and 5 are fixed in this repo. Finding 4 is how WebAssembly works and stays, which is why the second pass went after everything that raises the page's highest size.

| | Before | First pass | Second pass | Third pass |
| --- | --- | --- | --- | --- |
| Size of the wasm file | 106 MB | 106 MB | 54 MB | 50 MB |
| Wasm memory of a fresh page with one tab | 78 MB | 78 MB | 28 MB | 27 MB |
| Renderer process of a fresh page | 283 MB | | 186 MB | 182 MB |
| Wasm memory with 20 idle tabs | 211 MB | 149 MB | 81 MB | 54 MB |
| Wasm memory per idle tab | 4.6 MB, rising to 9 MB | 3.7 MB | 2.8 MB | 1.4 MB |
| Bytes sent to each other shell on a tab switch | 441 | 0 | 0 | 0 |
| New tab to usable prompt with 1 other tab open, and with 29 | 0.46 s, 1.2 s | 0.43 s, 0.44 s | 0.45 s, 0.46 s | 0.45 s, 0.44 s with 19 |
| Wasm memory over 400 switches between 10 tabs | 125 MB to 553 MB | 112 MB to 112 MB | 60 MB to 61 MB | |
| Wasm memory per one line command | 280 KB | 63 KB | 29 KB | 18 KB |
| Wasm memory per full block of plain output | 8.9 MB | 8.3 MB | 5.1 MB | 4.9 MB |
| Wasm memory per full block of coloured output | 18.5 MB | 18.5 MB | 9.6 MB | 9.4 MB |
| Growth from the first full coloured block on a fresh page | 84 MB | 84 MB | 12 MB | 10 MB |
| History of one pane after 70 full plain blocks | 620 MB and growing | levels off at 135 MB with 15 blocks | levels off at 131 MB with 26 blocks | levels off at 131 MB with 26 blocks |
| 72 full blocks over 4 tabs under a 64 MB limit on all history | no such limit | no such limit | 68 MB | |
| 305 MB flood: rate | 17 MB/s | 28 MB/s | 28 MB/s | 30 MB/s |
| 305 MB flood: page finishes after the program | 13.5 s | 0.1 s | 0.1 s | 0.1 s |
| 305 MB flood: PTY host at its peak | 743 MB | 122 MB | 130 MB | 124 MB |
| First frame on the canvas, warm | 267 ms | | 204 ms | 211 ms |
| Usable prompt, warm | 935 ms | 880 ms | 847 ms | 857 ms |
| Key to frame while a hidden tab floods, median | 12 ms | 12 ms | 12 ms | |

All columns are `release-wasm` builds on the same machine. The third pass column is also run through `wasm-opt`, and its empty cells were not measured again. The 620 MB in the before column is 70 blocks at the measured 8.9 MB each, the before runs stopped at 30. The builds keep debug info, which was stripped from the wasm file for these runs.

What changed in the first pass:

1. **Tab events.** The prompt reported a change every time focus moved, and every terminal reran its chips. It now reports a change only when its config differs (`warp/app/src/context_chips/prompt.rs`)
2. **Hidden blocks.** Warp kept a hidden block for each command it runs on its own. They are dropped when they finish. These blocks were the leak, and most of what a short command held (`warp/app/src/terminal/model/blocks.rs`)
3. **History budget.** A pane drops its oldest finished blocks once they are estimated to hold more than `terminal.maximum_history_memory_mb`, 128 on the web build and no limit elsewhere
4. **Size estimate.** Warp's estimate counted a block's text as zero bytes, so the budget never triggered for plain output
5. **PTY host.** PTY reads go out joined into frames of up to 64 KiB, and the host stops reading the PTY when the page is more than 1 MiB behind (`panelwarp/server.js`)

What changed in the second pass:

6. **Grammars.** The tree-sitter grammars of 34 languages were linked into the wasm build. Their parse tables were 48 MB of its 57 MB of static data, which a page holds for its whole life. Only the code editor uses them. They are now built for non-wasm targets only (`warp/crates/languages/Cargo.toml`)
7. **Block text.** The 1 KB text chunks sat inline in a map whose nodes end up just over half full. They are boxed now (`warp/crates/warp_terminal/src/model/grid/flat_storage/content.rs`)
8. **Short blocks.** Every grid reserved 16 KB for a stack of keyboard modes and a first text chunk it rarely used, and a block has four grids. Both are now allocated on first use
9. **Colour changes.** Each one was a map entry of about 20 bytes for 9 bytes of data. They now sit in two sorted deques (`flat_storage/attribute_map.rs`)
10. **Saved blocks.** A finished block is turned into text with escape sequences and then JSON, so the host can save it. Every coloured cell got its own escape sequence, and the JSON held the bytes as an array of numbers in a buffer that doubled up to 32 MB. That was the 84 MB jump on the first coloured output. Cells that look the same now share one sequence and the JSON holds text (`grid_handler.rs`, `warp/app/src/terminal/model/block/serialized_block.rs`)
11. **Limit on all panes together.** `terminal.maximum_total_history_memory_mb`, 512 on the web build and off elsewhere. Over it, the panes that hold the most drop their oldest blocks first, idle ones included (`warp/app/src/terminal/history_memory_ledger.rs`)
12. **Pass-through.** Shells that a previous host build still owns are relayed with the same flow control as the host's own
13. **Workflows panel.** Every pane built the panel's whole list when it was created and cloned every workflow on each render, 0.6 MB per pane. The list is now built when the panel opens and the bundled workflows are shared (`warp/app/src/workflows/categories.rs`)

What changed in the third pass:

14. **`wasm-opt`.** `wasm-opt -Os` on the finished wasm file is the last step of a release build, and the benchmark builds had skipped it. It takes the file from 54 MB to 50 MB and makes fast output 4 to 9% quicker: plain lines 28.6 to 31.1 MB/s, coloured lines 41.2 to 42.9, one line rewritten in place 44.5 to 48.1. Load time and memory do not change. `-O3` gave the same within noise. `panelwarp/scripts/build-warp.sh` already ran it at `-O2`
15. **Blank rows.** A row allocated all its cells up front, so a grid the size of the screen was 137 KB even when empty, and an idle pane holds about ten of them. A new row now holds nothing, reads return a shared default cell and the first write allocates the row (`warp/crates/warp_terminal/src/model/grid/row.rs`). This is where the idle tab went from 2.8 MB to 1.4 MB
16. **Finished blocks.** A grid kept its last screenful of rows as cells, 3.6 KB a row, so output shorter than the screen never left that form. Warp had a flag that moves a finished grid's rows to flat storage, `MaximizeFlatStorage`, which had never been switched on and had no tests. It is on for the wasm build. A finished grid stays at one row across resizes, a block at its scrollback limit keeps the rows it would have kept, and the prompt grids are left out because zsh rewrites them. A ten line block's estimate goes from 84 KB to 42 KB, a one line command from 29 KB to 18 KB

Three review rounds and a differential fuzz, which prints random output into one grid with the flag and one without and compares them through resizes, also turned up older bugs that are fixed for native builds too: a selection ending on a leading wide character spacer read the wrong row and could panic, a tab was written into a wide character's spacer and hid the rest of the row from copied text, the cursor behind a wide character came back one cell to the left after a reflow, rows that got their background from a line feed lost it when they scrolled into flat storage, and erasing to the left of the cursor left one cell out of the row's dirty range.

Fast output got 2 to 4% slower with items 15 and 16 than with `wasm-opt` alone: plain lines 31.3 to 30.1 MB/s, coloured lines 43.4 to 42.2, one line rewritten in place 49.0 to 48.0. Load time is unchanged.

A CPU profile of both release builds put most of it in the loop that copies rows into flat storage, 7 to 12% slower, and none of it in the same code built without LTO (`wasm-fast`). Item 16 had added a rarely taken branch for wide characters inside that loop, and with it inlined the release build compiled the whole loop worse. That branch is now a function of its own, and writing a cell takes one compare for both the blank row check and the bounds check. Interleaved runs of the three builds, 8 floods each, then put plain lines 1.4% and coloured lines 1.3% behind the build from before items 15 and 16, down from 3.4% and 2.4%. One line rewritten in place did not move. The gap between the same two builds moves by 2 to 3 points from one session to the next, so what is left is below what the bench can tell apart. The profiles came from Chrome's sampling profiler over CDP, on builds passed through `wasm-opt -Os -g --strip-dwarf` so they keep function names.

On the web both history settings live in localStorage, under `MaximumHistoryMemoryMb` and `MaximumTotalHistoryMemoryMb`, so a host page can set them. The stored item is the setting's JSON value as a JSON string: `"64"` including the quotes for 64.

The bundle script now also remaps the builder's home folder to `~` in the wasm file. Panic messages carry source paths, so the file used to hold the user name of whoever built it.

`node bench/run.mjs check` fails if any of these regress.

Behaviour that changed on purpose:

- Switching to a tab no longer refreshes that tab's git chips. A branch changed in another tab shows after the next command or the periodic refresh
- A pane loses its oldest output once it is over its budget, and an idle pane loses some when the page as a whole is over the limit. The drop clears a text selection in that pane
- A program that prints faster than the page reads is slowed to the page's speed, like in any terminal. The 305 MB flood takes 11 s instead of 4 s to print, and is on screen 0.1 s later instead of 13.5 s later
- The debug setting that shows in-band blocks only shows the ones that run after it is turned on
- The web build shows code without syntax highlighting
- A saved block is about a quarter of its old size, so more coloured blocks fit under the host's 4 MB limit and a restored session keeps more output. Blocks saved before still restore

Still open:

- **An idle tab still costs about 1.4 MB.** 60 panes are 85 MB before any output. [Where an idle tab's memory goes](#where-an-idle-tabs-memory-goes) has the breakdown from before the blank rows change and what each remaining cut would take
- **A split pane grows wasm memory by 1.9 MB where a tab grows it by 1.4 MB, and holds the same.** The allocation probe counted 1.38 MB live per split pane and 1.34 MB per new tab. The rest is room for draw commands. Split panes are all on screen, so each frame draws all of them, and the WebGL command buffer was 1 MB at its largest with 6 panes against 0.5 MB with one. It is freed after each frame and the heap keeps the room. Hidden tabs are not drawn. The blank rows change did not move the number because a split adds no cells: the new pane takes half the width of the one it splits
- **A new tab is mostly waiting on the shell.** The page is idle 85% of the 450 ms, and the shell's bootstrap ends about 410 ms after the key press. Of about 100 ms of page work, 9 ms is Warp writing log lines to the browser console. Reading the running command on every render, to see whether it is Warp's own TUI (`is_running_warp_tui`), builds and frees about 11 MB of rows from flat storage per tab but takes 5 ms, the same as before items 15 and 16
- **A one line command still keeps 18 KB.** The prompt grid keeps a full row of cells for a copy of the prompt the command grid also holds, 3.6 KB. The output and command grids each hold a 1 KB text chunk for a few bytes. The block and its four grids are about 7 KB of structs, and the rest is per-command state outside the grids
- **The alt screen stays allocated after a full screen program exits**, 137 KB per pane that has run one
- **Output from Warp's own completion commands can land in a command line.** In 2 of 40 runs of the same three typed commands, the hex encoded reply to a completion lookup arrived after Enter and showed in front of the command. It happens on the build from before the third pass too. It needs typing at bench speed, and a path in the command
- **Fast output is still about 1.5% slower than before items 15 and 16, and one line rewritten in place 2 to 4%.** Below what the bench tells apart from one session to the next. What is left in the profiles is a few ms each in the parser and cell writes, which moves between builds as the compiler inlines differently, and about 5 ms a flood drawing the finished block's rows from flat storage
- **After a resize, a finished block can differ from one left as cells in where blank cells and blank rows land**, in about 1 in 50 random outputs that move the cursor around. No character is lost or reordered. In the cases traced, the older path was the one that was off
- **A tab that stops at the last column hides what follows it in copied text.** `12345678\tx` at 12 columns copies as `12345678` and a tab. Older than this work
- **Dense colour fragments the heap.** A pane filled with blocks that change colour every 8 columns levels off 199 MB above the start, for a 128 MB budget. The colour maps are single buffers of several MB that grow by doubling, and freed ones do not always fit the next. Plain output levels off at 131 MB
- **About 3 MB of fonts, icons and tables in the static data** could be fetched on demand or left out: Roboto beyond the regular weight, dock icons for macOS, syntect, the time zone table
- **A pane whose newest block is larger than its share keeps it**, and the other panes do not make up for it
- **Panes made only of agent blocks have no cap.** Blocks an agent asked for or that belong to a conversation are never dropped
- **A previous PTY host from before flow control still queues without limit** in its own process while it is passed through. That ends when its shells do
- **The share block modal names its block by index**, which a drop can shift. It needs a Warp login, which the embedded build does not have

## Where an idle tab's memory goes

Measured in the second pass with an allocation probe in a scratch build: it sampled allocations with their call stacks and subtracted frees, so the live bytes could be summed by call site. The sampled total matched the growth of wasm memory within 5%. Nearly all of a tab's cost is live, not garbage left behind.

| Per idle tab, before the workflows fix | KB |
| --- | --- |
| Terminal grids: a block kept ready for background output with 4 full screen grids (544), the active block (329), the alt screen (165), two copies of the prompt (305), header rows (150) | 1,550 |
| Element trees of views that are not on screen: menus, buttons, popups, settings pages, the trees of hidden tabs | 739 |
| Workflows panel | 585 |
| Input editor | 194 |
| Session and shell state, 50 of it the set of executables on the PATH | 180 |
| View bookkeeping, rendering, settings, other | 204 |
| Total | 3,451 |

The workflows panel is fixed. What is left, largest first:

- **Grids were allocated at full screen size. Fixed in the third pass**, rows now allocate on first write. A cell is 20 bytes, so one grid of 180 by 38 was 137 KB, and an idle pane holds about ten of them. Giving the background block and the alt screen one row until they get content would save about 0.7 MB per tab. One attempt at the background block saved nothing, because zsh writes a carriage return at idle and that creates the block anyway
- **Element trees of off-screen views** are 0.7 MB per tab and 5.3 MB of a fresh page: the keybindings page 0.8 MB, the autosuggestion menu 0.75 MB, dropdown menus 0.6 MB, settings pages 0.7 MB. Warp's presenter keeps a rendered tree for every view and renders each again when it changes, shown or not. Dropping the trees of views that were not laid out, and rendering them when layout reaches them, took a fresh page from 30.3 MB to 24.3 MB and a tab to 2.1 MB in a scratch build. It is not in this repo: it moves rendering into layout, and the block list holds the terminal model's lock while it lays out agent blocks, which lock the same model when they render. Plain shell panes never hit that, an agent block would hang the page. An opt-in per view would be the safe form
- **At startup** the command allowlist regexes for agents take 0.85 MB, completion signatures 0.5 MB, the telemetry redaction regex 0.26 MB and font data 2.4 MB. All but the fonts could be built on first use

## Setup

| | |
| --- | --- |
| Machine | Apple M4 Pro, 14 cores, 48 GB, macOS |
| Browser | Chrome 157.0.8103.39, one window of 1440 x 813 CSS px at 2x, 120 Hz display |
| Warp | `warp/` in this repo, upstream `c75f182` plus the 67 panelwarp patches |
| Build | `release-wasm` profile (opt-level `s`, fat LTO), `remote_tty` feature, no `wasm-opt` pass |
| Bundle | `warp_bg.wasm` is 106 MB: 48 MB code, 57 MB data, 58 MB of initial linear memory |
| PTY host | `panelwarp/server.js` on Node 22, page and host on the same machine |
| Shell | zsh with an empty config, started in the home folder |

MB means 2^20 bytes throughout. Process memory is `phys_footprint`, the number Activity Monitor shows.

Limits of this pass:

- One machine, and a fast one. One browser. Page and host on localhost, so there is no network cost
- Most scenarios ran once. Load ran 5 to 12 times per case, floods twice
- The bundle skipped `wasm-opt`. Measured since: fast output is 4 to 9% quicker with it, see [After the fixes](#after-the-fixes)
- The probe adds a frame clock that costs about 2.5% of a core. Only the idle CPU figures exclude it
- The wasm has no name section, so a CPU profile cannot name Warp functions. Causes were found by reading the code

## Load

Time since navigation, in ms. Median, then the range. Cold means the HTTP cache, the compiled code cache and the page host's Cache Storage copy were all dropped first.

| Phase | Cold, 5 runs | Warm, 12 runs |
| --- | --- | --- |
| wasm downloaded | 162 (141 to 224) | read from Cache Storage |
| wasm compiled | 175 (156 to 237) | 119 (109 to 133) |
| Warp initialized | 308 (294 to 369) | 261 (250 to 286) |
| First frame on the canvas | 314 (300 to 374) | 267 (255 to 291) |
| PTY socket open | 518 (503 to 586) | 482 (463 to 507) |
| Shell bootstrapped | 887 (866 to 951) | 856 (820 to 895) |
| Usable prompt drawn | 965 (947 to 1028) | 935 (900 to 976) |

With the machine's real zsh config the warm prompt took 988 ms (952 to 1057).

- Compiling is not the bottleneck here. Chrome compiles while the bytes stream in and is done 13 ms after the download ends
- The cold number hides the download. 106 MB arrived from localhost in 0.15 s. Over a real network that step is the whole wait. The page host already serves a brotli copy when one exists next to the wasm
- About 450 ms of the second is the shell starting and Warp's bootstrap script running in it. About 215 ms passes between the first frame and the PTY socket opening
- Startup blocks the main thread for about 285 ms in two long tasks, the longest 150 ms
- Linear memory is 78 MB at the first prompt, 58 MB of it declared by the module

## Memory: idle terminals

An empty Warp page costs about 285 MB in its renderer process. Chrome's GPU process stayed near 470 MB however many tabs were open, so tabs do not add GPU memory.

| Idle tabs | Wasm memory | Renderer | Shells | PTY host |
| --- | --- | --- | --- | --- |
| 1 | 78 | 283 | 3 | 32 |
| 2 | 83 | 295 | 7 | 22 |
| 5 | 98 | 310 | 18 | 25 |
| 10 | 127 | 359 | 37 | 29 |
| 15 | 165 | 390 | 56 | 34 |
| 20 | 211 | 464 | 74 | 35 |
| Closed 19 | 261 | 518 | 74 | 40 |
| 75 s later | 265 | 513 | 3 | 40 |
| 20 again | 265 | 592 | 75 | 36 |

- A terminal costs about 4.6 MB of wasm memory when few are open, and 3.7 MB for its zsh process. A split costs the same as a tab: 6 panes in one tab took 98 MB of wasm memory, 4 MB per pane
- The cost per tab rises as more are open, to 9 MB each between 15 and 20 tabs. The tab event commands below are the likely reason, since each new tab makes every older shell print 47 KB that Warp keeps
- Warp keeps a closed tab and its shell for 60 s so the close can be undone. Closing 19 tabs first grew memory by 50 MB
- After the 60 s the space was reused: opening 19 tabs again added nothing to wasm memory. The renderer never gave memory back
- Idle CPU with the probe's clock off was 2.5% of a core in the renderer and 2.9% in the GPU process, the same for 1 tab and for 20

## Memory: output

Warp caps a block at 50,000 rows (`terminal.maximum_grid_size`). 200,000 lines in one block used no more memory than 50,000.

| Output | Bytes printed | Wasm memory kept |
| --- | --- | --- |
| 10,000 plain lines of 80 columns, one block | 0.8 MB | 5.6 MB |
| 50,000 plain lines, one block | 3.8 MB | 8.9 MB, steady over 30 blocks |
| 50,000 coloured lines, one block | 9.1 MB | 18.5 MB, average over 13 blocks |
| `echo 1`, one block | a few bytes | 0.28 MB, steady over 400 blocks |

- Nothing limits the number of blocks. 30 full blocks in one pane took wasm memory from 105 MB to 373 MB and the renderer from 332 MB to 635 MB
- The first coloured block on a fresh page grew memory by 84 MB. Later ones settle at the average above
- Clearing the blocks (cmd-k) freed all of it for reuse. 30 more full blocks after a clear added nothing
- 0.28 MB for a one line command is large. 1,000 short commands in one pane hold 280 MB

## Tab events

Bytes on the WebSocket of each shell that was already open, with 5 tabs:

| Event | Sent to each shell | Received from each shell | Hidden commands per shell |
| --- | --- | --- | --- |
| Nothing for 3 s | 0 | 0 | 0 |
| Open a tab | 882 bytes | 47 KB | 6 |
| Switch to a tab | 441 bytes | 23 KB | 3 |
| Close a tab | 441 bytes | 23 KB | 3 |

What that costs:

- A switch between 10 idle tabs used 13 ms of CPU in each shell and about 140 ms in the page, spread over many short tasks
- Opening a tab took 0.46 s to a usable prompt with one other tab open and 1.2 s with 29. Shell CPU per new tab went from 124 ms to 1,288 ms, page main thread time from 107 ms to 900 ms
- 400 switches between 10 idle tabs grew wasm memory from 125 MB to 553 MB and the renderer from 364 MB to 816 MB. That is 107 KB kept per shell per switch, and it did not level off

The first visible frame of a switch is still fast, 14 ms at the median. The cost lands afterwards.

### Cause

This is from reading the code. No change was built to confirm it.

1. Focus moving to another terminal updates `FocusedTerminalInfo`, which emits `TerminalInfoUpdated` (`warp/app/src/settings/ai.rs:75`)
2. `AISettings` forwards that as `AISettingsChangedEvent::IsAnyAIEnabled`, though no setting changed (`warp/app/src/settings/ai.rs:2240`)
3. `Prompt::handle_ai_settings_change` reloads the prompt config and always emits `PromptEvent::Changed` (`warp/app/src/context_chips/prompt.rs:295`)
4. Every terminal's `CurrentPrompt` listens to that. `handle_prompt_changed` clears its chip states and runs every chip again (`warp/app/src/context_chips/current_prompt.rs:1212`). Its own comment says existing chips do not need to run

The chips that run shell commands are the git ones. On the desktop app they read from a file watcher, which the web build does not have, so here they fall back to commands in the shell. That makes this much worse on the web build than on desktop.

The smallest fix is in step 3: emit `Changed` only when the reloaded config differs from the current one. Where the output is kept after each command was not traced.

In a real repo the three commands do more work than they did here in the home folder.

## Output speed

Fast output, 2 runs each. The numbers were the same with the pane visible and with its tab hidden.

| Output | Size | Program done | Page done | Rate | Frames |
| --- | --- | --- | --- | --- | --- |
| Plain lines | 38 MB | 0.5 s | 2.2 s | 17 MB/s | 120 per s, no long tasks |
| Coloured lines | 36 MB | 0.5 s | 1.9 s | 19 MB/s | 112 per s, one 130 ms task |
| One line rewritten in place | 23 MB | 0.3 s | 0.9 s | 24 MB/s | 120 per s, no long tasks |
| Plain lines | 76 MB | 1.3 s | 4.4 s | 17 MB/s | host peak 230 MB |
| Plain lines | 305 MB | 4.1 s | 17.6 s | 17 MB/s | host peak 743 MB |

- The page's main thread was 91% busy during a flood, so the page is the limit, not the host or the socket
- Frames arrive 1 KB at a time. That is the PTY's read size, and the host forwards each read as its own WebSocket message. The page handles about 17,000 messages a second, each as its own task. Larger frames should raise the rate. That is untested
- The host reads the PTY as fast as the program writes and queues what the page has not taken. Nothing bounds the queue. The 305 MB flood grew the host by 700 MB in 4 s, and a program that never stops printing keeps it growing
- The page keeps showing old output until the queue drains, so ctrl-c appears to do nothing for that long

Steady output at 50 KB/s, like a dev server:

| | Renderer CPU | GPU process CPU |
| --- | --- | --- |
| Idle | 5.8% | 2.9% |
| Printing in the visible tab | 10% | 5.4% |
| Printing in a hidden tab | 9% | 5.7% |

These three rows include the probe's frame clock. A hidden tab costs as much as a visible one. Warp has to parse hidden output, and the GPU process working just as hard suggests it also keeps redrawing.

## Responsiveness

Time from a key press to the frame that shows it, typing in the visible tab for 15 s:

| Other tabs | Median | 95th | Max | Renderer CPU | GPU CPU |
| --- | --- | --- | --- | --- | --- |
| Idle | 12 ms | 16 ms | 17 ms | 13% | 7% |
| 1 hidden tab at 50 KB/s | 12 ms | 16 ms | 17 ms | 20% | 10% |
| 5 hidden tabs at 50 KB/s | 13 ms | 16 ms | 17 ms | 26% | 14% |
| 1 hidden tab flooding | 12 ms | 16 ms | 18 ms | 98% | 6% |

Switching between 4 tabs that each hold 20,000 lines took 14 ms at the median and 16 ms at the 95th percentile, with no long tasks.

Hidden output costs CPU and battery. It does not cost responsiveness, because Warp's work arrives in many short tasks and the browser fits input between them.

## What this changes in the plan

The designs are in [per-thread-tabs.md](per-thread-tabs.md). The measurements add one fix in front of any prototype and change what eviction can do. Items 1, 5 and 6 are done, and item 3 has its first version. See [After the fixes](#after-the-fixes).

1. **Fix the prompt refresh first.** It is a few lines in `warp/`. Without it, one runtime for all threads means every tab switch in one thread runs commands in every other thread's shells and leaks memory for each. Run `tabs`, `newtab` and `churn` again after the fix
2. **CPU is not what limits the number of terminals.** Idle tabs are free and hidden output does not hurt typing. Keeping many threads' workspaces alive in one runtime, design D or E, is sound on that side
3. **Memory is the limit, and it needs a budget on history.** Each idle terminal costs about 5 MB in the page and 4 MB for its shell, so 100 of them cost under 1 GB. History is what grows: 9 to 18 MB per full block with no cap on blocks. Dropping the oldest blocks of a pane, or lowering the 50,000 row cap for panes that are not on screen, are the options to try
4. **Eviction frees space but does not shrink the page.** Dropping a thread's workspace lets the next one reuse the space. Only reloading the runtime returns memory to the system. If the page should shrink after a heavy thread, the reload has to go through the adopt path for every live shell, so that path's cost matters more than expected
5. **Bound the PTY host's queue.** Pause reading from the PTY when the page falls behind. This matters more in T3, where one host serves every thread
6. **Try larger frames.** Joining PTY reads that arrive within a few ms into one WebSocket message is a small host change and may raise the 17 MB/s limit
7. **Keep loading Warp on first use.** Startup is quick, but the page costs 285 MB before the first command and the bundle is 106 MB to download

## Not measured

- The adopt path: replay size and time when a page takes over a running shell. This is the cost of eviction and of a runtime reload
- Warp inside T3 Code, next to T3's own UI and terminals
- Safari and Firefox, a slower machine, a real network
- GPU memory per page. The GPU process total did not move with tabs or output
- More than one Warp page in the same browser
- Linux. The PTY host's pause and its tests were only run on macOS

## Running it again

```sh
(cd panelwarp && npm install)
export WARP_BUNDLE=<bundle dir>
node bench/run.mjs load
```

[bench/README.md](../bench/README.md) lists the scenarios and how each number is taken.
