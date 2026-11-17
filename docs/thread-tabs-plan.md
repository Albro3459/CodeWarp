# Warp tabs per thread: plan

Plan from Nov 16, 2026, for branch `warp-tab-isolation` (from `warp-improvements` at `1f89afe8`). Nothing is built. It replaces design D in [per-thread-tabs.md](per-thread-tabs.md), whose paths point at the old standalone checkouts and whose undo-close fix ("clear them on switch") would kill shells. The facts below were checked against this tree, and an independent review checked the first draft against the code. Its fixes are folded in (see "Changes from review").

## Goal

Each T3 thread shows only its own Warp tabs. Switching threads switches the tab bar, and Warp's reopen closed tab (`app:reopen_closed_session`) brings back only a tab closed in the current thread. Shells keep running while their thread isn't shown.

## Decisions

1. **Key: browser tab plus thread.** Each browser tab keeps its own Warp tabs per thread. The same thread in another browser tab, window or machine starts with its own tabs and shells. Two pages never show the same pane, so there is no takeover or shared-pane problem.
   - Within a page, the key is the thread id alone. Warp only runs on threads of the environment serving the page (`t3code/apps/web/src/components/warp/warpSurface.logic.ts:16`), and T3's own server keys terminals by thread id with no environment part (`t3code/apps/server/src/terminal/Manager.ts:1301`).
   - A draft's pre-allocated thread id (`t3code/apps/web/src/composerDraftStore.ts:401`) carries over when it becomes a thread, and doesn't change when the draft's environment does.
   - Warp treats the key as an opaque string, so a project mode later is a T3-side change.
2. **Owned tab sets inside one Workspace.** The Workspace keeps a map from thread key to tab set. The shown set lives in the existing fields (`tabs`, `active_tab_index`, `tab_mru_order`, `tab_groups`), so upstream tab code keeps working on one consistent list. Rejected:
   - **Warp's own tab groups.** They're visual only, users can ungroup tabs, and empty groups are pruned (`warp/app/src/workspace/view.rs:12460`).
   - **One Workspace per thread in one window.** Workspace is tied to its window: about 47 `WorkspaceRegistry` calls, 31 `views_of_type::<Workspace>()` lookups that take the first (oldest) one, and 55 `AuthOnboardingState::Terminal` forwards in `root_view.rs`. A hidden Workspace overwrites the window's `ActiveSession`, and it takes focus and the window title when one of its tabs closes.
   - **One physical window per thread.** Each window builds its own renderer (`warp/crates/warpui/src/windowing/winit/window.rs:756`), and the web build assumes one window (`warp/app/src/workspace/view.rs:26751`).
3. **Live limit like T3's terminals.** The shown thread plus the 5 most recently shown threads stay live: sockets open, Warp's views in memory, drawing held. Past that, a thread is unloaded: its tabs are saved, its sockets closed and its views dropped, and its shells keep running in the daemon. Coming back restores it the way a page reload does today. T3 does the same with its terminal drawers (active plus 10 hidden, `t3code/apps/web/src/components/ChatView.logic.ts:566`).
4. **A lease keeps a page's saved panes alive.** While a browser tab is open, the daemon keeps the shell of every pane in that page's saved layout, including unloaded threads' panes with no socket. A shell that no saved layout lists, or one whose page is gone, gets today's 10 minute timer. That covers reloads and Chrome's reopen of a closed tab, which brings back the tab's `sessionStorage` id.
5. **Finished blocks are saved on T3's server.** T3's host page saves no blocks today (`panelwarp/media/t3-host.html:396` passes `"blocks":{}`), so a reloaded pane gets its shell back with only the output since the last prompt. Saving blocks fixes that for reloads and for unloaded threads.
6. **Archive and delete match T3.** Both kill the thread's Warp shells and drop its tabs and blocks, as T3 does for its own terminals (`t3code/apps/server/src/orchestration-v2/Orchestrator.ts:4697`, `t3code/apps/server/src/orchestration-v2/ThreadDeletion.ts:218`).
7. **Without a key, Warp behaves as today.** The VS Code panel and any host that never sends a key get one tab list, as now.

## How it works

```
T3 page (one browser tab)
  thread switch -> warp-thread {key, cwd} -> host page
host page (t3-host.html)
  fetches an unloaded thread's blocks, rewrites default_cwd and thread=<key> in #pty_url,
    then calls window.warpPanelShowThread(key, blocks?)
  one lease socket, /api/warp/lease, sent the saved layout's pane ids on open and after every save
  saves one layout file per browser tab (now with every thread's tabs), saves blocks per pane
Warp (one Workspace)
  shown set in the existing fields, live hidden sets in a map, unloaded sets as snapshots
T3 server
  /api/warp/layout/<tab id>  same route, the JSON gains groups
  /api/warp/blocks           new, files under <stateDir>/warp/blocks
  /api/warp/lease            new, WebSocket to the daemon's /lease
  terminal.cleanup effect    also tells a running daemon to close the thread's shells
daemon (panelwarp/server.js)
  shells tagged with their thread at spawn
  /lease: detached shells listed by an open lease get no timer
  /control: closeThread, reachable only from T3's server
```

### Switching

T3 sends `warp-thread {key, cwd}` wherever it sends the cwd today (`t3code/apps/web/src/components/warp/WarpSurface.tsx:144`, `warpFrameHost.ts:91`, re-sent on every `warp-ready`).
- **The key is a new `WarpSurface` prop and in the effect's dependencies.** `setWarpThread` dedupes on (key, cwd) instead of cwd alone (`warpFrameHost.ts:252`). Today two local threads of one project share a cwd, so switching between them sends nothing, because ChatView and the keyless surface are reused across threads (`t3code/apps/web/src/components/ThreadRouteView.tsx:81`).
- **Only threads with a Warp surface get a set.** The message is sent only while the thread's panel has one.

The host page rewrites `default_cwd` and `thread` in `#pty_url` right before it calls the hook, never earlier. Warp reads the hash every time a pane connects (`warp/app/src/terminal/remote_tty/event_loop.rs:43`), so a pane created in the old set during a wait would otherwise get the new thread's folder and tag. A new set's first tab then starts in the thread's folder, and its shell carries the thread tag.
- **Unloaded threads.** If the last saved layout marks the target thread as unloaded, the host page first fetches that group's blocks and passes them to the hook.
  - The fetch has a 3 s timeout. On failure, the hook is called without blocks.
  - The latest key wins.
  - **While the fetch runs, keydown events to Warp are dropped**, so typing can't land in the old thread's shell. That means:
    - keyup still passes, since Warp tracks modifiers from its own key events (`panelwarp/media/t3-host.html:739`);
    - routed keys still go to T3, so the user can switch away (the drop runs after `matchRouted`, `t3-host.html:479`);
    - keys T3 forwards with `warp-send-key` are held back too (`t3-host.html:737`).
- **Live and new threads.** The hook is called right away.

In Warp, `switch_tab_set(key, blocks)`:
- **Closes and clears per-tab state.** That's menus, palettes, rename editors, drags, the hover and the other tab-indexed state. The research found about 15 such fields (`view.rs:1050-1251`, `warp/app/src/workspace/util.rs:86-128`).
- **Parks the shown set.** It swaps the shown fields into the map under the old key with `mem::swap`. Never through `remove_tab` or `remove_tab_without_undo`, which under `remote_tty` adds a tab when the last one leaves (`view.rs:12400`).
- **Brings in the target set.**
  - A live set is swapped in.
  - An unloaded set is restored into an empty set first. The startup loop indexes `self.tabs[tab_index]` and only works from an empty list, because insertion follows `NewTabPlacement` (`view.rs:4127-4141`, `view.rs:13194`).
  - A new set gets one tab.
  - `self.tabs` must never be empty, because `active_tab_pane_group()` panics on an empty list (`view.rs:5489`).
- **Activates the set's active tab**, which updates focus and the window title.
- **Saves the layout**, so the host page's view of which threads are unloaded stays current.

The new code goes in `warp/app/src/workspace/view/tab_sets.rs`, like `tab_grouping.rs`, with small hooks in `view.rs`.

### Reopen closed tab

`UndoCloseStack` is one app-wide list (`warp/app/src/undo_close/stack.rs:162`). `undo_close` pops the newest entry from any thread (`stack.rs:253`), then `restore_closed_tab` inserts it into whatever list is shown (`view.rs:12794`). The fix:
- **Entries carry a key.** `ClosedItem::Tab` gets the set key, set where `remove_tab` pushes it (`view.rs:12466`). A `Pane` entry's key comes from the set that owns its pane group.
- **Reopen filters by key.** `undo_close` removes the newest entry for the shown key. The menu's enabled checks use the same filter (`view.rs:7226`, `warp/app/src/app_menus.rs:1059`).
- **Expiry is unchanged.** An entry that expires while its thread is hidden still discards normally and kills the shell, which is right.
- **Unloading a thread discards its entries.** That ends their 60 s grace early and kills those closed tabs' shells, the same as expiry. Dropping a thread does the same.

Never clear entries on a switch. Discard is a `Closed` detach: it sends `{"close":true}`, and the daemon kills the shell (`warp/app/src/terminal/remote_tty/terminal_manager.rs:243`, `panelwarp/server.js:660`).

### Events from hidden live sets

Panes in hidden live sets keep their subscriptions, but the Workspace handlers look them up in `self.tabs`:
- **Shell exits** (`view.rs:16388`). Today nothing happens, and a dead tab would stay hidden. Remove the tab from its own set. If that empties the set, the next show opens a fresh tab.
- **Focus.** When a split pane's shell exits, `close_pane` focuses the previous pane, and that reaches global focus even in a hidden set (`warp/app/src/pane_group/mod.rs:4603-4627`, `mod.rs:7019`). Refocus the shown set's active tab after a focus change from a hidden set, so keystrokes never land in another thread.
- **Notifications** (`view.rs:16422`), including password prompts. The notification shows. A click maps the pane to its set key and calls the host's `warpPanelOpenThread(key)`, and T3 opens that thread with Warp shown.
- **Session and title updates** (`view.rs:16357`). Ignore them for hidden sets.

### Saving and restoring

The layout file stays one per browser tab, at the same route. The JSON gains two optional fields:

```
{ windows: [<shown set>], activeWindowIndex: 0, groups: { "<key>": { ...Window, unloaded?: true }, ... }, activeGroup: "<key>" }
```

- **The shown set is also written to `windows`.** `load()` returns None and `save()` skips writing when `windows` is empty (`warp/app/src/platform/wasm.rs:649`, `wasm.rs:672`), and older builds open the shown thread's tabs. Groups must never be in `windows`, or startup would open one physical window per thread (`warp/app/src/root_view.rs:759`).
- **Rollback hazard.** An older build (stage 1, or the VS Code host) reading a new file keeps only `windows`, and its first save drops every other group. Those threads' shells die 10 minutes later. Moving the daily checkout back to `warp-stage-1` after using this branch loses those threads' tabs.
- **Autosave covers every thread.** Each 2 s autosave writes the live sets and the unloaded snapshots into `groups`.
- **Startup.**
  - The host page keeps the latest `{key, cwd}` from T3 and waits for the first one, as it does today for the cwd.
  - It hands Warp the file, the current key as `activeGroup`, and that group's blocks. Warp restores only that group and keeps the others as snapshots.
  - Until the first save, the host page treats every other group as unloaded, whatever the file's `unloaded` flags say. Groups that were live before the reload aren't flagged.
  - A `warp-thread` that arrives before Warp's hooks exist (`warp/app/src/lib.rs:2093`) is replayed once Warp is ready.
- **Runtime restore.**
  - Restoring a snapshot later uses `add_tab_with_pane_layout(PanesLayout::Snapshot)` (`view.rs:13149`), which takes blocks when the panes are created.
  - The startup loop at `view.rs:4098-4183` is pulled out into a function both paths call. The JSON parsing in `host_session::load` (`wasm.rs:620`) is split the same way.
- **Stage 1 files.** A file with no `groups` gives its tabs to the current thread.

The server checks only the id, valid JSON and the 4 MiB cap (`t3code/apps/server/src/warp/WarpLayout.ts:15`, `WarpLayoutHttp.ts:13`), so the layout routes don't change.

### Lease

- **One socket per page.** The host page opens `/api/warp/lease`, a new T3 route that proxies to the daemon's own `/lease` path with the token added. A separate path means an older daemon build refuses it instead of spawning a shell.
- **The page sends its pane list on open and after every save.** The list is `{"panes": [...]}`: every terminal pane id in the saved layout, across all groups.
  - The host page keeps the last list and sends it every time the lease opens, starting with the layout it fetched at startup.
  - Warp only saves when the layout changed (`warp/app/src/platform/wasm.rs:678`), so after a reconnect no save would come.
- **Listed shells get no timer.** A detached shell whose pane an open lease lists gets no timer. When a lease closes, or a new list drops a pane, that pane's detached shell gets the usual 10 minute timer (`panelwarp/server.js:673`).
- **Unlisted shells time out.** A shell no saved layout lists still times out. That covers a tab opened in the last 2 s before "Reload Warp", or a final save on pagehide that fails because keepalive requests are capped at 64 KiB (`t3-host.html:365`).
- **The connection stays up.** The page reconnects the lease when its socket drops. The host page's 20 s keepalive covers `/api/warp/lease` too (`t3-host.html:108`), and the daemon ignores `{}` there, so a tunnel doesn't close an idle lease.
- **Previous daemon builds.** After a panelwarp change, the daemon whose build is current serves new shells. Shells in older builds are reached through a relay (`panelwarp/ptyHost.js:22-33`, `ptyHost.js:92`, `server.js:589`). The daily T3 runs from a checkout, so this happens on every pull that touches `server.js`.
  - The current daemon forwards each list to its previous daemons' `/lease`. Stage 1 builds refuse it, and their shells keep today's timer.
  - T3's server closes open lease sockets when `ensure` starts a new daemon. The page then reconnects to the new one and resends its list.
- **Daemon routing.** The daemon routes `/create`, `/lease` and `/control` in one `upgrade` handler with `noServer` sockets. Two `ws` servers with different paths on one HTTP server reject each other's paths.

### Unloading

When a seventh thread goes live, the least recently shown hidden set is unloaded:

1. Snapshot it into the unloaded map and save.
2. Discard its undo entries.
3. **Close its sockets explicitly.** Dropping the views isn't enough.
   - The read task stops only when the next item arrives (`warp/crates/warpui_core/src/core/app.rs:4231-4290`). The writer task ends only when every sender is gone (`warp/app/src/terminal/remote_tty/terminal_manager.rs:115-136`). The socket closes only when both halves drop.
   - An idle shell sends nothing, and the host page's 20 s keepalive keeps its socket open (`t3-host.html:104-124`).
   - Coming back, the daemon would see the pane still attached, wait 1.5 s, and spawn a second shell under the same pane id (`server.js:389-445`).
   - So unloading sends a new `Message::Disconnect` to the event loop of every pane in the set, including panes hidden while their close can be undone. The writer closes the sink.
   - A flag stops every way back to the daemon:
     - `on_connection_closed` (`warp/app/src/terminal/remote_tty/event_loop.rs:549`);
     - a reconnect timer already scheduled (`reconnect()`, `event_loop.rs:558`);
     - a connect still in flight, which would otherwise hand a new socket to the exited writer (`on_ws_connection`, `event_loop.rs:676`).
   - The writer handles `Disconnect` before it waits for a connection (`event_loop.rs:446`), or it would block forever holding the terminal model.
   - This is the reconnect from patch 0026 that the flag has to stop.
4. Detach its panes so global registries release the views (`detach_panes_for_close`, `warp/app/src/pane_group/mod.rs:7816`), without a `Closed` detach, then drop the set. Panes hidden while their close can be undone are `Closed`-detached directly, not through the `DiscardPane` event, which arrives after the set is gone (`pane_group/mod.rs:3147`).

The daemon keeps reading a detached shell's output, so a dev server in an unloaded thread never stalls. A live hidden thread can stall: the daemon pauses a shell when its page falls behind (`panelwarp/server.js:116`). The shown set never unloads. The limit is a Rust constant, `MAX_HIDDEN_LIVE_THREADS = 5`, until measurements say otherwise.

### Blocks

Warp already hands each finished block to `warpPanelSaveBlock(paneHex, json)` (`warp/app/src/pane_group/pane/terminal_pane.rs:1018`, `wasm.rs:723`). VS Code's host saved them, and T3's host page will too:
- **Saving.** Each block is queued to `POST /api/warp/blocks/<pane>`.
- **Loading.** `GET /api/warp/blocks?panes=<a,b,...>` returns `{ "<pane>": [block, ...] }`. It's used at startup for the current thread and before restoring an unloaded thread.
- **Storage.** The server keeps the newest 100 blocks per pane and at most 8 MiB per pane (T3's own terminal history cap), as files under `<stateDir>/warp/blocks/`.
  - Never in T3's database: T3's schema has to stay the same as the npm 0.1.9 package's so switching back stays safe.
  - Files untouched for 30 days are pruned, like layouts.

### Archive and delete

Only T3's server acts. The page doesn't watch for archives: its thread list also loses threads that just settled or dropped out of a snapshot (`t3code/packages/client-runtime/src/state/shellReducer.ts:158-186`, `t3code/packages/contracts/src/orchestrationV2.ts:2216-2238`), so a missing thread doesn't mean an archived one.

- **Thread tags at spawn.** The host page keeps `thread=<key>` in `#pty_url` next to `default_cwd`. Warp copies the endpoint's query into every pane's URL (`warp/app/src/terminal/remote_tty/event_loop.rs:311`), and T3's proxy forwards unknown params (`t3code/apps/server/src/warp/WarpHttp.ts:181`), so every new shell carries its thread. No Rust change.
  - Panes are only created in the shown set, and the hash is rewritten right before the switch, so the tag is right.
  - On adoption, the daemon keeps an existing tag and sets a missing one. That way stage 1 shells and shells from before step 6 get tagged once their thread is shown.
- **The server.** T3's server already runs a `terminal.cleanup` effect on archive and delete (`t3code/apps/server/src/orchestration-v2/ResourceCleanupService.ts:62`, dispatched at `EffectWorker.ts:508`).
  - A separate step after it sends `closeThread(key)` to the daemon's `/control` path, if a daemon is running.
  - It has a timeout, and it logs and swallows errors, so Warp never fails or retries T3's own terminal cleanup.
  - The daemon kills every shell tagged with that thread, in every browser tab and every daemon build, and returns their pane ids. The server deletes those panes' blocks.
- **Open pages follow on their own.**
  - In a live set, the killed shells exit and step 2 removes their tabs. An emptied set is deleted.
  - An unloaded snapshot of the thread stays until its layout file is pruned. Its shells are already dead.
  - A page still showing an archived thread (archived threads still render) gets a replacement tab when the last shell exits. That's a new shell opened after the archive, and it's accepted.
- **Plumbing.**
  - `/control` is a separate daemon path that only T3's server connects to. The browser's routes never reach it.
  - `WarpHost` is provided only to the HTTP routes today (`t3code/apps/server/src/server.ts:807`), and `ensure` always starts a daemon (`WarpHost.ts:189`). So the cleanup step needs `WarpHost` too, plus a read-only lookup for a running daemon.
- **The server doesn't edit layout files**, which avoids racing a page's PUT (`WarpLayout.ts:130-151`). A stale group is a few hundred bytes, and the 30-day prune removes the file. Other blocks age out the same way.
- **Accepted gaps:**
  - A spawn that is waiting when `closeThread` runs survives it. That's up to 1.5 s for a pane's old socket and 3 s for the relay to an older build (`panelwarp/server.js:396-438`).
  - A discarded draft's set stays leased until its browser tab closes, since the server never hears about drafts.

## Steps

Each step ends with its tests and bench scenario passing, and gets its own commit.

| # | Step | Where | Size (estimate) |
| --- | --- | --- | --- |
| 1 | Tab sets and switching, live sets only. `warpPanelShowThread`, the key prop and (key, cwd) dedupe in T3, the host page calls the hook. Measure switch time and memory per live set | Warp, host page, T3 client | Rust 250–350, JS/TS 60–100 |
| 2 | Reopen closed tab scoped by thread. Exits, focus, notifications and title updates from hidden sets | Warp | Rust 100–150 |
| 3 | Saving and restoring every thread, plus the lease. `groups`, snapshots, startup on the current thread, stage 1 files, `/api/warp/lease`, the daemon's `/lease` with forwarding to previous builds | Warp, host page, T3 server, daemon | Rust 100–200, JS 150–250 |
| 4 | Unloading past the live limit, with `Message::Disconnect` | Warp, host page | Rust 120–200, JS 20–40 |
| 5 | Blocks: host hooks, server store and routes, blocks at startup and before restoring an unloaded thread, with the key drop during the fetch | host page, T3 server | 170–280 |
| 6 | Archive and delete: thread tags, the cleanup step, the daemon's `/control` and `closeThread` | T3 server, daemon | 100–160 |
| 7 | Notification click opens the thread | Warp, host page, T3 client | 40–80 |

Rust tests: 200–300 lines. Until step 5, an unloaded thread comes back the way a reload does today, without earlier output.

Step 1 is the go/no-go. If switching isn't instant, or a live set costs too much memory, the design changes before anything else is built.

## Testing

Agents test against the dev home, `~/.t3/dev`. A run on real data happens only when the user asks for one, and agents don't use it for testing.

- **Warp unit tests:**
  - The swap keeps `self.tabs` non-empty and restores the right active tab.
  - Undo pops only the shown key.
  - An exit in a hidden set removes the right tab and leaves focus on the shown set.
  - Unloading closes the sockets and doesn't reconnect, including with a reconnect timer pending or a connect in flight.
- **panelwarp tests:**
  - Lease timers, and lists that drop panes.
  - A reopened lease with its resent list.
  - Forwarding to a previous build.
  - Thread tags kept or set on adoption.
  - `closeThread`.
  - Older builds refuse `/lease` and `/control`.
- **T3 server tests:** the blocks store and its caps, and the cleanup step with a running daemon, with no daemon and with a daemon that hangs.
- **Bench (`bench/surface.mjs`, new `threads` scenario):**
  - Two threads with the same folder, a tab in each. Each tab bar shows only its own tab, and switching back finds the same shell pid.
  - Close a tab in A, switch to B, reopen closed tab: nothing from A comes back. Close and reopen in B works.
  - Visit seven threads, with an idle shell in the first. It unloads, and coming back finds the same shell pid with no 1.5 s stall. After step 5, the earlier output is back too.
  - Reload: the current thread comes back, the others come back on show, with the same pids. With a short timeout set for the test, a thread not shown since the reload keeps its shell past the timeout.
  - Close the page: its shells die after the timeout.
  - Restart T3's server with a thread unloaded: the lease reconnects and resends, and the shell outlives the timeout.
  - During an unloaded thread's block fetch, typed keys don't reach the old thread's shell, and a routed key still switches threads.
  - Archive a thread that's unloaded in one browser tab and live in another. Its shells die in both, and its blocks are gone.
  - Two browser tabs on one thread: separate shells.
- **Measurements:** switch time to a live and to an unloaded thread, wasm memory and renderer memory per live set, and main-thread load with hidden live sets flooding.

## Risks

- **Code that assumes every live pane group is in `self.tabs`.** The research and review found the exit, focus, notification and session cases. More may show up in step 1.
- **Freeing an unloaded set.** After the explicit disconnect and detach, the views still have to be freed. Wasm linear memory never shrinks, so unloading caps growth and leaves the peak.
- **Runtime restore runs code written for startup.** It may carry startup-only state.
- **Hidden live sets keep parsing.** Five busy hidden threads cost what five busy hidden tabs cost today. A full-speed flood in one keeps the main thread 97% busy (stage 1 measurements).
- **Upstream rebases.** `view.rs` changes often upstream. Keeping the work in `tab_sets.rs` and small hooks limits conflicts. The base is a single imported commit (`c75f182`), so local history can't show churn.
- **The T3 Connect branch** on the other machine also changes `t3-host.html`, `warpFrameHost.ts` and maybe `server.js`. Expect merge conflicts there.

## Security

- **The daemon token stays on T3's server in every new flow.** `/lease` and `/control` are daemon paths T3's server connects to, and only `/lease` has a browser route.
- **A page can lease any pane id it knows** and keep that shell alive. Pages can already take over panes by id, so this stays within today's trust boundary.
- **Optional hardening:** the PTY proxy forwards every param except `token`, `wsTicket` and `dpop` (`WarpHttp.ts:18`). An allow-list would be tighter.

## Out of scope

- Sharing Warp tabs between browser tabs or devices.
- A project mode. The key is opaque, so T3 can post a project key later.
- Restore across browser tabs. The existing "Restore Warp tabs" menu stays as it is. It's still the way back when `sessionStorage` is gone, like after a browser restart without session restore.
- A cap on shells. Each detached shell holds at most 2 MiB of pending output plus the recorder's buffers (`server.js:64`, `panelwarp/shellRecorder.js:24-30`). The daemon logs its shell count, and a soft cap can come after measuring.
- Cutting the parse cost of hidden output.
- Cmd+Shift+T in a plain browser tab, where Chrome keeps it. Users can rebind Warp's shortcut.

## Changes from review

An independent review checked the plan twice.

### First review

All but the last were fixed above.

- Unloading didn't close idle sockets, so coming back spawned a second shell. Added `Message::Disconnect`.
- The lease came after saving every thread, so a reload lost the other threads' shells after 10 minutes. The lease is now in step 3.
- Two threads with the same folder never switched. Added the key prop and (key, cwd) dedupe.
- An async block load inside the switch had no defined pending state. The host page now fetches blocks first, holds keys meanwhile, and the latest key wins.
- Startup could call the hook before it existed, and restored the last saved thread. The host page now passes the current key and replays late messages.
- Archive could drop the shown set, and the server's layout parsing raced page saves. Now shells carry a thread tag, `closeThread` reaches every page's shells, and dropping the shown set waits for the next switch.
- `control` and `lease` as params could make an older daemon spawn shells. They're separate daemon paths now.
- Owner tags with a page lease would keep forgotten shells alive as long as the page. The lease now lists the saved panes.
- A hidden set could take keyboard focus. Added refocusing.
- An empty `windows` breaks load and save. The shown set stays in `windows`.
- A draft's environment change re-keyed its set. The key is the thread id alone.
- Shells in a previous daemon build don't get the lease. Accepted at first; the second review reopened it.

### Second review

The review confirmed that keying by thread id, fetching blocks on the host page, and `closeThread` all hold. Fixed:

- An archive watcher on the page would read a thread that dropped out of a snapshot as archived and kill its shells. The watcher and `warp-drop-thread` are gone. `closeThread` reaches every page, and live sets clean up as the shells exit.
- The lease was empty after a reconnect, because Warp saves only on change. The host page now resends the last list on every open, and the keepalive covers the lease.
- `Message::Disconnect` must also stop a pending reconnect timer and a connect in flight, and the writer must handle it before waiting for a connection.
- The hash rewrite ran before the block fetch, so a pane created meanwhile got the new thread's folder and tag. It now runs right before the hook.
- The key drop needed keyup to pass, routed keys to work, `warp-send-key` held back, and a fetch timeout.
- A lease stayed on whichever daemon build was current when it connected, and the daily checkout counts as development. The current daemon now forwards lists to previous builds, and T3 closes leases when a new daemon starts.
- After a reload, every group except the current one counts as unloaded until the first save.
- Shells from before tags existed get their thread tag on adoption.
- The cleanup step is best effort, with a timeout, so it never fails T3's own cleanup.
- The daemon routes its three paths in one `upgrade` handler.

Accepted: a spawn that is waiting when `closeThread` runs (up to 3 s), a replacement tab in a still-shown archived thread, and a discarded draft's set staying leased while its page is open.
