# Warp tabs per thread: plan

Plan from Nov 16, 2026, for branch `warp-tab-isolation` (from `warp-improvements` at `1f89afe8`). All eight steps were built and committed by Nov 17, 2026 (see "Results"). It replaces design D in [per-thread-tabs.md](per-thread-tabs.md), whose paths point at the old standalone checkouts and whose undo-close fix ("clear them on switch") would kill shells. The facts below were checked against this tree, and independent reviews checked the drafts against the code. Their fixes are folded in (see "Changes from review").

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
6. **Archive and delete match T3.** Both kill the thread's Warp shells and drop its tabs and blocks, as T3 does for its own terminals (`t3code/apps/server/src/orchestration-v2/Orchestrator.ts:4697`, `t3code/apps/server/src/orchestration-v2/ThreadDeletion.ts:218`). A thread archived while it's shown keeps its tabs, dead, with their output, and gets no new shell until the page reloads.
7. **A discarded draft's shells close too.** They close when T3's 5 s undo ends, or right away when the draft goes some other way. Only the shells of the browser tab that discarded it close. A draft with Warp shells on the page is kept and listed in the sidebar, like a draft with an open preview. T3 doesn't seem to close a discarded draft's own terminals (no cleanup found), so this goes further than T3.
8. **Without a key, Warp behaves as today.** The VS Code panel and any host that never sends a key get one tab list, as now.

## How it works

```
T3 page (one browser tab)
  thread switch -> warp-thread {key, cwd} -> host page
  discarded draft -> POST /api/warp/drafts/<thread id>/close {page} after the undo ends
host page (t3-host.html)
  fetches an unloaded thread's blocks, rewrites default_cwd, thread=<key> and page=<tab id> in #pty_url,
    then calls window.warpPanelShowThread(key, blocks?)
  one lease socket, /api/warp/lease, sent the saved layout's pane ids on open and after every save
  saves one layout file per browser tab (now with every thread's tabs), saves blocks per pane
Warp (one Workspace)
  shown set in the existing fields, live hidden sets in a map, unloaded sets as snapshots
T3 server
  /api/warp/layout/<tab id>  same route, the JSON gains groups
  /api/warp/blocks           new, files under <stateDir>/warp/blocks
  /api/warp/lease            new, WebSocket to the daemon's /lease
  /api/warp/drafts/<id>/close  new, closes this page's shells of a draft unless the thread exists
  terminal.cleanup effect    also tells a running daemon to close the thread's shells
daemon (panelwarp/server.js)
  shells tagged with their thread and page at spawn
  /lease: detached shells listed by an open lease get no timer
  /control: closeThread, reachable only from T3's server. Sends "thread_closed" before the exit
  replays an ended session's exit on reattach for 5 minutes
```

### Switching

T3 sends `warp-thread {key, cwd}` wherever it sends the cwd today (`t3code/apps/web/src/components/warp/WarpSurface.tsx:144`, `warpFrameHost.ts:91`, re-sent on every `warp-ready`).
- **The key is a new `WarpSurface` prop and in the effect's dependencies.** `setWarpThread` dedupes on (key, cwd) instead of cwd alone (`warpFrameHost.ts:252`). Today two local threads of one project share a cwd, so switching between them sends nothing, because ChatView and the keyless surface are reused across threads (`t3code/apps/web/src/components/ThreadRouteView.tsx:81`).
- **Only threads with a Warp surface get a set.** The message is sent only while the thread's panel has one.

The host page rewrites `default_cwd` and `thread` in `#pty_url` right before it calls the hook, never earlier. Warp reads the hash every time a pane connects (`warp/app/src/terminal/remote_tty/event_loop.rs:43`), so a pane created in the old set during a wait would otherwise get the new thread's folder and tag. A new set's first tab then starts in the thread's folder, and its shell carries the thread tag.
- **Unloaded threads.** If the last saved layout marks the target thread as unloaded, the host page first fetches that group's blocks and passes them to the hook.
  - The fetch has a 3 s timeout. On failure, the hook is called without blocks.
  - The latest key wins.
  - **While the fetch runs, keydown events to Warp are dropped**, so typing can't land in the old thread's shell. The old thread stays on screen and takes no clicks (built in step 5). Dropping keys means:
    - keyup still passes, since Warp tracks modifiers from its own key events (`panelwarp/media/t3-host.html:851`);
    - routed keys still go to T3 (the drop runs after `matchRouted`, `t3-host.html:546`). Today those toggle and move between T3's panels; none switches threads;
    - keys T3 forwards with `warp-send-key` are dropped too (`t3-host.html:849`). So is soft-keyboard text, which arrives as input events with no keydown.
- **Live threads.** The hook is called right away.
- **New threads wait 300 ms** (built after step 1). A thread with no set on this page gets one only after it has stayed the latest key for 300 ms.
  - When the user clicks through threads, T3's route changes reach the host page 40–110 ms apart. Without the wait, every thread passed through started a shell and stayed live (step 1 testing), and with a live limit those sets would push real threads out.
  - While it waits, the host page hides Warp and drops keydowns, with the same rules as during a block fetch.
  - While T3 hides the frame, the wait pauses, and it starts over when the frame shows again. Otherwise passing through a Warp thread on the way to one without Warp would still start a shell, and T3 won't send the key again.
  - The host page counts as known the startup key and every key it has shown. From step 3 it also counts the saved layout's groups, and then needs its own flag for "the startup tabs aren't adopted yet" instead of reading an empty set.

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
- **Entries carry a key.** Each undo entry gets the key of the set it was closed in. A closed tab gets the shown key in `remove_tab` (`view.rs:12466`), and a closed pane gets the key of the set that owns its pane group. The stack keeps its own copy of the shown key, because reading the Workspace while it's being updated panics (built in step 2).
- **Reopen filters by key.** `undo_close` removes the newest entry for the shown key. The menu's enabled checks use the same filter (`view.rs:7226`, `warp/app/src/app_menus.rs:1059`).
- **Expiry is unchanged.** An entry that expires while its thread is hidden still discards normally and kills the shell, which is right.
- **Unloading a thread discards its entries.** That ends their 60 s grace early and kills those closed tabs' shells, the same as expiry. Dropping a thread does the same.

Never clear entries on a switch. Discard is a `Closed` detach: it sends `{"close":true}`, and the daemon kills the shell (`warp/app/src/terminal/remote_tty/terminal_manager.rs:243`, `panelwarp/server.js:660`).

### Events from hidden live sets

Panes in hidden live sets keep their subscriptions, but the Workspace handlers look them up in `self.tabs`:
- **Shell exits** (`view.rs:16388`). Today nothing happens, and a dead tab would stay hidden. Remove the tab from its own set. If that empties the set, the next show opens a fresh tab. Shells closed with their thread are handled in "Archive and delete".
- **Focus.** When a split pane's shell exits, `close_pane` focuses the previous pane, and that reaches global focus even in a hidden set (`warp/app/src/pane_group/mod.rs:4603-4627`, `mod.rs:7019`). Refocus the shown set's active tab after a focus change from a hidden set, so keystrokes never land in another thread.
- **Notifications** (`view.rs:16422`), including password prompts. The notification shows. A click maps the pane to its set key and calls the host's `warpPanelOpenThread(key)`, and T3 opens that thread with Warp shown.
  - As built in step 8: OSC 9 and 777 output shows a browser notification while Warp's frame doesn't have focus, and a toast while it does. On the web, browser notifications had no click handler at all; one shared handler now passes the click to Warp's desktop click path.
  - The hook is called only from the notification and toast click paths, never from `focus_pane`, which a thread switch calls on the shown set. It's called for the shown thread too, so a click brings T3 back to it from a thread without Warp. A pane in a hidden set is focused at the next switch to that thread, and a pane unloaded since still opens its thread.
  - T3 opens only a non-archived thread on this page's environment, or a draft in this page's list on that environment. It hands focus to Warp once Warp has the thread, and the composer skips its focus for that route change, so a password typed for a prompt can't go to the agent.
- **Session and title updates** (`view.rs:16357`). Ignore them for hidden sets.

### Saving and restoring

The layout file stays one per browser tab, at the same route. The JSON gains two optional fields:

```
{ windows: [<shown set>], activeWindowIndex: 0, groups: { "<key>": { ...Window, unloaded?: true }, ... }, activeGroup: "<key>" }
```

- **The shown set is also written to `windows`,** so older builds open the shown thread's tabs. Groups must never be in `windows`, or startup would open one physical window per thread (`warp/app/src/root_view.rs:759`).
  - Stage 1's `save()` skipped writing when `windows` was empty. Step 3 still writes when `groups` isn't empty, for example when the shown thread holds only a Settings tab. Skipping would stop saving every other thread's changes. Older builds then open one fresh tab.
  - A group with no terminal pane isn't written, since there's nothing to restore or lease.
  - A file with `groups` but no `activeGroup` ignores the groups. This build always writes both.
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
- **One unreadable file loses every thread.** The file is parsed in one go, so a bad value means no groups load and the next save keeps only the current thread. Stage 1 had the same behaviour with one thread to lose. Parsing each group leniently would contain it, if it ever matters.

The server checks only the id, valid JSON and the 4 MiB cap (`t3code/apps/server/src/warp/WarpLayout.ts:15`, `WarpLayoutHttp.ts:13`), so the layout routes don't change.

### Lease

- **One socket per page.** The host page opens `/api/warp/lease`, a new T3 route that proxies to the daemon's own `/lease` path with the token added. A separate path means an older daemon build refuses it instead of spawning a shell.
- **The page sends its pane list on open and after every save.** The list is `{"panes": [...]}`: every terminal pane id in the saved layout, across all groups.
  - The host page keeps the last list and sends it every time the lease opens, starting with the layout it fetched at startup.
  - Warp only saves when the layout changed (`warp/app/src/platform/wasm.rs:678`), so after a reconnect no save would come.
- **Listed shells get no timer.** A detached shell whose pane an open lease lists gets no timer. When a lease closes, or a new list drops a pane, that pane's detached shell gets the usual 10 minute timer (`panelwarp/server.js:673`).
- **Unlisted shells time out.** A shell no saved layout lists still times out. That covers a tab opened in the last 2 s before "Reload Warp", or a final save on pagehide that fails because keepalive requests are capped at 64 KiB (`t3-host.html:365`).
- **The connection stays up.** The page reconnects the lease when its socket drops. The host page's 20 s keepalive covers `/api/warp/lease` too (`t3-host.html:108`), and the daemon ignores `{}` there, so a tunnel doesn't close an idle lease.
- **A dead client's lease ends.** T3 pings the browser every 30 s and closes a lease that's been silent for 60 s, which closes the daemon's lease too, so the page's shells get their usual timer. Frozen background tabs answer pings in the browser's network stack, so their shells are kept.
- **Previous daemon builds.** After a panelwarp change, the daemon whose build is current serves new shells. Shells in older builds are reached through a relay (`panelwarp/ptyHost.js:22-33`, `ptyHost.js:92`, `server.js:589`). The daily T3 runs from a checkout, so this happens on every pull that touches `server.js`.
  - The current daemon forwards each list to its previous daemons' `/lease`. Stage 1 builds refuse it, and their shells keep today's timer.
  - T3's server closes open lease sockets when `ensure` starts a new daemon. The page then reconnects to the new one and resends its list.
- **Daemon routing.** The daemon routes `/create`, `/lease` and `/control` in one `upgrade` handler with `noServer` sockets. Two `ws` servers with different paths on one HTTP server reject each other's paths.

### Unloading

When a seventh thread goes live, the least recently shown hidden set is unloaded:

- **Notes from step 3's review:**
  - `TabSets.hidden` is a `HashMap`, so unloading needs its own last-shown stamp per set.
  - `TabSet::snapshot` keeps every pane kind, while the JSON keeps only terminals. Restoring an in-memory snapshot with a Settings leaf would make a second Settings pane, and step 2 assumes there's one. Unloading should drop non-terminal panes the way the JSON does, or go through the JSON form.
  - Unloading snapshots through the JSON form, which drops tab groups, so a restored set has none to expand (built in step 4).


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
- **Saving.** Each block is queued to `POST /api/warp/blocks/<pane>`, in order. A failed save loses that block, and so does one still queued when the page reloads.
- **Loading.** `GET /api/warp/blocks?panes=<a,b,...>` returns `{ "<pane>": [block, ...] }`, oldest first, for up to 100 panes. It's used at startup for the current thread and before restoring an unloaded thread, which `warpPanelShowThread(key, blocks)` hands Warp (built in step 5).
  - The host page uses an answer only if it parses as a JSON object. Warp parses the session and its blocks together, so an HTML page answered with 200, like the SPA fallback of a T3 process older than the page, would otherwise cost every thread's tabs.
  - Warp skips a block it can't read instead of failing the whole parse.
- **Storage.** The server keeps the newest 100 blocks per pane and at most 8 MiB per pane (T3's own terminal history cap), as files under `<stateDir>/warp/blocks/`, one block per line.
  - Never in T3's database: T3's schema has to stay the same as the npm 0.1.9 package's so switching back stays safe.
  - Files untouched for 30 days are pruned, like layouts.
- **The daemon's replay starts where the page left off.** The daemon keeps a shell's output since the latest prompt a page has seen, so blocks that finished while no page was attached reach the next page (`panelwarp/shellRecorder.js`). Before step 5, handing that replay to a page never counted as seeing it, so such a block was replayed, and saved again, on every adoption. Now an adoption or a reattach with `session=` trims the kept output to its latest prompt.
  - If the socket closes before the replay arrives, the block is lost, like a failed save.
  - Shells still running in an older daemon build keep replaying it until they end.

### Archive and delete

Only T3's server acts. The page doesn't watch for archives: its thread list also loses threads that just settled or dropped out of a snapshot (`t3code/packages/client-runtime/src/state/shellReducer.ts:158-186`, `t3code/packages/contracts/src/orchestrationV2.ts:2216-2238`), so a missing thread doesn't mean an archived one.

- **Thread tags at spawn.** The host page keeps `thread=<key>` in `#pty_url` next to `default_cwd`. Warp copies the endpoint's query into every pane's URL (`warp/app/src/terminal/remote_tty/event_loop.rs:311`), and T3's proxy forwards unknown params (`t3code/apps/server/src/warp/WarpHttp.ts:216-218`), so every new shell carries its thread. No Rust change.
  - Panes are only created in the shown set, and the hash is rewritten right before the switch, so the tag is right.
  - On adoption, the daemon keeps an existing tag and sets a missing one. That way stage 1 shells and shells from before step 6 get tagged once their thread is shown.
- **The server.** T3's server already runs a `terminal.cleanup` effect on archive and delete (`t3code/apps/server/src/orchestration-v2/ResourceCleanupService.ts:62`, dispatched at `EffectWorker.ts:508`).
  - A separate step after it sends `closeThread(key)` to the daemon's `/control` path, if a daemon is running.
  - It has a timeout, and it logs and swallows errors, so Warp never fails or retries T3's own terminal cleanup.
  - The daemon kills every shell tagged with that thread, in every browser tab and every daemon build, and returns their pane ids. The server deletes those panes' blocks.
  - Warp saves the block a dying shell was running when its model exits, and that save can reach T3 after the delete. The store drops saves for a removed pane for 5 minutes. So an archived thread reloaded within 5 minutes, whose dead panes reconnect under the same ids with fresh shells, doesn't save their first blocks.
  - The step skips itself when T3's own cleanup was interrupted, as on shutdown, since an interrupted cleanup runs again after a restart.
  - `/control` refuses unknown keys, so a later build's `page` can't be ignored into closing the whole thread.
- **Open pages follow on their own.** Live sets react to the exits as described in "Shells closed with their thread" below. An unloaded snapshot of the thread stays until its layout file is pruned. Its shells are already dead.
- **Plumbing.**
  - `/control` is a separate daemon path that only T3's server connects to. The browser's routes never reach it.
  - `WarpHost` is provided only to the HTTP routes today (`t3code/apps/server/src/server.ts:807`), and `ensure` always starts a daemon (`WarpHost.ts:189`). So the cleanup step needs `WarpHost` too, plus a read-only lookup for a running daemon.
- **The server doesn't edit layout files**, which avoids racing a page's PUT (`WarpLayout.ts:130-151`). A stale group is a few hundred bytes, and the 30-day prune removes the file. Other blocks age out the same way.
- **Accepted gaps:**
  - A spawn that is waiting when `closeThread` runs survives it. That's up to 1.5 s for a pane's old socket and 3 s for the relay to an older build (`panelwarp/server.js:396-438`).
  - T3 finds previous daemon builds only through the newest daemon. Once that one exits for idleness, shells left in older builds survive an archive until their detach timer ends, at most 10 minutes, since nothing leases them.

### Shells closed with their thread

Today a remote exit sets `shell_exited` and calls `exit(ExitReason::ShellProcessExited)` (`event_loop.rs:536`). The terminal view shows Warp's "Shell exited" banner, disables the input and emits `Exited` (`warp/app/src/terminal/view.rs:12374-12421`). `TerminalPane` turns that into `close_pane` (`warp/app/src/pane_group/pane/terminal_pane.rs:921-935`). When that closes the last tab, the Workspace first opens a new one under `remote_tty` (patch 0050, `view.rs:16388-16404`). So archiving a shown thread would start a new shell in it. A dead pane is already a state Warp supports: it keeps a pane whose shell died before bootstrap (`terminal_pane.rs:925-933`).

- **The daemon says why.** `closeThread` marks each of the thread's shells and sends it SIGHUP, then SIGKILL after 2 s, as T3's own terminals are killed. When a marked shell exits, the daemon sends a `"thread_closed"` text frame after its last output, right before the usual `{"exited": code}` (built in step 6). Sending it before the kill put a dying program's last output under Warp's banner. `/control` answers once the shells have exited, within about 5 s with previous builds.
  - It's a separate message because `HostControl` is an externally tagged enum (`event_loop.rs:123-146`): an extra key on `exited` fails to parse in older builds, which then never see the exit and retry against a 404 on a frozen pane.
  - Older builds skip the unknown message without logging it, and handle the exit as today (checked with the step 5 bundle).
- **Exits while a socket is down.** Today the exit is sent only while a socket is attached (`server.js:506-509`). A page whose socket was down reattaches with `session=`, gets a 404 (`server.js:376-383`) and retries for about 16 minutes on a frozen pane. The daemon now remembers ended sessions for 5 minutes, with their exit code and whether their thread closed them, and replays those messages on reattach. That also fixes ordinary exits during a reconnect.
- **Warp keeps the pane dead.** After `"thread_closed"`, the event loop exits with a new `ExitReason::ThreadClosed`, and `shell_exited` still stops reconnects. The terminal view still shows the banner and disables the input, then emits a new `ThreadClosed` event in place of `Exited`. `TerminalPane` passes it up as a pane group event with the pane id, since the pane group doesn't know whether it's shown.
  - Step 2's filter for hidden sets drops any event it doesn't name (`tab_sets.rs`), so this event needs its own arm there.
  - A closed pane's undo key comes from the Workspace registry, which falls back to the shown key while the Workspace is mid-update. Closing a dead pane from inside the Workspace's event handler must skip the undo stack or pass its key in.
- **The thread's undo entries are dropped** when any of its live panes reports, since `closeThread` ends every shell of the thread at once. A pane hidden while its close can be undone never reports itself: closing it detaches it, which unsubscribes its pane group from the view (`terminal_pane.rs:408`), so the check planned for it could never fire (found in step 6).
  - If no live pane of the thread is on the page, like a thread whose only tab is Settings, its entries expire as usual. Reopening one in that window brings back a dead pane with its banner, and the next switch away prunes it.
- **The Workspace acts by where the pane is:**
  - **Shown set:** nothing. The pane keeps its output and the banner, with no shell, and no tab opens. Cmd+T still opens a new shell.
  - **Hidden live set:** the pane closes without an undo entry. A tab whose last pane closes leaves its set, and an emptied set is deleted.
- **A tab is dead only when all its panes are.** A pane the user opened after the archive lives like any other, and so does a pane relayed from a stage 1 daemon, which refuses `/control`.
- **Switching away** prunes dead panes from the parked set after the swap, without undo entries, and drops tabs with no panes left. An empty set is deleted instead of parked. Pruning runs before the last-shown stamp and the unload loop, so an emptied set is deleted rather than counted toward the live limit. Dead panes close with `close_pane` and then `discard_closed_pane`, as `close_hidden_pane` does, never with `discard_pane`, which skips the focus handling. Pruning never runs while the panes are in `self.tabs`: `remove_tab`'s last-tab rule would start a new shell in the archived thread (`view.rs:12402-12412`), and an empty list panics (`view.rs:5489`).
- **Until the page reloads.** Dead panes stay in the saved layout. After a reload or "Reload Warp" on an archived thread, they connect with `pane=`, find no shell and get fresh ones (`server.js:414-445`), without output since their blocks are gone. Showing an archived thread from an unloaded snapshot does the same. Making dead tabs survive a reload would need the daemon to remember every killed pane id, or Warp to save dead panes and restore them without connecting. Not planned.
- **Unarchive.** Dead tabs stay until closed, and closing the last one opens a fresh tab (patch 0050). A page that had the thread hidden deleted its set, so showing it opens one fresh tab. An unloaded snapshot comes back with fresh shells and no output.

### Drafts

A draft has its own thread id before it's sent (decision 1), so its shells carry a thread tag like any thread's. T3's server never hears about drafts, so the T3 page closes their shells. A draft ends without becoming a thread in these ways:
- **Discard**, with a 5 s undo (`t3code/apps/web/src/lib/discardComposerDraft.ts:14`). This is the common case.
- **Silent replacement.** Opening a new draft in a project drops the old one when it has no content, isn't being sent and has no open preview (`t3code/apps/web/src/composerDraftStore.ts:2669-2686`). "New thread" reuses an empty draft instead (`t3code/apps/web/src/hooks/useHandleNewThread.ts:247-300`), so this mostly comes from PR drafts (`t3code/apps/web/src/components/chat/usePullRequestDraftThread.ts:77-110`) and project switches.
- **Not saved.** Saving the store leaves out drafts that aren't their project's current draft, aren't being sent, are empty and have no preview (`composerDraftStore.ts:2085-2095`). After a reload they're gone.
- **Other paths:** removing a project (`t3code/apps/web/src/components/settings/ProjectSettingsPanel.tsx:394`, `t3code/apps/web/src/hooks/useRemoveClonedProject.ts:46`), and another browser tab overwriting the saved store.

The pieces:
- **The page's draft list.** The T3 client keeps in `sessionStorage` the draft thread ids whose Warp tabs this page showed, so the list is per browser tab and survives a reload, like the layout id.
  - A draft is listed when the host page posts `warp-thread-shown {key}` for a key T3 sent as a draft's, which it does each time it calls `warpPanelShowThread` (built in step 7). Listing on `warp-thread` instead kept a row for every draft passed through within the 300 ms wait, or opened while Warp failed to load.
  - Whether a key is a draft's comes from the route. The composer target is also a string while a server thread's queued message is being edited.
  - After a frame reload, T3 doesn't send the key of a draft that's gone, which would start a shell for it.
- **Drafts in the list are kept and shown.** Every check that keeps a draft with an open preview (`draftThreadHasOpenPreview`, `composerDraftStore.ts:1450`) also keeps one in the list:
  - the silent replacement;
  - the save filter;
  - the sidebar's two filters, which today list only drafts with content (`t3code/apps/web/src/components/sidebar/SidebarDraftBlock.tsx:194-197`, `t3code/apps/web/src/components/Sidebar.tsx:1203-1209`).

  Then a dev server in an empty draft survives a new draft and a reload, and the draft has a sidebar row to discard it from.
- **Discard closes when the undo ends.** `discardComposerDraft` already passes T3's undo notice a `commit` callback. The notice runs it once the 5 s ends, and never after an undo (`t3code/apps/web/src/hooks/showThreadUndoNotice.ts:66-68`, `:84-89`, `:141-149`). Only discard starts a `"discard"` claim, so a stale claim's `commit` comes only from a second discard of the same draft.
  - Right after `ThreadUndo.begin` and before `clearDraftThread` (`discardComposerDraft.ts:25-27`), a draft in the list is marked discard-pending in memory. Zustand calls subscribers inside `set`, so the watcher below runs during `clearDraftThread` and must already see the mark.
  - Undo clears the mark. `commit` clears it and, if the draft is still gone, calls the close route.
- **Other removals close right away.** A watcher on the composer draft store sees a draft session disappear. If the draft is in the list, wasn't being sent and isn't discard-pending, the watcher calls the close route. That covers project removal and any path added later.
- **Startup sweep.** At startup the T3 client calls the close route for each listed draft that's no longer in the draft store. That covers a reload during the undo (the store saves on `beforeunload`, `composerDraftStore.ts:151-155`), drafts that became threads, and closes that failed. The store loads from `localStorage` synchronously when its module loads, so the sweep never runs before it.
- **Retries.** A close that fails, for example during a T3 restart, is retried every 5 minutes while the page is open, and again at the next startup. Each retry first checks the draft is still gone from this page's store.
- **Only this page's shells close.** Drafts aren't synced live between browser tabs (the store has no `storage` listener), so another tab may still show the draft and use its own shells.
  - The host page also tags each shell with `page=<tab id>` in `#pty_url`, and the daemon moves the tag to whichever page adopts the pane.
  - The T3 client reads the tab id from `sessionStorage` (`warp:tab-id`, `t3code/apps/web/src/components/warp/warpFrameHost.ts:247`).
  - Chrome's "Duplicate tab" copies `sessionStorage`, including the tab id and the draft list, and the copy gets its own tab id only once its Warp starts (`panelwarp/media/t3-host.html:306`). So the T3 client asks for the `warp-tab:<id>` Web Lock and waits up to 1.5 s, as the host page does. A plain `locks.query()` would see a reloading page's old lock and take a reload for a copy.
  - If the wait times out, the page may be a copy. It keeps its list and closes nothing until the host page reports the id it claimed, in a second `warp-ready` with `tabId` (the first one goes out at once, since T3's reply to it picks the startup blocks). The same id means a slow reload; a new id means a copy, which drops the ids it copied and closes under its own id. Until then, a copy shows the original's listed drafts as rows.
  - Without Web Locks (plain HTTP on another host), the copy can close the original's shells for a draft it discards.
  - A draft leaves the list only when the route returns 2xx.
- **The route.** `POST /api/warp/drafts/<thread id>/close` with body `{page}`, auth `terminal:operate`.
  - It checks the id against the `ThreadId` schema and `page` against the tab id pattern (`^[a-z0-9_-]{8,64}$`), then calls `ProjectionStore.getThread`. Only `ProjectionStoreThreadNotFoundError` lets it close (`t3code/apps/server/src/orchestration-v2/ProjectionStore.ts:5049-5066`).
  - A thread the server knows, like a draft that became a thread, is left to archive and delete, and the route returns 2xx. A read error returns 5xx, and the client retries later.
  - It sends `closeThread(key, page)` to the daemon's `/control`, which matches both tags exactly.
- **Open pages follow** as for an archive. Usually the page has already left the draft, so its set is hidden and gets removed.
- **Accepted gaps:**
  - **Another browser tab's save.** Each tab saves its whole draft store to one `localStorage` key, with no merge and no sync between tabs (`composerDraftStore.ts:4217-4246`). A tab opened before a draft existed drops it on its next save, with or without content. That's T3's own behavior. If the page that had Warp shells for the draft reloads after that, the draft is gone and the sweep closes its shells. A marker on the draft session would help only when the other tab loaded after the draft was saved, which isn't worth stale markers showing empty rows in every tab. Restoring the draft from the page's list instead would keep the shells reachable, and can come later.
  - **"Restore Warp tabs"** brings back the closed tab's groups but not its draft list, so those drafts' shells stay leased by this page until it closes.
  - **Shells in a step 6 daemon.** A draft shown before the upgrade to step 7, on a page that stays open across it, keeps its shell in the step 6 build, which refuses `page`. The route answers 2xx and the draft leaves the list, and the shell ends 10 minutes after the page closes. Closing without `page` would reach other tabs' shells. Once per upgrade.
  - **A step 6 daemon as T3's own.** The route answers 503 until a page reconnects and starts a step 7 daemon, and the client retries.

## Steps

Each step ends with its tests and bench scenario passing, and gets its own commit.

| # | Step | Where | Size (estimate) |
| --- | --- | --- | --- |
| 1 | Tab sets and switching, live sets only. `warpPanelShowThread`, the key prop and (key, cwd) dedupe in T3, the host page calls the hook. Measure switch time and memory per live set | Warp, host page, T3 client | Rust 250–350, JS/TS 60–100 |
| 2 | Reopen closed tab scoped by thread. Exits, focus, notifications and title updates from hidden sets | Warp | Rust 100–150 |
| 3 | Saving and restoring every thread, plus the lease. `groups`, snapshots, startup on the current thread, stage 1 files, `/api/warp/lease`, the daemon's `/lease` with forwarding to previous builds | Warp, host page, T3 server, daemon | Rust 100–200, JS 150–250 |
| 4 | Unloading past the live limit, with `Message::Disconnect` | Warp (the host page needed no change) | Rust 120–200 |
| 5 | Blocks: host hooks, server store and routes, blocks at startup and before restoring an unloaded thread, with the key drop during the fetch. `warpPanelShowThread` takes the blocks, since restoring a snapshot passes none today | host page, T3 server, Warp | 170–280 |
| 6 | Archive and delete: thread tags, the cleanup step, the daemon's `/control` and `closeThread` with `"thread_closed"`, the ended-session replay, dead panes in Warp | T3 server, daemon, Warp | Rust 70–120, JS/TS 130–200 |
| 7 | Drafts: the page's draft list, keeping and listing drafts in it, closing on discard, the store watcher, the startup sweep and retries, the Web Lock check, page tags, the draft route | T3 client, host page, T3 server, daemon | 190–290 |
| 8 | Notification click opens the thread | Warp, host page, T3 client | 40–80 |

Rust tests: 200–300 lines. Until step 5, an unloaded thread comes back the way a reload does today, without earlier output.

Step 1 is the go/no-go. If switching isn't instant, or a live set costs too much memory, the design changes before anything else is built.

## Results

### Step 1 (Nov 16, 2026): go

Commits `6e23c0cb` (Warp), `d83a2618` (host page and T3 client), `90cff6a6` (bench). Every bench scenario passed on the step 1 bundle, as did the stage 1 scenarios, with no check changed: `threads` 5 of 5, `page` 5, `surface` 19, `layout` 6, `restart` 3, `terminal.mjs` 7, `check` 15. The `threads` checks fail when the host page drops the key.

| | Step 1 | Stage 1 |
| --- | --- | --- |
| Switch to a live thread, Warp's part (`warp-thread` to the second frame) | 23–28 ms median, 30–36 ms p95 | Tab switch: 14 ms median, 16 ms p95 |
| Switch from the sidebar click | 131–138 ms median, mostly T3's route change | Not measured |
| Wasm memory per live thread (one tab each) | 1.45–1.5 MB | 1.4 MB per idle tab |
| Renderer memory per live thread | 3.1–4.2 MB | Not comparable |
| T3's main thread with a hidden thread flooding | 97% | 97% for a hidden Warp tab |

Found:
- **Every thread passed through started a shell,** because T3's route changes come too far apart for Warp to coalesce. Fixed with the 300 ms wait for new threads (see "Switching").
- **Typing went nowhere once,** after visiting 4–10 threads, in 2 of 9 runs. It didn't come back in 7 later runs or 32 fast switch-and-type commands, and one of the two runs had no animation frames. Watch for it in later steps.

### Step 2 (Nov 16, 2026)

Reopen closed tab brings back only the shown thread's tabs, and events from hidden threads no longer reach the shown one. On the final bundle: the new `hidden` scenario 9 of 9, `threads` 6, `waits` 8, `surface` 19, `layout` 6, `restart` 3, `terminal.mjs` 7, `check` 15. Switching took 22.9 ms median.

- **The step 1 typing bug was focus.** A shell that prints while it starts up takes focus even in a hidden thread, and a terminal that never rendered had no parent view, so the Workspace never saw it. With a `.zshrc` that sleeps and prints, the new `bootfocus` scenario typed into nothing in 20 of 20 tries on step 1's bundle and ran in the shown thread's shell in 20 of 20 on step 2's final runs (29 of 30 counting a first run before a bench fix).
- **Settings** is one pane per window, and couldn't be opened while its pane sat in a hidden thread. It now closes there and opens in the shown thread.
- **The file upload handlers** would have panicked on a hidden thread's event. The filter drops them.

### Step 3 (Nov 17, 2026)

Every thread's tabs are saved and restored, and a lease keeps a page's shells while it's open. With a 60 s detach timer, on the final bundle: `lease` 9 of 9, the new `restore` 6 and `leaseclient` 6, `threads` 6 (21.1 ms median switch), `waits` 8, `hidden` 9, `surface` 19, `layout` 6 with no check changed, `restart` 3, `bootfocus` 10, `terminal.mjs` 7, `check` 15.

- **Reload:** the current thread comes back at once, and the other threads come back on show with the same pids, split trees, active tabs and focused panes. 10 threads all came back.
- **Dead clients:** a lease that stops reading lost its shells 120 s after its last byte, 60 s of silence plus the 60 s timer. A page paused in the debugger for 135 s kept its lease and its shells, since the browser still answers pings. A truly frozen tab wasn't testable in the bench's Chrome.
- **The layout file** with 10 threads and 12 panes is 4.4 KB, about 300 bytes per one-tab thread.
- **Not tested end to end:** forwarding lease lists to a previous daemon build. The panelwarp unit tests cover it.

### Step 4 (Nov 17, 2026)

A seventh live thread unloads the one shown longest ago, and coming back takes over the same shells. With a 60 s detach timer, on the step 4 bundle: the new `unload` 6 of 6 and `unloadstate` 6, `threads` 6 (20.6 ms median switch), `waits` 8, `hidden` 9, `lease` 9, `restore` 7, `leaseclient` 6, `surface` 19, `layout` 6, `restart` 3, `terminal.mjs` 7, `check` 15. `bootfocus` wasn't run, since this dev server's shells started with an empty config. Tests, comments and one `if` changed after the bundle was built, none of which changes behaviour.

- **Unloading:** the sockets closed 34 ms after the seventh thread showed, and none reconnected in the next 25 s. Coming back took over the same shell in 33 ms, with no 1.5 s wait. 30 restores took 27 ms median, 37 ms at most.
- **State:** typing works right after a restore, and splits, the active tab and the focused pane come back. Reopen closed tab brings back nothing from before the unload. A reload with 4 threads unloaded brought all 10 back on show.
- **Memory grew about 130 KB per unload and restore.** Cycling through 10 threads, so every show unloads one thread and restores another, grew wasm memory 1.1–1.4 MB per cycle from the third cycle on, from 39.3 to 50.0 MB over 10 cycles. Cycling through 6, which unloads nothing, stayed at 39.3 MB.
  - **It wasn't step 4's.** Closing a plain tab leaked the same 130–150 KB. Unloading just did it on every switch.
  - **The main holder was warpui's subscription table.** Subscriptions are kept under the entity that emits, and a dropped subscriber's stayed until that emitter emitted again. Settings singletons almost never emit, so each terminal left about 270 subscriptions behind, and their callbacks kept 6 models and their tasks alive. warpui now removes a dropped entity's subscriptions and observations when it drops (`warp/crates/warpui_core/src/core/app.rs`).
  - **Also fixed:** a reference cycle in the command executor that kept 2 tasks per terminal running, a duplicate right panel subscription added on every tab activation, and a task left waiting on every pane focus by page URL updates, now off in embedded builds.
  - **After the fix,** 10 cycles through 10 threads went from 37.8 to 38.5 MB, and model, view and subscription counts stayed flat. The last 3 cycles still drifted 0.2 MB each with no count growing, possibly allocator fragmentation. Check again after step 5, whose restores carry blocks.
  - **Cost:** each batch of drops reads every subscription once, about 7,400 on the page. A reverse index from subscriber to emitters would make that cheaper if it ever shows up.
  - **Left alone, all older than this branch:** callbacks of tasks that never finish, desktop-only subscriptions made from `AppContext` per local terminal, and subscribers dropped while their window is closed.

### Step 5 (Nov 17, 2026)

Finished blocks are saved on T3's server, and come back at startup and when an unloaded thread is shown. With a 60 s detach timer and T3 on Node 26, on the step 5 bundle: the new `blocks` 11 of 11 and `blockreload` 5, `unload` 6, `unloadstate` 6, `threads` 6 (22.3 ms median switch), `waits` 8, `hidden` 9, `lease` 9, `restore` 7, `leaseclient` 6, `surface` 19, `layout` 6, `restart` 3, `bootfocus` 10, `terminal.mjs` 7, `check` 15.

- **Output comes back once,** on the same shell, after an unload and after a reload. With output in 9 threads, a reload brought back the current thread's at startup and each other thread's on show. A command that ended while its thread was unloaded came back once on each of 3 returns, from the replay the first time and from the store after, and was stored once.
- **The daemon replayed it every time before.** A block that finished with no page attached was replayed, and saved again, on every adoption, so the store held 1, 2 and then 3 copies. Fixed in the daemon (see "Blocks").
- **While blocks load,** typed keys and clicks reach no shell, routed keys still reach T3, and no modifier sticks. Blocks delayed past 3 s are skipped at 3,002 ms, and typing works after.
- **A blocks answer that isn't JSON** (an HTML page with 200) costs only the blocks: every thread came back with its shells, and the next save listed all 10.
- **Switching to an unloaded thread** took 40.5 ms median with blocks and 35.3 ms without, about 24 ms of it the fetch.
- **Memory** stayed at 40.0 MB over 10 cycles through 10 threads with 200 lines of blocks per restore.
- **T3 on Node 22:** `vp` runs on the shell's Node unless started with `fnm exec --using=26.12.1`. A `WarpHttp` test waited forever there, because Node 22's WebSocket fires `error` but no `close` when the upgrade is refused. The test now handles both.
- **For step 6:** the blocks store needs a `remove(paneIds)` for archive and delete.

### Step 6 (Nov 17, 2026)

Archiving or deleting a thread closes its Warp shells in every browser tab and deletes their blocks. With a 60 s detach timer and T3 on Node 26, on the step 6 bundle: the new `archive` 15 of 15, `archivetabs` 4, `archiveoffline` 3, `archivehup` 3 and `archiveold` 3 (on the step 5 bundle), `blocks` 11, `blockreload` 5, `unload` 6, `unloadstate` 6, `threads` 6 (24.7 ms median switch), `waits` 8, `hidden` 9, `lease` 9, `restore` 7, `leaseclient` 6, `surface` 19, `layout` 6, `restart` 3, `terminal.mjs` 7, `check` 15, `bootfocus` 31 of 32 tries over three runs. `restore` failed once before passing; both one-off failures likely came from the pty leak below.

- **Archive:** a thread's shells ended about 1.2 s after the sidebar click, in both browser tabs when it was open in two, and its blocks files were gone. Delete took 0.75 s.
- **Shown thread:** its panes kept their output under "Shell process exited", no shell or socket started, and Cmd+T opened a working shell. Switching away deleted the dead set, and after an unarchive the thread came back with one fresh tab.
- **Hidden thread:** its set was deleted, and the shown thread's typing didn't change. A pane opened in a dead tab after the archive kept working and kept the tab.
- **Undo:** reopen closed tab brought nothing back from the archived thread, in it or in another.
- **Socket down during the archive:** back online, one reattach got `"thread_closed"` and the exit from the replay and showed the banner, with no retries against a 404.
- **A program that prints on SIGHUP** shows its last output above the banner. A shell running a foreground program keeps its own trap until that program ends, so it gets SIGKILL after 2 s and prints nothing.
- **The step 5 bundle with the new daemon** handles an archive as before step 6: the shown pane closes and a new shell takes its place.
- **Bench setup:** the bench creates and deletes its own threads over T3's `/ws` RPC, and archives through the sidebar menu. T3 moves a page off a thread archived while shown, so the shown-thread checks hold the frame where it was.
- **Left as is:**
  - A thread archived and then unarchived skips the 300 ms new-thread wait when shown again, since the host page still knows it.
  - A shell that traps SIGHUP leaves its background jobs running after the SIGKILL.
  - The daemon reports a SIGKILLed shell as `exited (0)`, since it ignores node-pty's signal.
- **Found, older than this branch:** the daemon keeps a `/dev/ptmx` descriptor open for every shell it ever started, in node-pty 1.1.0 on Node 22 and 26. Three test daemons held 392 of the machine's 511 ptys. When they ran out, a spawn threw `posix_spawnp failed` from a `.then` with no guard and crashed the daemon with every shell in it.
  - **Fixed before step 7.** node-pty 1.1.0's macOS spawn left a spare ptmx, the slave tty and a kqueue open per shell. panelwarp now pins `node-pty` 1.2.0-beta.18, which has upstream's fixes; there's no stable release after 1.1.0. A daemon test checks pty descriptors and kqueues return to where they started.
  - A failed spawn now logs, sends `{"exited": 1}` and closes that page's socket with 1011, leaving the daemon and its other shells running. On macOS the daemon first checks a pty is free, since the beta's cleanup reads past its array when none is.
  - A shell ended by a signal reports 128 + the signal, so step 6's SIGKILL shows as 137.
  - The user's daily checkout has the same leak until it takes this branch.
- **Found, older than this branch:** keys typed in the ~13 ms between a tab or thread switch and Warp's next frame go to the old tab's editor, since keys are dispatched through the last laid-out tree. `restore` failed 5 of 10 runs on the step 5 bundle and 5 of 11 on step 6 because the bench types 10–25 ms after the switch.
  - **Fixed before step 7.** Before a key, typed text or marked text reaches a window whose focus moved since its last build and that has pending changes, warpui builds the scene, and the next frame draws that scene instead of building again (`warp/crates/warpui_core/src/core/app.rs`). Every platform's keys pass through that callback, so desktop builds get it too. It costs at most one build per focus change, and only when a key beats the frame.
  - `ClearMarkedText` doesn't trigger it. On macOS, a focus change queues it before the next frame for the input that lost focus, and a terminal clears its marked text only while focused.
  - Mouse events still hit the last built scene, which is what's on screen.
  - The new `fastkeys` scenario types in the microtasks right after each switch: on the step 6 bundle 0 of 30 rounds ran in the right shell, with text left in old editors; on the fixed one 30 of 30, every round before a frame. `restore` and `unloadstate` now wait two frames before typing, so `fastkeys` is what covers this.

### Step 7 (Nov 17, 2026)

A discarded draft's Warp shells close when T3's undo ends, and a draft with Warp shells is kept and listed. With a 60 s detach timer and T3 on Node 26, on the step 6c bundle (step 6 plus the key fix): the new `drafts` 31 of 31 and `draftshown` passing, `fastkeys` 5 of 5, `archive` 15, `archivetabs` 4, `archiveoffline` 3, `archivehup` 3, `archiveold` 3 (step 5 bundle), `blocks` 11, `blockreload` 5, `unload` 6, `unloadstate` 6, `threads` 6 (21.1 ms median switch), `waits` 8, `hidden` 9, `lease` 9, `restore` 7, `leaseclient` 6, `surface` 19, `layout` 6, `restart` 3, `terminal.mjs` 7, `check` 15, `bootfocus` 48 of 50 tries over five runs.

- **Discard:** the shell stayed up during the undo and ended 5.1 s after the click; its blocks were removed. An undo kept the same shell. A reload during the undo closed it at startup, 0.4 s after the reload.
- **Kept and listed:** an empty draft with Warp survives a new draft and a reload, and its row shows as soon as it's listed. A draft left within 300 ms gets no row. A sent draft keeps its shell and leaves the list at the next sweep.
- **Only this page's shells:** two browser tabs on one draft each closed only their own. A duplicated tab got its own tab id, dropped the copied list, closed nothing of the original's, and reported its first thread once. Removing a project closed its draft's shell in 0.8 s.
- **A draft discarded during the 300 ms wait** that Warp still showed: its shell spawned within 150 ms of being shown, so the 3 s settle is enough, and it closed when the undo ended.
- **Memory** stayed at 40.3 MB over 10 cycles with blocks. The daemon's ptmx count matched its live shells and fell to 0.
- **Reviews found, and fixed before commit:** listing on post instead of on show, a duplicate-tab decision that couldn't be undone, a queued message edit counting as a draft, a stored list that could stop T3 from starting, a draft discarded while Warp loads never coming back to that frame, and a close on show that could beat the spawn.
- **Not fixed:**
  - Most new panes start two shells within a few ms, and the first closes at once (1005). Older daemon logs show it too.
  - `bootfocus` missed 2 of 50 tries, typing into nothing even after a second Enter, as step 6 missed 1 of 32.
- **The sidebar browser test** couldn't run until Playwright's Chromium was installed. It passed after step 8 (see there).

### Step 8 (Nov 17, 2026)

A click on a Warp notification or toast opens its thread in T3 with Warp shown and the notified pane focused. With a 60 s detach timer and T3 on Node 26, on the step 8b bundle: the new `notify` 8 of 8 in two runs, `drafts` 31, `draftshown` passing, `fastkeys` 5, `archive` 15, `archivetabs` 4, `archiveoffline` 3, `archivehup` 3, `archiveold` 3 (step 5 bundle), `blocks` 11, `blockreload` 5, `unload` 6, `unloadstate` 6, `threads` 6 (22 ms median switch), `waits` 8, `hidden` 9, `lease` 9, `restore` 7, `leaseclient` 6, `surface` 19, `layout` 6, `restart` 3, `terminal.mjs` 7, `check` 15, `bootfocus` 10 of 10.

- **Clicks:** a hidden thread's notification opened it in 153–166 ms, and typing ran in the notified pane rather than the split that had the thread's focus. A toast click did the same. A click from a thread without Warp came back to the shown thread in 124–137 ms. An archived thread's click did nothing. An unloaded thread's click opened it with the same shell.
- **Focus:** the composer never took focus. A review found it did before the fix, and the bench now logs every focus move after the click instead of refocusing Warp before typing.
- **The bench clicks** browser notifications with a synthetic event after granting permission over CDP, and toasts with the mouse on Warp's canvas. A real system notification click, and Chrome's focus allowance for it, were checked by hand only through that path.
- **Memory** went from 38.9 to 39.9 MB over 10 cycles with blocks, in steps of 0.3–0.4 MB, where step 7 stayed flat. Worth watching.
- **Web browser tests** passed on Nov 18 once Playwright's Chromium was installed: the sidebar draft tests 3 of 3, and all 966 tests in 199 files. They cover the branch's changes to the sidebar, `ChatView`, the right panel and the draft store.
- **Left as is:**
  - After a click that changes the route, a T3 button ("Toggle right panel", or "Close Warp" when the panel reopens) holds focus for 25–40 ms before Warp gets it.
  - Any toast that carries a pane, like the share-block one, now asks T3 for its thread. T3 is already on it, so it only opens the panel and focuses Warp.
  - The 3 s settle timer for a shown draft doesn't check whether the draft was just sent. The server answers 204 without closing for a thread it knows, which covers it as long as the server owns the thread before the client finalizes the promotion.
  - Password prompts and long-running command alerts notify only when notifications are on in Warp's settings, so the bench didn't cover them.

## Testing

Agents test against the dev home, `~/.t3/dev`. A run on real data happens only when the user asks for one, and agents don't use it for testing.

- **In this worktree,** `vp run dev` keeps its state in `<worktree>/.t3/userdata` on its own ports (8146 for the page), not in `~/.t3/dev`.
  - On its first start, T3's dev runner seeds that home from the real `~/.t3/userdata/statev2.sqlite` when it's under 500 MiB (`t3code/scripts/dev-runner.ts:615-660`). It skipped this time because the real database is larger. The worktree home was filled from the dev home instead, with `apps/server/scripts/migrate-dev-db.ts --source ~/.t3/dev/statev2.sqlite`.
  - Agents start the dev server with `T3CODE_DEV_SEED=0`, so a missing database never gets seeded from real data.
  - T3 runs on Node 26 like the daily setup, with `fnm exec --using=26.12.1 -- vp …`. Plain `vp` picks up the shell's Node 22.
  - The web browser tests (`*.browser.test.tsx`) need Playwright's Chromium, installed with `npx playwright install chromium` in `t3code/apps/web`. They run there with `fnm exec --using=26.12.1 -- vp test run --project browser`.
  - A running PTY daemon is reused when the bundle, detach timeout and panelwarp files match, whatever the `ZDOTDIR`. `bootfocus` needs its slow `.zshrc`, so it runs on a server with a different detach timeout (60001), which starts its own daemon.
  - The bench takes `BENCH_T3_ORIGIN` and `BENCH_T3_STATE_DIR` for that home.

- **Warp unit tests:**
  - The swap keeps `self.tabs` non-empty and restores the right active tab.
  - Undo pops only the shown key.
  - An exit in a hidden set removes the right tab and leaves focus on the shown set.
  - Unloading closes the sockets and doesn't reconnect, including with a reconnect timer pending or a connect in flight.
  - A thread-closed exit keeps the shown pane with its banner and opens no tab, closes a hidden pane, and drops the thread's undo entries, including for a pane closed inside a shown split.
  - A tab with a pane opened after the archive survives. Switching away from an all-dead set deletes it without starting a shell.
- **panelwarp tests:**
  - Lease timers, and lists that drop panes.
  - A reopened lease with its resent list.
  - Forwarding to a previous build.
  - Thread tags kept or set on adoption.
  - `closeThread` sends `"thread_closed"` before the exit, and matches thread and page tags exactly.
  - An ended session's exit replays on reattach within 5 minutes.
  - Older builds refuse `/lease` and `/control`.
- **T3 server tests:**
  - The blocks store and its caps.
  - The cleanup step with a running daemon, with no daemon and with a daemon that hangs.
  - The draft route closes only on not found, does nothing for a known thread, rejects a bad id and returns 5xx on a read error.
- **T3 client tests:**
  - A discarded draft closes once the undo notice ends, and never after an undo. The watcher leaves a draft being discarded alone.
  - The startup sweep closes listed drafts that are gone and keeps those whose close failed. A failed close retries while the page stays open.
  - A duplicated tab whose original still holds the Web Lock closes nothing until its Warp reports a new tab id, then drops the copied list.
  - An empty draft with Warp shells survives a new draft and a reload, and has a sidebar row.
  - Removing a project closes its draft's shells. A draft being sent is never closed.
- **Bench (`bench/surface.mjs`, new `threads` scenario):**
  - Two threads with the same folder, a tab in each. Each tab bar shows only its own tab, and switching back finds the same shell pid.
  - Close a tab in A, switch to B, reopen closed tab: nothing from A comes back. Close and reopen in B works.
  - Visit seven threads, with an idle shell in the first. It unloads, and coming back finds the same shell pid with no 1.5 s stall. After step 5, the earlier output is back too.
  - Reload: the current thread comes back, the others come back on show, with the same pids. With a short timeout set for the test, a thread not shown since the reload keeps its shell past the timeout.
  - Close the page: its shells die after the timeout.
  - Restart T3's server with a thread unloaded: the lease reconnects and resends, and the shell outlives the timeout.
  - During an unloaded thread's block fetch, typed keys don't reach the old thread's shell, and a routed key still switches threads.
  - Archive a thread that's unloaded in one browser tab and live in another. Its shells die in both, and its blocks are gone.
  - Archive the shown thread: its tabs stay with their output and the banner, and no new shell starts.
  - Discard a draft with a Warp shell: the shell dies after the 5 s undo, and another browser tab on the same draft keeps its own. Undo within 5 s keeps the same pid. A reload during the undo closes it at startup.
  - A stage 1 Warp bundle with the new daemon: an archived thread's panes still show the exit.
  - Two browser tabs on one thread: separate shells.
- **Measurements:** switch time to a live and to an unloaded thread, wasm memory and renderer memory per live set, and main-thread load with hidden live sets flooding.

## Risks

- **Code that assumes every live pane group is in `self.tabs`.** The research and review found the exit, focus, notification and session cases. Step 2 also found the file upload handlers, which would panic on a hidden set's event, and Settings, which is one pane per window and couldn't be opened while its pane sat in a hidden thread.
- **Freeing an unloaded set.** After the explicit disconnect and detach, the views still have to be freed. Wasm linear memory never shrinks, so unloading caps growth and leaves the peak. Step 4 found and fixed a leak in Warp's terminal lifecycle (see "Results").
- **Runtime restore runs code written for startup.** It may carry startup-only state.
- **Hidden live sets keep parsing.** Five busy hidden threads cost what five busy hidden tabs cost today. A full-speed flood in one keeps the main thread 97% busy (stage 1 measurements).
- **Upstream rebases.** `view.rs` changes often upstream. Keeping the work in `tab_sets.rs` and small hooks limits conflicts. The base is a single imported commit (`c75f182`), so local history can't show churn.
- **The T3 Connect branch** on the other machine also changes `t3-host.html`, `warpFrameHost.ts` and maybe `server.js`. Expect merge conflicts there.

## Security

- **The daemon token stays on T3's server in every new flow.** `/lease` and `/control` are daemon paths T3's server connects to, and only `/lease` has a browser route.
- **A page can lease any pane id it knows** and keep that shell alive. Pages can already take over panes by id, so this stays within today's trust boundary.
- **The draft route can only close this page's shells of a thread the server doesn't know,** and it checks the id against the `ThreadId` schema. A page can already end any shell whose pane id it knows, so this stays within today's trust boundary.
- **Other pages on the same site can't use the session cookie.** The cookie is `SameSite=Lax` (`t3code/apps/server/src/auth/http.ts:210`), so a browser attaches it to requests from a sibling subdomain or another port. Every Warp route and socket authenticates through `authenticateMediaRequest` (`auth/http.ts:168`), which falls through to the cookie check unless the request carries a `wsTicket` (`auth/EnvironmentAuth.ts:1582`). That check refuses a cookie whose `Origin` is anything but this server's host, `X-Forwarded-Host`, a same-origin `Sec-Fetch-Site` or a trusted app origin (`auth/EnvironmentAuth.ts:782-801`, `:876`). The trusted origins are the desktop app's `t3code://app` and `t3code-dev://app` (`t3code/apps/server/src/httpCors.ts:13`), the dev server and `T3CODE_DEV_ALLOWED_ORIGINS` (`:860`), and CodeLaunch sets neither of the last two. Browsers send `Origin` on every POST, PUT and WebSocket upgrade, so those all get 401.
  - A request with no `Origin` passes, as T3's own same-origin GETs and non-browser clients send none. From another page that's a no-cors GET (`<script>`, `<img>`, `<link>`) or a navigation (a link, `window.open` or a GET form), and a navigation carries the cookie even from another site. Neither does harm:
    - The browser hides a subresource's response, and Warp's JSON and host page responses send `nosniff`, so they never run as a script or style.
    - A navigation only shows the user their own data. The host page replaces any `#pty_url=` hash with its own (`panelwarp/media/t3-host.html:97`), sends `cross-origin-opener-policy: same-origin` and can't be framed (`frame-ancestors 'self'`, `WarpHttp.ts:54`).
    - No Warp GET changes state beyond pruning old layouts and block files older than 30 days (`WarpBlocks.ts:130`).
  - A page can't add `X-Forwarded-Host` either. Custom headers need a CORS preflight, and T3's CORS answer allows no credentials outside dev (`t3code/apps/server/src/http.ts:283`). This holds only while nothing in front of T3 answers preflights with credentials. Cloudflare Access can answer them itself when CORS is set up on its app, and CodeLaunch's Access setup leaves CORS off (`CodeLaunch/SETUP.md:531`). Keep it off.
  - `WarpOrigin.test.ts` and the bench's "another origin cannot use the session cookie" check cover every route and socket.
- **Optional hardening:**
  - The PTY proxy forwards every param except `token`, `wsTicket` and `dpop` (`WarpHttp.ts:19`). An allow-list would be tighter.

## Out of scope

- Sharing Warp tabs between browser tabs or devices.
- A project mode. The key is opaque, so T3 can post a project key later.
- Restore across browser tabs. The existing "Restore Warp tabs" menu stays as it is. It's still the way back when `sessionStorage` is gone, like after a browser restart without session restore.
- A cap on shells. Each detached shell holds at most 2 MiB of pending output plus the recorder's buffers (`server.js:64`, `panelwarp/shellRecorder.js:24-30`). The daemon logs its shell count, and a soft cap can come after measuring.
- Cutting the parse cost of hidden output.
- Cmd+Shift+T in a plain browser tab, where Chrome keeps it. Users can rebind Warp's shortcut.

## Changes from review

An independent review checked the plan three times, plus a final check that approved it.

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

### After the second review

The user asked to fix the last two:
- **Replacement tab.** Shells closed by `closeThread` exit with a thread reason, and the shown set keeps them as dead tabs (see "Shells closed with their thread").
- **Discarded drafts.** The T3 page closes a draft's shells when the undo ends or the draft goes some other way, and a draft with Warp shells isn't silently replaced (see "Drafts").

### Third review

The review checked those two fixes. Fixed:

- A draft kept for its Warp shells had no sidebar row when empty, and the store's save dropped it on reload, so its shells leaked. The sidebar filters and the save filter now keep drafts in the page's list too, and a startup sweep closes listed drafts that are gone. The sweep replaces the pending list.
- `{"exited": code, "reason": "thread"}` fails to parse in older Warp builds, which then freeze the pane. The daemon sends a separate `"thread_closed"` message first.
- The store watcher runs inside `clearDraftThread`, so discard marks the draft pending before that call. A draft leaves the list only after a 2xx.
- Warp needed more detail:
  - a pane group event with the pane id;
  - the undo-stack check first;
  - pruning the parked set after the swap;
  - a tab dead only when all its panes are;
  - hidden sets closing panes one by one.
- Dead tabs come back with fresh shells after a reload. Decision 6 now says "until the page reloads".
- Discarding a draft in one browser tab killed its shells in another. Shells carry a page tag, and the draft route closes only this page's shells.
- The draft route closes only on not found, never on a read error, and checks the id.
- An exit sent while a page's socket was down was lost, leaving a frozen pane. The daemon replays ended sessions' exits on reattach for 5 minutes.

A follow-up check confirmed the fixes and found:
- Failed closes retried only at startup, while pages stay open for days. They now retry every 5 minutes too.
- The Duplicate tab gap lasted until the copy's Warp starts, possibly its whole life. The T3 client now checks the tab's Web Lock.
- The page id needed checking against the tab id pattern.

Accepted:
- Dead tabs coming back after a reload.
- Another browser tab's save dropping a draft, after which the sweep closes its shells. The check suggested a marker on the draft session, but the other tab's save drops drafts it never loaded, marker or not.
- "Restore Warp tabs" leaving the restored drafts out of the page's list.
