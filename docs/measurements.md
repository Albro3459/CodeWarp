# Warp in a browser page: first measurements

Measured Nov 11, 2026 with the harness in [bench/](../bench/README.md). This is the measurement pass that [performance.md](performance.md) asked for before choosing an architecture.

The page under test is the standalone host, `panelwarp/server.js` plus `panelwarp/media/host.html`, in one Chrome tab. T3 Code is not involved yet.

The findings and every section after [After the fixes](#after-the-fixes) describe the code before any change. Five fixes followed on the same day, and that section has the numbers with them in place.

## Findings

1. **Every tab event runs commands in every shell.** Opening, switching to or closing a tab makes Warp run three hidden commands in every open shell, six for a new tab. The cost of one tab event grows with the number of terminals in the runtime, not with the number on screen
2. **That output is never freed.** 400 switches between 10 idle tabs grew wasm memory from 125 MB to 553 MB, about 1 MB per switch. A runtime that stays open for a day would run out of its 4 GB address space
3. **Output history has no total limit.** One full block of plain output holds 9 MB, a coloured one 18 MB, a one line command 0.28 MB. A block is capped at 50,000 rows, the number of blocks is not capped
4. **Wasm memory never shrinks.** Closing tabs and clearing blocks frees space that later work reuses, but the page stays at its highest size until it reloads
5. **The PTY host has no backpressure.** The page takes 17 MB/s. A program that prints faster fills the host's memory: a 4 s flood of 305 MB took the host to 743 MB and the page finished 13.5 s after the program did
6. **Startup, idle cost and responsiveness are fine.** A usable prompt takes under 1 s. Idle tabs use no CPU. Typing and tab switching stay at one or two frames even while a hidden tab floods

Findings 1 and 2 decide whether one runtime can hold every thread's terminals. They come from one small piece of Warp code and look fixable there. See [Tab events](#tab-events).

## After the fixes

Findings 1, 2, 3 and 5 are fixed in this repo. Finding 4 is how WebAssembly works and stays.

| | Before | After |
| --- | --- | --- |
| Bytes sent to each other shell on a tab switch | 441 | 0 |
| New tab to usable prompt with 1 other tab open, and with 29 | 0.46 s, 1.2 s | 0.43 s, 0.44 s |
| Wasm memory over 400 switches between 10 tabs | 125 MB to 553 MB | 112 MB to 112 MB |
| Shell CPU for those 400 switches | 51 s | 0.5 s |
| Wasm memory per idle tab | 4.6 MB, rising to 9 MB | 3.7 MB, flat |
| Wasm memory with 20 idle tabs | 211 MB | 149 MB |
| Closing 19 of 20 tabs | grows by 50 MB | no growth |
| Wasm memory per one line command | 280 KB | 63 KB |
| History of one pane after 70 full plain blocks | 620 MB and growing | levels off at 135 MB |
| 305 MB flood: rate | 17 MB/s | 28 MB/s |
| 305 MB flood: page finishes after the program | 13.5 s | 0.1 s |
| 305 MB flood: PTY host at its peak | 743 MB | 122 MB |
| Size of a WebSocket frame during a flood | 1 KB | 56 KB |
| Usable prompt, warm | 935 ms | 880 ms |
| Key to frame while a hidden tab floods, median | 12 ms | 12 ms |

Both columns are `release-wasm` builds on the same machine. The 620 MB in the before column is 70 blocks at the measured 8.9 MB each, the before runs stopped at 30. The after build keeps debug info, which was stripped from the wasm file for these runs so the file is the same 106 MB.

What changed:

1. **Tab events.** The prompt reported a change every time focus moved, and every terminal reran its chips. It now reports a change only when its config differs (`warp/app/src/context_chips/prompt.rs`)
2. **Hidden blocks.** Warp kept a hidden block for each command it runs on its own. They are dropped when they finish. These blocks were the leak, and most of what a short command held (`warp/app/src/terminal/model/blocks.rs`)
3. **History budget.** A pane drops its oldest finished blocks once they are estimated to hold more than `terminal.maximum_history_memory_mb`, 128 on the web build and no limit elsewhere. On the web the setting is stored in localStorage under `MaximumHistoryMemoryMb`, so a host page can set it
4. **Size estimate.** Warp's estimate counted a block's text as zero bytes, so the budget never triggered for plain output. It now matches what the browser measures to within a few percent for full blocks
5. **PTY host.** PTY reads go out joined into frames of up to 64 KiB, and the host stops reading the PTY when the page is more than 1 MiB behind (`panelwarp/server.js`)

`node bench/run.mjs check` fails if any of these regress. It passes all 10 checks on the fixed build and fails 9 of them on the old one.

Behaviour that changed on purpose:

- Switching to a tab no longer refreshes that tab's git chips. A branch changed in another tab shows after the next command or the periodic refresh
- A pane loses its oldest output once it is over the budget. The drop clears a text selection in that pane
- A program that prints faster than the page reads is slowed to the page's speed, like in any terminal. The 305 MB flood takes 11 s instead of 4 s to print, and is on screen 0.1 s later instead of 13.5 s later
- The debug setting that shows in-band blocks only shows the ones that run after it is turned on

Still open:

- **Block text is stored wastefully.** A full plain block holds 8.3 MB for 4 MB of text, because the 1 KB chunks sit inline in a map whose nodes end up just over half full. Boxing the chunks should cut history memory by around 40%
- **Budget per pane, not per page.** 30 panes at their budget is 4 GB. A page level budget, or a lower limit for panes that are not on screen, is the next step for many threads
- **Panes made only of agent blocks have no cap.** Blocks an agent asked for or that belong to a conversation are never dropped
- **The pass-through to a previous PTY host has no backpressure**
- **The share block modal names its block by index**, which a drop can shift. It needs a Warp login, which the embedded build does not have
- The 32 KB added per block for what it holds outside its grids comes from one measurement of a one line command. A pane of thousands of short commands was not run up to its budget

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
- The bundle skipped `wasm-opt`, so CPU bound numbers could improve a little with a full release build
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
