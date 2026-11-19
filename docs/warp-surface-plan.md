# Warp surface in T3 Code: PoC plan

Plan from Nov 13, 2026, for branch `warp-surface`. Stage 1 was built on Nov 14; see "Stage 1 results" for what changed from this plan. It draws on the research in [measurements.md](measurements.md), [t3code-surfaces.md](t3code-surfaces.md), [panelwarp-host-contract.md](panelwarp-host-contract.md), [per-thread-tabs.md](per-thread-tabs.md) and [server-state.md](server-state.md). Those were checked again against the T3 Code v0.1.9 source in `t3code/` and the current `panelwarp/` and `warp/`, and an independent review checked this plan's main claims against the code, including the vendored Effect source in `t3code/.repos/effect`.

## Goal

Pressing W in T3 Code's "Open a surface" launcher, or picking "Warp" from the "+" menu, opens Warp in the right panel. It runs the user's shell in the thread's working directory.

1. **Stage 1, local.** T3 Code from source in a browser on this machine (`vp run dev`).
2. **Stage 2, remote.** The same build, reached over T3 Connect through the tunnel hostname.
3. **Evaluate.** Measure both, then decide what comes next: per-thread tab sets, the server-side headless model for panes nobody is watching, or neither.

## Fixed constraints

- One Warp wasm runtime per T3 browser tab, in one iframe that is never unmounted or moved in the DOM. Only an explicit "Reload Warp" replaces it.
- Browser performance comes first. T3's own rules apply too: no repainting animations, and nothing heavy for users who never open Warp.
- Warp's terminal model stays in the browser for the PoC. The stream gets room for sequence numbers later, so a server model can resume from an offset.
- Changes land in this repo's copies of `t3code/`, `warp/` and `panelwarp/`. No upstream PRs.

## How it fits together

```
Browser, one T3 tab
  T3 page (Vite origin in dev, the T3 server's origin when built and over the tunnel)
    right panel: WarpSurface, an empty slot that reports its rect
    document.body: one fixed-position iframe, created on first open
      /api/warp/  T3's host page
        Warp wasm, from /api/warp/bundle/...
          one WebSocket per pane: /api/warp/pty?...
        one WebSocket for settings: /api/warp/settings

T3 server (same origin), every /api/warp/* route authenticated
  /api/warp/         host page          ┐ served by T3 from files on disk
  /api/warp/bundle/* wasm, assets, fonts┘ (.br when the browser accepts it)
  /api/warp/layout/* saved layout per browser tab, JSON files
  /api/warp/settings settings.toml, keybindings.yaml, sent to every open page
  /api/warp/pty      WebSocket proxy with backpressure
                         │ loopback, daemon token added by T3
                         ▼
  panelwarp daemon, detached, started on first use with ensurePtyHost
    shells (node-pty), replay and adoption, 64 KiB frames, pause at 1 MiB behind
```

Everything Warp needs sits under `/api/warp/`. Vite's dev proxy already forwards `/api` with WebSocket support (`t3code/packages/shared/src/devProxy.ts`) and trusts the Vite origin for cookies. T3 Connect forwards every path on the tunnel hostname to the server and keeps the Host header. So the same URLs work in dev, in a built server, and through the tunnel.

## Decisions

### 1. Surface kind

A `warp` singleton surface per thread, letter W. W is free: the launcher letters are B T F D P L M S, and no default keybinding uses a bare `w`. The edits are additive (paths under `t3code/`):

| File | Edit |
| --- | --- |
| `apps/web/src/rightPanelStore.ts` | `"warp"` in `RIGHT_PANEL_KINDS`, the union member, a `case` in `singletonSurface`. Persist version stays 14, the migration keeps unknown kinds |
| `apps/web/src/components/RightPanelTabs.tsx` | Optional `onAddWarp` and `warpAvailable` props, a launcher row and a "+" row (W), reason texts, title and icon cases, props passed to the empty state. The launcher's `data-surface-launcher-keys` picks up W from the row, so the composer will not take the letter |
| `apps/web/src/components/chat/RightPanelSurfaceContent.tsx` | `case "warp"` rendering `WarpSurface` with `threadRef`, `files.workspaceRoot` and `visible`, with no `key` |
| `apps/web/src/components/chat/useRightPanelActions.ts` | `addWarpSurface`, next to `addDeviceSurface` |
| `apps/web/src/components/ChatView.tsx` | Pass `onAddWarp` and `warpAvailable` |
| `apps/web/src/closedViewStore.ts` | `case "warp"` so a closed Warp tab survives a reload in the reopen list |

`PullRequestsPage.tsx` also renders the tab bar. The new props stay optional so it needs no edit.

**Which machine.** The iframe always talks to the server that served the page, the primary environment. A thread on another environment has a `worktreePath` that does not exist there, and the daemon would quietly start in its default folder. So `warpAvailable` needs the thread's environment to be the primary one, and `terminal:operate` on it. On other threads the row shows "Warp runs on the machine serving this page" instead.

### 2. One persistent iframe

T3 already ships the pattern for Electron webviews: a slot (`BrowserSurfaceSlot.tsx`), a lease store with owner symbols (`browserSurfaceStore.ts`), and a host that positions fixed elements over the slot (`ElectronBrowserHost.tsx`, `hostedBrowserWebviewStyle.ts`).

- `warpFrameHost.ts` is a module singleton. It creates the iframe on `document.body` the first time a `WarpSurface` mounts, so a user who never presses W downloads nothing. It keeps the element and its `message` listener on `window` so a dev hot reload does not make a second of either, and it never removes the iframe or changes its `src`.
- `WarpSurface.tsx` renders `<div data-warp-slot>` and copies `BrowserSurfaceSlot`'s measuring: `observeResize`, the panel shell, the sidebar gap, window resize and capture-phase scroll. It writes the iframe's style directly, outside React renders.
- **Panel animation.** The panel animates its width while the content stays at full width and the shell clips it. T3 does not clip its own webviews during that animation, but a fixed iframe would cover the chat, so it gets a `clip-path` from the intersection of the slot and the shell. During the narrow-window sheet's slide-in, `ResizeObserver` sees nothing, so the host follows the rect with `requestAnimationFrame` until it settles.
- **Drag resize.** The iframe moves every frame but its size changes only when the drag ends. The resize hook sets `transition-property: none` on the shell for the drag and clears it after, so the host takes the size when that clears, or on `lostpointercapture` from the handle.
- **Z order.** 30 inline, 47 in sheet mode (the sheet is 46). Dialogs are 50 and menus 130, so popups stay on top.
- **Hiding.** When the Warp tab is not the active surface, the panel is closed, or `BackgroundThreadContext` is set (Settings, Usage): keep the last size, move it offscreen, `visibility: hidden`, `pointer-events: none`. Never `display: none` or 0 by 0, which would shrink every shell. If the iframe had focus, focus goes back to the panel toggle first.
- **Menus.** A click inside the iframe does not reach T3's document, so an open T3 menu may stay open. On the parent window's `blur` with the iframe active, close open layers.
- **Reload Warp.** A wasm panic or out-of-memory in an iframe that never reloads would leave a dead panel. A "Reload Warp" action in the surface's menu removes the iframe, lets its sockets close, then creates a new one. The daemon adopts only detached shells, so the old sockets must be gone first. A page can reconnect a pane before its old socket has closed (more likely through the tunnel), so the daemon now gives a pane's still-attached shell up to 1.5 s to detach before deciding. Another window showing the same pane gets its own shell after that wait (found in step 4's review, built in step 5). The saved layout (decision 11) brings back the tabs and their shells. The old page sends its last settings changes on its own socket at `pagehide` (decision 10). The parent answers every `warp-ready` with the thread, the routed keys and whether the frame is hidden, since a reload inside the frame sends it again.
- **Not configured.** Before creating the iframe, the host sends a `HEAD` to `/api/warp/`. If the server has no Warp bundle or panelwarp folder configured, the slot says so instead of loading.

### 3. Same origin, under `/api/warp/`

Over T3 Connect there is one hostname, so the iframe is same-origin with T3. A sandboxed opaque origin would lose localStorage, which Warp needs.

- Cookie auth covers stage 1 and stage 2, because in both the page comes from the server it talks to. No ticket is needed in the URL. Every `/api/warp/*` request is authenticated, including the page and bundle.
- T3's host page uses `postMessage` with exact origins anyway, and sends `frame-ancestors 'self'`. The hosted app (app.t3.codes) and the desktop app reach environments cross-origin with bearer or DPoP auth, and the same protocol should work there later.
- The cost: Warp's code runs with T3's full authority and shares T3's localStorage quota.
- **Same main thread.** A same-origin iframe shares the T3 page's renderer process and main thread. A Warp flood keeps that thread about 90% busy, so T3's own UI shares what is left. This is measured right after step 2, before the surface is built.

### 4. Two small Warp changes

The host page sets one global before Warp starts, `{ assetBase, storagePrefix }`. Both default to empty, so the standalone page, the VS Code extension and the bench keep working unchanged.

- **Asset base.** host.html imports `/assets/client/wasm/warp.js`, and Warp builds image and fallback font URLs as `origin + "/assets/client/static/..."` in `make_absolute_url` (`warp/crates/warp_util/src/assets.rs`), the only place that builds them. On T3's origin those paths fall into the single-page app's `index.html` fallback, and in dev they never reach the server. T3's page sets `/api/warp/bundle`.
- **Storage prefix.** Only `LocalStoragePreferences` (`warp/crates/warpui_extras/src/user_preferences/local_storage.rs`) touches localStorage, keybindings included. T3's page sets `warp:`, so the host page can replace, list and watch exactly Warp's keys and never touch `t3code:*`.

### 5. PTY host: panelwarp's daemon behind a T3 proxy

T3 starts panelwarp's daemon with `ensurePtyHost` (`panelwarp/ptyHost.js`), loaded with `createRequire` from a configured panelwarp folder, and proxies its WebSockets.

- Shells survive T3 restarts and updates, because the daemon is detached. T3's own terminals die on restart and only their history comes back.
- panelwarp's framing, flow control, replay, adoption and their tests carry over unchanged. Porting into T3's server would need pause, resume and binary output in T3's `PtyAdapter`, and the tests would have to be rewritten for T3's no-wall-clock rules.
- The daemon brings its own node-pty from `panelwarp/node_modules`, so nothing new is native on T3's side.

The T3 side is a `WarpHost` service plus a thin route layer added to `layerMakeRoutes` in `apps/server/src/server.ts`:

- **Lazy and single-flight.** Nothing starts at server launch. The first Warp request starts the daemon, which takes up to 15 s. A restored layout opens every pane at once, and `ensurePtyHost` has no lock, so parallel calls could each spawn a daemon. `WarpHost` keeps one shared in-flight start for all requests.
- **Auth.** `authenticateMediaRequest(AuthTerminalOperateScope)`, the scope T3's terminal requires. The socket also races `sessions.awaitInvalidation`, like `/ws`, so a revoked session closes its shells' sockets. The device hub and preview routes do not do this.
- **Connect before accepting.** Warp never retries a pane whose first connection fails (`warp/app/src/terminal/remote_tty/event_loop.rs`). So the route waits for the daemon and opens the upstream socket before it accepts the browser's, instead of failing fast.
- **Token.** T3 adds the daemon's token to the upstream URL. It never reaches the browser. `wsTicket`, `dpop` and any `token` from the client are stripped.
- **Backpressure.** Effect's socket writer calls `ws.send` and returns, so a plain frame pump would hide a slow browser from the daemon and T3's memory would grow without limit. The upstream is `Socket.makeWebSocket` with `NodeWS.layerWebSocketConstructor`, whose reader stops reading the TCP socket when nothing pulls. The proxy pulls only while the browser socket's `writableLength` (through `toIncomingMessage`, as `ServerBrowserStream.ts` does) is under 1 MiB, and otherwise waits for `drain`. The daemon then sees the backlog and pauses the shell. Text and binary frames keep their types through Effect's reader and writer, which the protocol depends on. DeviceHubProxy's upstream is undici, which cannot pause, so it is not the model here. Its error-swallowing wrapper around the socket constructor stays, as cheap insurance against a socket closed while connecting.
- **Compression off.** T3 negotiates permessage-deflate on every socket, and ws's compression queue and Node's thread pool are shared by the whole process, so a compressed flood would compete with T3's own `/ws`. The Warp route turns it off, as the preview stream does. The env var that turns it on for the tunnel measurement comes with stage 2: with deflate on, frames waiting for zlib sit in ws's own queue, which the socket's `writableLength` does not count, so the pull rule first has to read ws's `bufferedAmount`, which Effect's socket does not expose (found in step 1's review).
- **Shell environment.** The daemon passes its environment to shells. T3's terminal strips `T3CODE_*`, `VITE_*`, `PORT`, `ELECTRON_*` and multiplexer variables. `ensurePtyHost` gets an `env` option so T3 passes the same filtered set (a small panelwarp change). `WARP_*` variables go too: Warp's bootstrap sets its own, and inherited ones name the desktop Warp that started T3.
- **Lifetime.** The daemon exits 5 minutes after its last shell, and a detached shell lives 10 minutes. On Linux under systemd the daemon may die with T3's service. That is out of scope for a macOS PoC.

### 6. Bundle and host page, served by T3

T3 serves `/api/warp/bundle/*` and the host page itself, from a configured bundle folder and `panelwarp/media/t3-host.html`. Proxying the daemon's static server would not work: T3's HTTP client asks the daemon for gzip at most and decodes what it gets, and DeviceHubProxy's pattern drops `content-encoding`, so the 50 MB wasm would go out uncompressed.

- Effect's `HttpStaticServer` already handles the wasm MIME type, ETag and 304. A small branch serves the `.br` copy with `Content-Encoding: br` when the browser accepts brotli, and `X-Decoded-Length` from the raw file's size. T3's compression middleware skips any response that already has a `Content-Encoding`, and compresses the rest (brotli first, then gzip), wasm included.
- The bundle is built from `warp/` with the `release-wasm` profile and `remote_tty`, then `wasm-opt -Os --strip-debug --strip-producers`, then brotli copies of the wasm and fallback fonts. About 50 MB of wasm before brotli. The raw files stay next to the `.br` copies. `panelwarp/scripts/package.sh` deletes the raw wasm, so the build step here does not reuse it as is.
- The host page keeps its Cache Storage copy, so a second load reads no wasm from the network.
- The page and bundle load even after the daemon has exited for being idle. Nothing large is committed or copied into T3's web build.

### 7. T3's host page

A new `panelwarp/media/t3-host.html`. It keeps host.html's generic part (loader, wasm fetch and cache, `startWarp`, the session getters, focus, `warp-send-key`, `warp-storage-update`) and changes the rest:

- It never calls `localStorage.clear()`. host.html does that on every settings snapshot, which on T3's origin would wipe T3's own state. T3's page replaces only the `warp:*` keys.
- It drops the VS Code workarounds: the clipboard and `window.open` overrides, the Cmd+V intercept, the `Notification` override, and the AI, agents, confirm and file hooks only the extension answers. Some of those wait up to 60 s for an answer that would never come. Same-origin clipboard and links work natively.
- **What Warp needs before it starts.** Warp reads `shell=` from the URL to pick its bootstrap, and the first pane must open in the thread's folder.
  - The shell kind and path: T3 writes them into the page when it serves it, from the environment's `$SHELL`. This works from step 2 on.
  - The cwd: the parent sends `warp-thread` as soon as the iframe asks, since it already has the thread.
  - The settings: the page fetches them itself (decision 10). Only these can arrive late. Until the settings route exists, the page starts from the keys it has without waiting. Empty entries would mean "replace with nothing" and wipe them on every load, so the server sends `null` while it has no files.
- It builds `#pty_url=` from `location`: `wss:` on https, the `/api/warp/pty` path, the shell, and `default_cwd`.
- **Keepalive.** Cloudflare closes connections idle for about 100 s, and an idle shell sends nothing. Effect's socket cannot send ping frames. The built `warp.js` calls `new WebSocket(...)` by its global name each time and sets handlers as properties, so the page installs a subclass (`class extends WebSocket`) on `window` before `init()`. It tracks the last message in either direction and sends `{}` on any open socket idle for 20 s. The daemon already ignores it. Needs no Warp or proxy change. Chrome slows timers in a background tab to about once a minute, still under 100 s, and a frozen tab sends nothing, which the sleep measurement covers.
- **Browser defaults.** Warp handles some chords itself but leaves the browser's default action on (`is_browser_shortcut` in `warp/crates/warpui/src/platform/wasm/mod.rs`). In T3 the default for Cmd+[ and Cmd+] is history back and forward, which can switch threads. The page calls `preventDefault` on the ones Warp binds by default: Cmd+[, Cmd+], Cmd+0 to 9, Cmd+-, Cmd+= and Cmd+Shift+= or +. Cmd+L (bound only in Warp's code editor) and Cmd+R (not bound) keep the browser's action, and a reload is survivable with the saved layout. A custom Warp binding on another browser chord is a known limit.
- It checks `event.origin` on every message and posts with T3's exact origin.
- `warp-thread {cwd}` rewrites `default_cwd` inside the hash with `history.replaceState`. [thread-tabs-plan.md](thread-tabs-plan.md) adds the thread's key to the message. Warp rereads the hash for every new pane and every reconnect. Later, for cross-origin clients, `warp-ticket {url}` swaps in a fresh ticket the same way.

### 8. Threads in the PoC

One shared Warp workspace per T3 tab. When the active thread changes, T3 posts `warp-thread` with `worktreePath ?? workspaceRoot`, so new Warp tabs start there. Splits keep their pane's directory and restored tabs keep theirs. [thread-tabs-plan.md](thread-tabs-plan.md) gives each thread its own tabs instead.

Every thread sees every Warp tab. Tab sets per thread are design D in per-thread-tabs.md. That research now puts it at 350 to 500 Rust lines, because the undo-close stack is a global singleton, more tab-indexed state needs clearing on a switch, and parked sets are never saved. It is the first candidate after the evaluation.

### 9. Keys and focus

- A focused iframe gets every key, so all of T3's window-level shortcuts stop while Warp has focus.
- T3 sends the host page a list of chords to route back, built with `effectiveShortcutsForCommand` for a short curated set: right panel toggle and maximize, sidebar toggle, workspace focus next and previous, and reopen closed view. host.html already routes chords (`warp-routed-key`). The parent re-dispatches each as a synthetic `keydown`, and no T3 handler checks `isTrusted`.
- Warp keeps every chord it binds itself (Cmd+K, Cmd+T, Cmd+W, Cmd+D, Cmd+P, Cmd+[ and ], Cmd+Shift+[ and ], and, found in step 4's review, Cmd+B to bookmark a block and Cmd+Shift+T to reopen a closed session). The list sent to the page drops any chord Warp uses. So T3's sidebar toggle (Cmd+B) and reopen closed view (Cmd+Shift+T) are not routed.
- Keys without Cmd or Alt stay in the terminal too (Ctrl counts off a Mac): F6 renames in Midnight Commander, so T3's bare F6 and Shift+F6 focus cycling are not routed, while Cmd+F6 is. On a Mac the default routed list is Cmd+Alt+B (right panel), Cmd+F6 and Cmd+Shift+F6.
- Warp cancels `pointerdown`, which also cancels the browser's focus change, so a click into the frame left the keyboard with T3 (found in step 4). The host page focuses Warp's canvas on a mouse press, which also blurs the parent window, the signal it uses to close its menus.
- A normal Chrome tab never delivers Cmd+T, Cmd+W or Cmd+N to a page, and may keep Cmd+Shift+[ and ] for its own tab switching (checked in step 4). Testing uses an app window or T3's desktop app, where they reach Warp.
- Opening the surface focuses the iframe, and the host page focuses Warp's canvas on window focus.

### 10. Settings and keybindings

Revised Nov 14 before step 6, at the user's direction: editing stays in Warp, the files on the server hold the settings, the work reuses panelwarp's settings code, and T3 itself changes as little as possible. This replaces a T3 settings page, two WebSocket RPCs and a raw `storage.json`.

Editing stays in Warp's own settings, opened from the gear in its tab bar, keybindings included. T3 has no Warp settings page.

**Files on the server hold the settings.** T3 keeps them in its own folder on the environment that serves the page, `<stateDir>/warp/settings/` (`~/.t3/userdata/warp/settings/` for an installed T3, `~/.t3/dev/warp/settings/` in dev), which survives T3 upgrades:

- `settings.toml` and `keybindings.yaml`, in the format of desktop Warp's `~/.warp` files.
- `entries.json`, the stored values that are not settings, like panelwarp's globalState mirror.

The next startup loads these on any browser or device. One copy per T3 install, which is one user on that machine.

**Reused from panelwarp.** panelwarp's settings code already converts between localStorage values and settings.toml (`settings-map.json`, `renderToml`, `applyToml`, `updateToml`), stores keybindings.yaml's text, and watches both files for edits made outside Warp. `settingsFile.js` needs VS Code, so the shared part moves into `panelwarp/settingsStore.js`, which has no VS Code dependency. T3's server loads it from the configured panelwarp folder with `createRequire`, as it does `ptyHost.js`, and the VS Code panel uses the same functions. T3 needs no TOML dependency of its own.

**Separate from `~/.warp`.** Warp's settings and keybindings in T3 are their own, starting from Warp's web defaults. T3 never links them to the user's `~/.warp`, never reads it on its own and never writes it. Desktop Warp keeps settings.toml in memory and rewrites the whole file on its next change, so a write from T3 could be lost or could overwrite the user's own edit. A rewrite from Node also drops comments. The web-only history limits (128 and 512 MB) would cap desktop history, where the default is no limit. And for a remote environment, that machine's `~/.warp` is not the user's desktop config anyway. panelwarp kept its own copy too. Later, T3 offers a one-time copy: "Import from ~/.warp" reads `settings.toml` and `keybindings.yaml` once, with panelwarp's conversion, skips the web-only, `host.ai.*` and `agents.*` keys, and leaves the two copies independent afterwards. `~/.warp` is stable Warp's folder on macOS, and other channels and Linux use other folders (`warp/crates/warp_core/src/paths.rs`). For a remote environment, an upload of the files from the user's own machine fits better than reading that machine's folder.

**localStorage is the browser's working copy.** Warp reads and writes its settings there while it runs.

- **Startup.** The host page opens a WebSocket to `/api/warp/settings` while the wasm downloads. Its first message holds the entries from the files. The page replaces the `warp:*` keys with them, so a stale browser loses to the server, then starts Warp. If they have not arrived after 5 s, or the socket closes first (no route, a 500, an expired session), Warp starts from the cached keys, and the entries are applied as an update when they arrive, removals included, without touching keys Warp has written that the server hasn't saved. A copy after a reconnect is applied the same way. While the folder holds nothing yet, the server answers `null`, the page keeps its cached keys, and it sends them all once, so the first browser to run Warp seeds the files. The shell and cwd never wait on this (decision 7).
- **Changes from Warp.** Warp's writes go to the server 200 ms later, batched, over the same socket. The server writes the files, one save at a time, each file replaced whole with a rename, and sends the changes to every other open socket: other tabs in the same browser, and other browsers. It answers each save with `saved`, and closes the socket if the store fails it. The page keeps a batch until then and sends it again after a reconnect unless Warp has written those keys since, so delivery is at least once, and pushes from the server skip keys the page hasn't seen saved. It also leaves out what the server's limits would refuse (keys over 256 characters, values over 1 MiB), which stays in that browser, and splits batches under 1,000 keys and 4 MiB, so one bad key never closes the socket and loses the rest. The store refuses entries past 2 MiB in total, since every browser holds them all in the localStorage T3 shares.
- **Changes from the files.** An edit to `settings.toml` or `keybindings.yaml` in any editor reaches every open socket the same way. Every load and save reads the files first, so an edit that lands just before one is still sent. If a file can't be read or parsed before the server has ever read it, the socket gets a 500 and the page starts from its cached keys, instead of a copy without settings replacing them. After one good read, a broken file keeps its last good values.
- **Applying.** Each Warp runtime remembers the values it last loaded, and its own writes update that record too, so its changes do not come back as a reload. When a received value differs from the record, the host page writes it silently and calls `warpPanelReloadSettings()`. Comparing with localStorage instead would miss a second tab in the same browser, which shares localStorage and so already holds the new value. Pushes that change nothing for this runtime are skipped, because each reload re-reads every setting. Keybindings are one stored value, so two simultaneous keybinding edits keep the last one.
- **Keys.** The socket carries the `warp:` keys as localStorage holds them. The server accepts only `warp:` keys and strips the prefix for the files, so no client can plant `t3code:*` keys that every browser would then write into T3's own state.

**T3 changes kept small.** The parent page has no part in settings, and there are no RPCs, no contract or `ServerSettings` change and no settings page. T3 gets a `WarpSettings` service and one route next to the other Warp routes in `apps/server/src/warp/`. The socket authenticates like `/api/warp/pty` (`terminal:operate`, raced with session invalidation). A session without `settings:write` gets the entries, but its changes are never sent: they last in that browser until the page reloads or its socket reconnects, and changes from other browsers overwrite them meanwhile.

Known limits, from step 6's reviews: a save into a `settings.toml` with a syntax error is dropped, but the page that made it keeps its value until it reloads, since the store doesn't tell it what it kept. A batch resent after a lost `saved` can revert another browser's change made in between (the last writer wins). On Linux, a settings folder deleted and recreated by another tool within 100 ms can leave the store without a watcher until T3 restarts; this machine is macOS.

**Editing the files in T3 (Nov 16).** Warp's "Open settings file" and a new "Open keybindings file" button on its keyboard shortcuts page open the two files in T3's file surface, editable. T3's editor writes only inside known workspaces, on purpose, and these files are outside every one, so they save through Warp's own route instead of widening that guard:
- `PUT /api/warp/settings/file {name, path, expected, contents}` needs `terminal:operate` and `settings:write`. It takes only the two file names, and `path` must be the server's own file, so no client path is ever written. It writes through the settings store's queue, so every open Warp applies the change at once.
- It refuses TOML that doesn't parse (422, shown in the editor) and refuses a save when the file isn't `expected` (409), the text the editor showed before the edit. So an old copy can't silently undo a change made in Warp, in another tab or on disk. The editor keeps the user's text, pauses autosave and offers "Discard my edits" or "Save mine over it".
- The host page reports the server's two paths with `warp-ready`, and only those exact paths are editable, only in the environment serving the page. Before Warp loads in the tab, the files show read-only with "Open Warp in this tab to edit this file."
- The host page posts `warp-settings-changed` when the settings socket reports a change or confirms a save, and T3 re-reads the open files, also when a file is opened again. A file without unsaved edits shows the change.
- Accepted limits: a change made in Warp still rewrites settings.toml without comments, valid half-typed TOML applies live while typing, and comment-only edits don't reach other tabs until their next save.
- Checked by `surface.mjs settings-file`.

Later: the one-time import from `~/.warp`, and deciding what the VS Code panel settings (`host.keys_to_host`, `host.memory_warning_gb`, history sync) mean in T3 or hiding them.

### 11. Saved layout, so a reload keeps its shells

A page reload starts a new Warp runtime. Its panes adopt their running shells only if it restores the same pane ids, which come from the saved layout. Without it, the tabs come back empty and the old shells die 10 minutes later.

- Warp saves the layout every 2 s when it changes (`warp-save-session`) and reads it once at startup (`warpPanelSession`).
- The host page itself calls `GET` and `PUT /api/warp/layout/<tabId>`, cookie-authenticated like the other Warp routes, and Warp starts only after the `GET`. A missing layout, or a server without the route yet, means a fresh start. No parent plumbing and no contract change. T3's server keeps one JSON file per tab id in `<stateDir>/warp/layouts/` and prunes files untouched for 30 days, on first use and on each listing. As built: ids match `[a-z0-9_-]{8,64}` (lowercase, so ids differing in case never share a file on a case-insensitive disk), layouts are at most 4 MiB and must parse as JSON, files are replaced with a rename, symlinks are never followed, and `GET /api/warp/layout/` lists `{ tabId, updatedAt }` newest first.
- **Tab id.** The host page keeps it in `sessionStorage`, which survives a reload and differs between tabs. A laptop tab and a remote browser on the same environment, the normal stage 2 case, then never share pane ids.
- **Duplicated tabs.** A duplicated browser tab copies `sessionStorage`. The host page holds a Web Lock named `warp-tab:<id>` for its whole life. A reload or "Reload Warp" gets the lock, because the old document released it, so it waits up to 1.5 s. A duplicate cannot get it while the original lives, so it takes a new id and starts fresh. Web Locks exist only on https and localhost: on a plain-HTTP origin (a LAN address) the page skips the lock, so a reload still keeps its shells but a duplicated tab shares the original's layout, and the restore menu also lists layouts of tabs open in the same browser.
- **Failures keep the layout.** Only a 404 means a fresh start under the tab's id. A layout that can't be read (the server restarting, a tunnel error) is tried again, then left under its id for "Restore Warp tabs" while the page starts fresh under a new one, since Warp's first save would replace it. A save that fails on a network error, a 5xx, 401, 408 or 429 is retried with backoff until it lands, because Warp never resends an unchanged layout. Other errors would fail again, so that save is dropped.
- **New tabs** start fresh. The server cannot tell whether an idle tab is still open, since a tab saves only on change, so it never hands a layout to another tab on its own. "Restore Warp tabs from <time>" entries in the Warp tab's right-click menu list the 5 newest saved layouts, without the ones held by tabs in this browser (`navigator.locks.query()`). Picking one sets the host page's tab id in `sessionStorage` and reloads the frame, so Warp starts on that layout and takes over its shells. The layout it leaves stays saved and shows in the list. Chrome likely brings back a tab's `sessionStorage` when a closed tab or session is restored, which would cover most cases without the menu.
- **Limit for stage 2.** Locks cover one browser, so the menu also lists layouts that are live in another browser on the same environment (a laptop and a remote browser). Restoring one gives two pages the same tab id: the restoring page's panes get new shells after the daemon's wait, and the two pages overwrite each other's layout. The fix is to copy on restore (the page loads the layout under its own id and the server drops the source) or to leave out layouts whose panes are attached, which WarpHost can ask the daemon (found in step 5's review).
- Saved blocks, the history shown in restored tabs, come after the PoC.

### 12. Hidden Warp and its frames

Warp draws only when something changes, so an idle hidden Warp costs nothing. A shell flooding in a hidden iframe is another matter: Warp does not watch its own visibility, the measurements found the same 91% main-thread load whether its pane showed or not, and Chrome is known to throttle hidden cross-origin frames, which this is not. This is measured right after step 2. If hidden frames keep drawing, the fix is a small host hook that stops Warp's frame loop while the iframe is hidden.

Step 3 found that a hidden Warp keeps drawing. Warp builds and draws each frame inside a `requestAnimationFrame` callback (winit's `RedrawRequested`, `redraw_window` in `crates/warpui/src/windowing/winit/event_loop/mod.rs`), and the built `warp.js` calls `window.requestAnimationFrame` by name. So the hook needs no Rust change. The parent posts `warp-visibility {hidden}` whenever it hides or shows the frame. While hidden, the host page's `requestAnimationFrame` holds callbacks instead of scheduling them, and it schedules them all when shown, so Warp draws once with its latest state. Output keeps being parsed while hidden, so the shell is never paused by the hook and nothing is lost.

Measured in step 4 with `bench/embed.mjs`, same machine as step 3, two runs:

| Hidden Warp | Main thread, frames run | Main thread, frames held | WebGL draws per s, held |
| --- | --- | --- | --- |
| Idle | 3–4% | 0.5% | 0 |
| 50 KB/s | 10–12% | 2–4% | 0 |
| Full-speed flood | 97% | 97% | 0 |

- A full-speed flood still keeps the main thread 97% busy, because Warp parses everything the proxy delivers. Only pausing the socket reads while hidden would cut that.
- T3 stays responsive through it. Typing in the composer takes 8 / 13 / 33 ms from key to frame (median, 95th, max). A thread switch takes 183 / 217 ms, against 151–162 / 182–194 ms with no Warp.
- Nothing piles up while frames are held. The renderer reached 944–963 MB during the hidden flood, the same as with frames running (956–980 MB), and settled at about 620 MB.
- Shown again mid-flood, Warp's first draw comes 23 ms later.

### 13. Terminal only

Warp in T3 is purely a terminal: blocks, keyboard shortcuts and keybindings, the input editor with multi-line editing and completions, settings, and Warpify in subshells and over SSH. No AI, no Agent view or agents panel, no accounts, sign-in, Drive or sharing, no file viewer, code editor or git diff, no side panels, and no project explorer or folder tree. Like panelwarp, it has no account at all.

**Off at runtime, not compiled out.** All of these are compiled into today's wasm build, and the panelwarp patches only hide some of them. Compiling them out is not realistic: `app/src/ai` alone is 220k lines outside tests, `terminal/view.rs` mentions agents 1,724 times, and `UserWorkspaces` has 1,528 references. Many of the singletons involved must stay registered, because code that reads a missing one panics at runtime. Every such edit would also conflict with the next upstream Warp pull. So the PoC turns them off and hides their entry points behind a new cargo feature, `terminal_only`. It implies `remote_tty`, and T3's bundle builds with both. Gating on `remote_tty` alone would also strip the VS Code panel's AI. The gates use `cfg!(feature = "terminal_only")`, a compile-time constant, so the optimizer can drop code that only a gated branch reaches. That may shrink the wasm a little without deleting any code.

Stage 1 work (about 20 files and 250 to 400 lines of small gates):

- **No sign-in request (step 2).** A fresh wasm start begins in `WebImport` and asks Warp's server for the user by session cookie (`warp/app/src/auth/web_handoff.rs`, `auth/auth_manager.rs`). The workspace is built only after that fails (`warp/app/src/root_view.rs`). Under `terminal_only` the root view builds the workspace directly, the way its logged-in branch does, without emitting `SkippedLogin` while it is still being built (its other listeners are AI and onboarding). No browser running T3's Warp contacts Warp's servers, and the telemetry loops never start. The stored-token path stays untouched, though in T3 nothing ever stores a Warp user. This request sits in every load number, so it goes in with the feature's skeleton in step 2, before the step 3 measurement.
- **AI off.** AI is already off at runtime here: `is_any_ai_enabled` is false and the Agent view reports itself unavailable. The three host AI checks in `warp/app/src/settings/ai.rs` return false too: `#` command search, Next Command (which today fires a host request after every failed command) and prompt suggestions. The AI settings page and the input menu's AI item go, and hidden settings pages fall back to Appearance instead of the AI page (`warp/app/src/settings_view/mod.rs`).
- **No side panels.** T3 has its own git diff and file surfaces, so Warp in T3 has no left or right panel. Under `terminal_only`, `HeaderToolbarItemKind::is_supported` is false for every header item: the tabs panel, Agents, agent management, code review and the notifications mailbox (`workspace/header_toolbar_item.rs`). The left panel holds only the agent conversations panel under `remote_tty` (`workspace/view/left_panel.rs`), which polls the host every 4 s. Its toggles and the "Open Left Panel" binding are gated, so it never opens and its fallback to that panel never runs. Vertical tabs, on by default under `remote_tty` (`workspace/tab_settings.rs`), draw the tab list as a left panel, so `terminal_only` defaults to the horizontal tab bar and hides that setting. That also fits T3's narrow panel. The right panel holds only code review, which needs `local_fs` and so is already absent on the web. Its toggle binding is gated too. The prompt's git chips stay, since they are part of the prompt.
- **Agents off.** The CLI agent footer, notifications and env injection are off. Corrected in step 7: the bootstraps export `TERM_PROGRAM` only inside the SSH wrapper, and local shells get it from the injected variables (`cli_agent_env_vars` in `terminal/remote_tty/event_loop.rs`), so `terminal_only` keeps `TERM_PROGRAM` and drops only `WARP_CLIENT_VERSION` and the CLI agent protocol variable, which only agent plugins read.
- **Warpify kept.** The subshell Warpify prompt is drawn inside the agent footer (`terminal/view/use_agent_footer/warpify_footer.rs`), which `should_render_use_agent_footer` shows for an active Warpify before any AI check. The footer stays, with its "Use agent" button hidden, and the CLI agent footer is turned off in the branch after that early return, not by skipping the footer view. SSH Warpify uses the bootstrap's ssh wrapper and depends on none of this.
- **Flags.** A `terminal_only` list in `warp/app/src/features.rs` turns off only flags that are themselves entry points: global search, palette file search, create project, Get Started, the tab bar avatar (the plain settings gear takes its place), MCP server and agent tips. The agent mode and agent view flags stay on. Turning them off would not remove agents. It would move 51 and 220 checks, many in terminal input, blocks and the workspace, onto the branches Warp ran before the Agent view shipped, which no current Warp build runs. The default build's inline history menu even declares `agent_view` as a dependency (`app/Cargo.toml`). With AI off, the agent branches already do nothing, so turning the flags off would save little and put the terminal on untested code. The project explorer and global search are already left out on wasm by `local_fs`.
- **Agent allowlist.** The agent command allowlist and denylist compile to 0.85 MB of regexes at startup (measured), and the execution profiles model reads them straight from the `cloud_object_models` crate. That crate gets its own `terminal_only` feature, which the app's turns on, and its existing test-only branch that leaves the lists empty becomes `any(test, feature = "terminal_only")`. Only agents read the lists.
- **Dead UI.** The block menu's "Share...", the reauth banner, "Save as workflow" and upgrade prompts are hidden. The file tree and global search views are no longer built and dropped on every tab switch. AI, project explorer and global search bindings join the hidden embedded bindings.

**As built in step 7.** Every gate above landed, plus what the reviews found missing:
- the changelog check and the free-model list fetch
- the settings sidebar's "Open settings file", which opened a code editor tab because T3's host page doesn't take it. It came back on Nov 16, shown when the host page defines its hook, and opens the file in T3's file surface (decision 10)
- the resource center binding, which appears once the tab bar avatar is off
- the tab bar's toolbar editor
- the palette toggles of the AI, agent, code review and Drive settings pages, which have no names, so the hidden-bindings list couldn't catch them
- Keyboard shortcuts rows for code review, the code editor, notebooks, the file tree and diffs, hidden by name prefix

Vertical tabs go in the `terminal_only` flag list rather than changing the setting's default, so a stored `appearance.vertical_tabs.enabled = true` can't remove the tab list.

The settings sidebar is Appearance, Features, Keyboard shortcuts, Warpify, Privacy and About. Warpify is offered for a bare shell name (`bash`, not `bash --norc`), as upstream does. External File Search, which inserts paths, launch configurations and the Vim keybindings prompt stay.

The wasm went from 52.91 to 52.66 MB (0.26 MB less) and from 11.72 to 11.66 MB with brotli, well under the 1 MB guessed below: most gated code is still reachable from paths that stay. In the targeted native tests, `remote_tty` and `terminal_only` fail the same 18 tests, which expect AI on, and the default build fails 3 teams-page tests. None of these failures come from step 7. The terminal test helper now registers `HostAiSettings` under `remote_tty`.

Any wasm this saves comes from the constant gates, measured in step 7. It should take about 1 MB off a fresh page, may take up to 200 ms off load if the sign-in request sits in the startup path (unverified), and stops the host requests and polling. Idle tab memory and flood rates should not move.

Later, after the evaluation:

- **Not building hidden views.** The opt-in lazy element trees from measurements.md took a fresh page from 30.3 to 24.3 MB and a tab from 2.8 to 2.1 MB in a scratch build, and cover AI and other views without touching them. The hazard found then, agent blocks locking the model during layout, does not arise with the Agent view off. The allocation probe prices it first.
- **Compiling out leaves**, chosen from a size profile of the wasm: the host AI path, the agents panel, the AI and account settings pages, the cloud agent views, and the code editor, file tree and global search under `local_fs`. An estimated 1 to 4 MB of wasm over one to three weeks, unverified until the profile runs.

**File links.** Stage 1 left paths in output unclickable, since T3's page had none of the host hooks. Built after stage 1 (Nov 16): Cmd+click on a path opens it in T3's file surface.
- `POST /api/warp/resolve-paths` (`terminal:operate`, 5 MiB body) stats the candidates under the mouse on the environment, ported from `panelwarp/filePaths.js` with its limits: 512 paths of 4,096 characters, an absolute `cwd`, `~` to home. Paths T3 refuses to read and network paths answer null. The host page dedupes, drops what the route would refuse, aborts a superseded scan and gives up after 5 s.
- Cmd+click posts `warp-open-file` to the parent, which maps the path into the thread's workspace and calls `openFile(ref, path, line)`. Workspace files open editable at their line, files elsewhere open read-only, folders open in the folder view, and "Reveal in Explorer" opens the folder holding the path. T3 takes no column. Opening a file switches the panel away from Warp, which keeps running.
- The claim that this needed no Rust change was wrong for remote sessions. Under `remote_tty` every session counts as remote, so a Warpified SSH or container session's paths were checked on T3's machine, and files that also exist there (`/etc/hosts`, `~/.zshrc`) linked to the wrong machine's copy. Warp now gives a block no file links when its host differs from the pane's first shell. Plain `ssh` without Warpify still links local files, as in desktop Warp. That change also went upstream as its own panelwarp PR.
- Checked by `surface.mjs links`.

### 14. Not in the PoC

T3's "hit every surface" list, entry by entry:

- **Entry points.** The launcher and the "+" menu only. A command palette entry and a keybinding come later.
- **Clients.** Web only. The desktop app's CSP already allows a same-scheme iframe and wasm, so it likely works, checked once after stage 1. Mobile has no right panel surfaces. The hosted app (app.t3.codes) reaches environments cross-origin, which the protocol leaves room for: `postMessage` with origin checks, and a ticket the page can refresh in the hash.
- **Agents.** No MCP tools for Warp.
- **Connection modes.** Local and the tunnel, with the page served by the environment. Threads on other environments are gated off (decision 1).
- **Docs.** No user docs until it ships.
- Also later: opening file links in T3's file surface (decision 13), theme sync (T3 exposes `useTheme` and `terminalThemeFromApp`), saved blocks, command history, notifications. AI, agents and accounts never come back.

## Stage 1: local

Toolchain (set up Nov 13):

- Node comes from fnm. `.nvmrc` at the repo root says `26.12.1`, the exact version T3's `engines` field pins.
- `vp` (Vite+) was installed with `curl -fsSL https://vite.plus | bash` and `VP_NODE_MANAGER=no`, so fnm keeps managing Node. vp adds pnpm 12.14.0. `~/.zshrc` sources `~/.config/vite-plus/env` after fnm and `compinit`, which its tab completion needs. Its own Node shim sits last on `PATH`, so fnm's Node wins.
- cargo and rustc come from Homebrew's rustup (`/opt/homebrew/opt/rustup/bin`) and `wasm-bindgen` from `~/.cargo/bin`, both on `PATH` from `~/.zshrc`.
- `vp i` ran in `t3code/`. Its `prepare` step pointed this whole repo's git hooks at `t3code/.vite-hooks`, whose pre-commit formats every staged file, including docs, `panelwarp/` and `bench/`. `vp hooks disable` in `t3code/` turned them off and recorded `vp.hooks.disabled` in the local git config, so a later `vp i` does not install them again.
- Before committing T3 changes, run its checks by hand from `t3code/`: `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=diff.relative GIT_CONFIG_VALUE_0=true vp run check:changed`. Without `diff.relative`, git prints paths from this repo's root, and the script, which matches `apps/...`, checks none of T3's files. Confirm the file count it prints, or run the typecheck, lint and tests directly.
- `panelwarp/node_modules` is already installed.
- Dev state goes to `~/.t3/dev`, seeded read-only from the real database. Never point a server at `~/.t3/userdata`, and never set `VITE_HTTP_URL` or `VITE_WS_URL`.

Steps, each committed when its check passes:

1. **Server routes.** `WarpHost`, `/api/warp/pty`, the bundle and host page routes, the filtered env, the auth and invalidation race. Tests, following T3's rules: the auth guard, query stripping, and the proxy's pull rule, with fakes and no wall clock. **Check:** a Node client opens `/api/warp/pty`, runs `yes` without reading, and T3's memory stays flat while the shell pauses. Restarting the dev server leaves the shell running and a reconnect gets it back.
2. **Warp changes and host page.** The `{ assetBase, storagePrefix }` global, the `terminal_only` feature with the sign-in skip (decision 13), a release bundle built with `remote_tty,terminal_only`, `t3-host.html`. **Check:** the page loads alone at `/api/warp/` on the dev origin, reaches a prompt, and its first frame and prompt times are close to the standalone page's. Only `warp:` keys appear in localStorage, and nothing in the network panel goes to Warp's servers.
3. **Embedding check.** A throwaway iframe of `/api/warp/` dropped into the dev T3 page, not committed. **Check and record:** typing in T3's composer and switching threads while Warp floods, and main-thread and GPU time while the flooding iframe is hidden (decision 12). If either is bad, stop and rethink before building the surface.
4. **Surface.** The kind, the gate, the slot, the frame host, W in both lists, thread cwd, focus, key routing, "Reload Warp", and the hidden-frame hook from decision 12. **Check:** items 1 to 6 and 8 of the stage 1 list below.
5. **Saved layout.** Before settings, because every full reload while building leaves shells orphaned for 10 minutes. **Check:** items 7 and 9 below, two tabs keep separate layouts, a duplicated tab starts fresh, and "Restore Warp tabs" brings back a closed tab's shells within 10 minutes.
6. **Settings.** panelwarp's `settingsStore.js`, the `WarpSettings` service and its socket route, startup and change sync, file watching. Tests: the store's persistence, conversion and watching in panelwarp, and on T3's side `warp:` key validation, auth on the route, and the write scope that takes the place of the guarded RPC's permission tests. **Check:** item 10 below, and T3's own `t3code:*` keys are untouched.
7. **Terminal only.** The rest of decision 13, and the bundle rebuilt with it. **Check:** wasm check builds with and without the feature, so panelwarp's build is unchanged. Targeted Warp tests for settings, warpify, link detection and keybindings. `bench/run.mjs check`, `smoke`, `load`, `switch` and `churn` and the wasm's size, against the previous bundle. Item 11 below.

Stage 1 is done when, in an app window on this machine:

1. W opens Warp in the thread's directory, typing works, and Ctrl-C stops `yes` at once.
2. On a thread from another environment, the Warp row is disabled with its reason.
3. Switching surfaces, closing and reopening the panel, maximize, narrow-window sheet and drag resize never reload Warp or flash it over the chat.
4. Switching threads keeps Warp's tabs, and a new tab starts in the new thread's directory.
5. Settings and Usage hide it. Popups draw above it, and clicking into Warp closes an open T3 menu.
6. Routed chords reach T3, Warp keeps its own, and Cmd+[ in Warp does not navigate T3.
7. "Reload Warp" brings Warp back with its shells.
8. Restarting T3's dev server leaves the shells running, and the panes reconnect.
9. A page reload brings back the tabs with their shells still running.
10. A setting or keybinding changed in Warp's settings lands in `settings.toml` or `keybindings.yaml` in T3's Warp settings folder within a second, and a second tab in the same browser and a second browser both pick it up without a reload. An edit to `settings.toml` on disk reaches a running Warp. A fresh browser starts from the files.
11. Warp is only a terminal. Typing, Shift-Enter multi-line editing, Tab completions, history autosuggestions and Ctrl-R work. Warpify works in a `bash` inside zsh (no "Use agent" button) and over `ssh`. `#` types a literal `#`. A failed command makes no host call. The command palette, settings sidebar, keyboard shortcuts page and block menu show no AI, agent, Drive, sharing or file items. Tabs sit in a horizontal bar, the header has no panel buttons, no binding opens a side panel, and the gear opens Warp's settings. Running `claude` in a pane shows no agent footer. Nothing in the network panel goes to Warp's servers.

Measurements, with `bench/` pointed at the T3 page where it can be:

- Load to a usable prompt, cold and warm, against the standalone page.
- Flood rate through the proxy, and T3's server memory during a flood.
- Key to frame in Warp while a hidden Warp tab floods.
- T3's own responsiveness while Warp floods: typing in the composer and switching threads.
- Main-thread time while the iframe is hidden and its shell floods.
- Renderer memory with Warp open, against T3 alone.

### Step 3 results

Nov 13, 2026, `node bench/embed.mjs` on the machine in [measurements.md](measurements.md) (Apple M4 Pro, Chrome 157), with the step 2 bundle in a 640 px iframe on the dev T3 page. Two runs agreed within 20 ms; these are the second, which also counted WebGL draws.

| T3's page | Key to frame, median / 95th / max | Thread switch, median / max |
| --- | --- | --- |
| No Warp | 16 / 23 / 54 ms | 148 / 192 ms |
| Warp idle, visible | 15 / 23 / 44 ms | 174 / 193 ms |
| Warp flooding, visible | 9 / 18 / 36 ms | 178 / 221 ms |
| Warp flooding, hidden | 8 / 13 / 40 ms | 184 / 215 ms |

| Warp's iframe | Main thread busy | Renderer CPU | GPU process CPU | WebGL draws per s |
| --- | --- | --- | --- | --- |
| Idle, visible / hidden | 5% / 4% | 14% / 7% | 6% / 4% | 0 / 0 |
| Flooding, visible / hidden | 97% / 97% | 108% / 103% | 9% / 4% | 1,289 / 1,382 |
| 50 KB/s, visible / hidden | 13% / 13% | 21% / 16% | 14% / 7% | 561 / 566 |
| Hidden, after the flood | 4% | 7% | 4% | 70 |

- Typing in the composer stays at one or two frames while Warp floods. A thread switch already holds one frame of about 160 ms without Warp. The visible iframe adds about 20 ms to the median switch, idle or flooding.
- Hidden the way decision 2 hides it, Warp keeps drawing: the iframe still gets 120 animation frames a second and issues as many WebGL draws as when shown. Only the GPU process rests, because the frame is not composited. The main thread is as busy as with Warp shown, 97% during a flood, and back to idle once output stops.
- The renderer reached 944 MB during the hidden flood against 664 MB visible, and settled at 604 MB.

### Stage 1 results

Nov 14, 2026, same machine as step 3 (Apple M4 Pro, Chrome 157). Final bundle: `release-wasm` with `remote_tty,terminal_only`, 52.66 MB of wasm, 11.66 MB with brotli. Dev T3 runs on `~/.t3/dev`, with the PTY daemon started with an empty zsh config. The commands are in `bench/README.md`.

**Done-when list**

| # | Result | How it was checked |
| --- | --- | --- |
| 1 | Pass | `surface.mjs surface`. W in the launcher opens Warp, and `pwd` in its shell matches the thread's folder. Ctrl-C after 1.5 s of `yes` reaches the next prompt in 0.5–0.7 s through Warp, which first draws what it already has. A Node client draining 5.1 MB gets it in 44 ms (`pty.mjs flood`) |
| 2 | Unit test only | `warpSurface.logic.test.ts`. The dev database links no second environment, so the row is on the by-hand list |
| 3 | Pass | `surface`. Switching surfaces, closing and reopening the panel, maximize, the narrow-window sheet (z 47) and drag resize all keep the same iframe and page. With panel animations at 250 ms, Warp never drew outside the panel in 1,410–1,445 frames |
| 4 | Pass | `surface`. A thread switch keeps both shells, and a new tab's shell starts in the new thread's folder |
| 5 | Pass | `surface`. Settings and Usage hide Warp, the "+" menu draws above it, and a real click into Warp closes the menu (decision 9's focus fix) |
| 6 | Pass | `surface`. Cmd+Alt+B reaches T3 and closes the panel, and Cmd+T opens a Warp tab. Cmd+[ in Warp doesn't navigate, while a control press with T3 focused does. Cmd+T and Cmd+W in an app window are on the by-hand list |
| 7 | Pass | `surface.mjs layout`. Reload Warp takes over 2 of 2 shells |
| 8 | Pass | `surface.mjs restart`, with a server-only restart. The shell lives, and the pane reconnects to the same pid. A restart of all of `vp run dev` also restarts Vite, whose client reloads the page, and item 9 covers that |
| 9 | Pass | `layout`. A page reload takes over 2 of 2 shells, and the focused pane has the same pid. A second browser tab and a duplicated tab start fresh, and "Restore Warp tabs" brings back a closed tab's shell |
| 10 | Pass | `surface.mjs settings`. A zoom change made with Cmd+= in Warp reaches settings.toml in about 200 ms. Another tab and another browser re-read it without a reload, and the tab that made it doesn't. A keybinding written as Warp writes it reaches keybindings.yaml and the other browser. An edit on disk reaches running Warps, and a fresh browser gets the files before Warp starts. A keybinding changed on Warp's own shortcuts page is on the by-hand list |
| 11 | Pass, except ssh and `claude` | `terminal.mjs`: a literal `#`, no host call after a failed command, Shift-Enter, Tab completion, autosuggestions, Ctrl-R, and nothing off the dev origin. Its screenshots, looked at: palette searches for agent, code, notebook, file, drive and AI; the settings sidebar (Appearance, Features, Keyboard shortcuts, Warpify, Privacy, About) and its searches; Warpify in a bash subshell with no "Use agent"; a block menu with no Share or AI; a horizontal tab bar with the gear and no panel buttons. Warpify over ssh and `claude` in a pane are on the by-hand list |

**Measurements**

Load to a usable prompt, median (range) over 5 cold and 12 warm loads:

| | T3's page | Standalone page | Step 2 on T3's page |
| --- | --- | --- | --- |
| Prompt, cold | 885 ms (873–899) | 816 ms (804–827) | 915 ms |
| Prompt, warm | 779 ms (768–789) | 795 ms (773–806) | 800 ms |
| First frame, warm | 290 ms | 301 ms | 302 ms |

Cold loads on T3 download the brotli copy, which the browser decodes, while the standalone page reads the raw file from loopback. Warm loads are within 20 ms of each other.

The step 7 bundle against step 2's, on T3's page:

| | Step 2 | Step 7 |
| --- | --- | --- |
| wasm, raw / brotli | 52.91 / 11.72 MB | 52.66 / 11.66 MB |
| A fresh page's wasm memory | 26.6 MB | 24.8 MB |
| An idle tab | 1.56 MB | 1.48 MB |
| Tab switch, median / 95th | 13.6 / 25 ms | 13.0 / 17.4 ms |
| wasm after 400 switches | 40.4 MB, flat | 38.8 MB, flat |
| `run.mjs check` | 15 of 15 | 15 of 15 |

Floods through T3's proxy, step 7 bundle, visible tab:
- Throughput is 31 MB/s for plain text, 44 MB/s for ANSI colour and 49 MB/s for progress bars, with Warp 0.2–0.4 s behind the program.
- T3's server memory stays at its baseline, 292–298 MB, through every flood. The daemon peaks at 62–94 MB.
- With nobody reading (`pty.mjs flood`), T3 and the daemon grow 0 MB over 12 s, and `yes` uses no CPU.

Key to frame in Warp, median / 95th / max (`run.mjs busy`): 12.1 / 16.3 / 17.9 ms while a hidden Warp tab floods, against 11.7 / 16.2 / 17.6 ms idle.

T3's own responsiveness and the hidden iframe, from `embed.mjs` on the final bundle:

| T3's page | Typing, key to frame | Thread switch, median / max |
| --- | --- | --- |
| No Warp | 20 / 23 / 61 ms | 180 / 194 ms |
| Warp flooding, visible | 8 / 18 / 33 ms | 177 / 227 ms |
| Warp flooding, hidden with frames held | 8 / 12 / 32 ms | 176 / 215 ms |

| Warp's iframe, hidden with frames held | Main thread | WebGL draws per s |
| --- | --- | --- |
| Idle | 0.9% | 0 |
| 50 KB/s | 2.4% | 0 |
| Full-speed flood | 96.9% | 0 |

Renderer memory:
- T3 alone: 539 MB.
- With Warp open and idle: 652 MB, so Warp adds 113 MB.
- During a hidden flood: up to 967 MB, settling at 618 MB once it stops.

**What changed from the plan, and why**
- **Decision 10, settings:** revised at the user's direction before step 6. Editing stays in Warp, and T3 has no settings page. settings.toml and keybindings.yaml on the server hold the settings, through panelwarp's VS Code-free store. The host page syncs them over its own socket, and T3 has no RPCs or contract change.
- **Decision 12, hidden Warp:** the hook is the host page holding animation frames while the parent says the frame is hidden. It needs no Rust change. A full-speed flood still keeps the main thread busy parsing, which only pausing the socket reads would cut.
- **Decision 9, keys:** Cmd+B and Cmd+Shift+T stay with Warp, and keys without Cmd or Alt stay with the shell. The host page focuses Warp's canvas on a mouse press, because Warp cancels `pointerdown`.
- **Decision 2, Reload Warp:** it sits in the Warp tab's right-click menu. panelwarp's daemon now waits up to 1.5 s for a pane's old socket, so a reload always gets the running shell.
- **Decision 11, saved layout:** the restore entries set the host page's tab id and reload the frame. On plain HTTP the page runs without Web Locks. A layout live in another browser can still be restored, which is a stage 2 limit.
- **Decision 13, terminal only:** `TERM_PROGRAM` stays for local shells. Vertical tabs are off through the flag list. The wasm shrank by 0.26 MB, not the 1 MB guessed.
- **Decision 5, PTY host:** the compression switch moves to stage 2 (found in step 1's review).
- **Done-when item 8:** in dev it needs a server-only restart, as noted in the table.

**Open after stage 1**
- T3's 5 browser test files didn't run, because Playwright's Chromium 1248 wasn't installed. Every other check in `check:changed` passes. They passed on Nov 18, after the install, with the rest of the web browser tests on the per-thread tabs branch (966 tests in 199 files).
- The by-hand list in `bench/README.md`.
- A full-speed flood in a hidden Warp keeps T3's main thread 97% busy. T3 stays responsive through it, as the tables show. This is a candidate for the evaluation.

## Stage 2: over T3 Connect

1. Build the web app (`vp run build`) and keep running the dev server on its own home, `~/.t3/dev`. Requests through the tunnel carry a non-loopback Host, and the dev server serves those from `apps/web/dist` (`apps/server/src/http.ts`). A server started without a dev URL or a home would use `~/.t3/userdata`, the live install, and fight the installed T3 for its port and its Connect link.
2. `cp .env.example .env` in `t3code/` for the public relay values (Clerk publishable key, CLI OAuth client id, relay URL), as T3's Connect setup doc says. The server reads them at runtime and the web build embeds them, and no version gate was found. `t3code/.env` is gitignored.
3. **Link from the dev page**, in Settings, Sharing & access, which can only reach the dev server. Do not use `t3 connect` from a shell: it manages "the T3 server on this machine", which without an explicit home is the live install. If the CLI is needed after all, name the exact command with the dev home and confirm which server answers before going ahead. The link adds a machine to the user's account, which allows three without a T3 Chat plan.
4. Pair a browser on `https://<tunnel host>/pair#token=...` with a pairing link from the same page, so the page, `/ws` and `/api/warp/*` are all on the tunnel origin with cookie auth. The exact pairing UI is confirmed when we get there.
5. If linking a source build fails, use Tailscale Serve or an SSH forward. Both reach the same origin and routes.

Stage 2 is done when the stage 1 list passes through the tunnel, except that Ctrl-C has a measured delay instead of "at once", and an idle pane survives 10 minutes.

Measurements:

- First load and cached load through the tunnel.
- Ctrl-C delay during a flood. Node's `writableLength` sees only its own queue, and the loopback socket, cloudflared and Cloudflare's edge can hold megabytes past the 1 MiB mark. If the delay is bad, the fix is an acknowledgement window like T3's terminal has (`apps/server/src/terminal/OutputProtocol.ts`).
- Whether T3's `/ws` survives a Warp flood. The client drops it after 15 s without a frame.
- A flood in a hidden tab: how far the program slows, since the daemon pauses the shell at the network's pace.
- Compression on against off for the Warp sockets.
- Bytes sent while Warp tabs sit hidden.
- Laptop sleep: what comes back after 5 minutes and after 15. Past 10 minutes the daemon has dropped the detached shells.
- Key to frame over the tunnel against T3's own terminal.

## Evaluate

Write the stage 1 and 2 numbers into this repo's docs. Then decide among:

- Per-thread tab sets (design D).
- The middle step from the server-state discussion: a headless Warp model in the sidecar for panes nobody is watching, so hidden output stops crossing the network, floods never slow the program, and a long sleep keeps its blocks.
- An acknowledgement window on the PTY stream, if Ctrl-C over the tunnel is slow.
- The later terminal-only stages from decision 13: lazy element trees, then compiling out leaves, if memory per tab or the wasm size matters.
- Lowering the cost of the iframe sharing T3's main thread, if that measurement is bad.

## Risks

- **Main thread.** A same-origin iframe cannot get its own process on a single tunnel hostname. If Warp floods make T3's UI stutter, the fix is in Warp's work per frame, not the embedding. Step 3 finds out early.
- **Tunnel buffering.** Backpressure stops at Node's socket queue, so Ctrl-C and T3's own socket can suffer during a flood over the tunnel.
- **Keepalive through Cloudflare.** The page's `{}` every 20 s is not verified until stage 2.
- **Browser-reserved chords.** Only an app window or the desktop app gives Warp Cmd+T and Cmd+W.
- **Shell lifetime.** Detached shells die after 10 minutes without a page.
- **Same-origin trust.** Warp's code can call any T3 API as the user. Acceptable for a PoC on the user's own machines, and worth revisiting before anyone else uses it.
- **Stage 2 linking.** Linking a source-built server to the official relay is untested, with Tailscale as the fallback.
- **AGPL.** Serving modified Warp to other people over a network triggers its section 13. Personal use is fine.
