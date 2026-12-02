# Warp notifications through T3

The goal: a command runs in Warp, the user closes the Warp panel or moves to another thread, and T3 tells them when it finishes or needs input. The notification follows T3's notification setting and browser permission, counts toward the favicon badge, and a click opens the thread with the Warp panel on the right tab and pane.

Line numbers are from `main` at `18e24ecb6`.

## Where it stands

Most of the pieces exist, and they go around T3.

- Warp's web build calls the browser's Notification API itself, from its iframe at `/api/warp/` (`warp/crates/warpui/src/windowing/winit/notifications/wasm.rs:51`). The iframe has T3's origin, so it shares T3's permission
- These fire in T3's build (`remote_tty`, `terminal_only`):
  - A long-running command finished (`warp/app/src/terminal/view.rs:16814`)
  - A password prompt, from the PTY host's `stty` poll (`panelwarp/server.js:241`, `warp/app/src/terminal/view.rs:27786`)
  - OSC 9 or OSC 777 from the shell (`warp/app/src/terminal/view.rs:13825`). These skip every Warp notification setting
- "Notify when an agent completes a task" has nothing that can fire it. There's no Warp agent under `terminal_only`, and c8cac0075 stopped exporting the CLI agent variables that plugins need
- Warp's "Receive desktop notifications from Warp" starts `Unset`, which sends nothing and offers a banner (`warp/app/src/terminal/session_settings.rs:100`)
- Warp notifies only when its canvas doesn't have focus (`is_navigated_away_from_window`, `warp/app/src/terminal/view.rs:22670`). On the web a window always counts as visible, so DOM focus is the whole check
- When the panel closes, T3 moves focus out of the frame and parks it offscreen at the same size (`t3code/apps/web/src/components/warp/warpFrameHost.ts:442`). The canvas blurs, so Warp counts as away and notifies. Output is still parsed while hidden, only drawing pauses (`panelwarp/media/t3-host.html:333`)
- A click finds the pane's thread (`focus_notified_pane`, `warp/app/src/workspace/view/tab_sets.rs:296`) and posts `warp-open-thread`. T3 opens the thread with Warp in the right panel (`t3code/apps/web/src/components/warp/warpOpenThread.ts:45`), and Warp focuses the pane once it shows the thread

So with Warp's switch on and permission granted, a command that finishes behind a closed panel should already notify, and the click lands on its pane. T3's notification mode, sound, toasts and badge play no part.

The 0.1.13-warp.2 release confirms it in headless Chrome, with notification permission granted and a 3 second threshold. Warp built a notification and Chrome fired `show` after the panel closed, after a click into T3's composer, and after the page lost focus to another tab. With Warp's canvas focused it sent nothing. Headless Chrome keeps a background tab visible, so throttling in a hidden tab wasn't covered. The closed panel holds Warp's animation frames, though, so Warp doesn't need them to notify.

## What gets in the way

- **Two switches and two permission flows.** T3's `notificationMode` defaults to `off` (`t3code/packages/contracts/src/settings.ts:417`) and asks for permission only from its settings dropdown. Warp's switch defaults to `Unset` and asks from its own settings page and banners
- **Warp's presence check is wrong for T3.** It only knows whether its canvas has focus:
  - With Warp focused on thread B, a command finishing in hidden thread A doesn't notify
  - With a pane on screen and the cursor in T3's composer, it notifies about output the user can see
- **No badge, toast or sound.** T3's badge counts its own notifications in a map private to `startThreadNotifications` (`t3code/apps/web/src/components/ThreadNotificationCoordinator.tsx:70`)
- **The click target lives in memory.** The notification's `data` holds Warp's window, pane group and pane ids, which change on every page load (`warp/app/src/notification.rs:14`). After an iframe reload a click does nothing. After a thread is unloaded it opens the thread but not the pane
- **Some threads can't notify.** Only 5 hidden threads stay live (`MAX_HIDDEN_LIVE_THREADS`, `warp/app/src/workspace/view/tab_sets.rs:27`). Older ones drop their sockets, and their shells keep running in the PTY host with nobody parsing their output. A closed browser tab is the same. Covering them would need the PTY host to find command boundaries itself

## Design

Warp reports each event with its thread and pane, and T3 decides whether and how to show it.

### Warp

- Add `warpPanelNotify(json)` to the host functions in `warp/app/src/platform/wasm.rs`, next to `warpPanelOpenThread`
- In the `SendNotification` arm (`warp/app/src/workspace/view.rs:16532`), when the host provides it, call it and skip `send_desktop_notification`. Warp then never calls the browser API, and never shows its permission error banner
- Send this payload:

  | Field | Value |
  | --- | --- |
  | `threadKey` | `tab_sets.shown_key`, or `hidden_key_of` the pane group |
  | `pane` | `session_uuid()` in hex. It survives reloads, and `warpPanelSaveBlock` already uses it (`warp/app/src/pane_group/pane/terminal_pane.rs:1078`) |
  | `kind` | `long-running`, `needs-attention` or `shell` (OSC 9/777) |
  | `title`, `body` | As Warp builds them today |
  | `paneShown` | Whether the pane is in the active tab of the shown thread |

  `pane_group::Event::SendNotification` needs `kind` and the session UUID added at `warp/app/src/pane_group/pane/terminal_pane.rs:1021`
- When the host provides the hook, treat the user as away at the notification sites in `warp/app/src/terminal/view.rs` (lines 13845, 16855, 16873 and 27801), so every event reaches T3. Leave `is_navigated_away_from_window` alone, since link detection uses it too
- Let the `warpPanelShowThread` hook take an optional pane UUID, so a click lands on the pane after an unload or reload. `pane_to_focus` (`warp/app/src/workspace/view/tab_sets.rs:45`) then looks it up by UUID instead of the in-memory locator
- Keep Warp's own toggles for which events count: long-running commands and the threshold, and needs attention. Its master switch should start on in T3's build, by seeding `notifications.preferences.mode` or by treating `Unset` as on when the host hook exists. Hide the dead agent toggle

These touch three large upstream files (`workspace/view.rs`, `terminal_pane.rs`, `terminal/view.rs`), each with a small `cfg(all(target_family = "wasm", feature = "remote_tty"))` branch. The rest goes in files only this fork changes.

### Host page

`panelwarp/media/t3-host.html` defines `window.warpPanelNotify` when embedded and posts `warp-notify` to T3. It passes the pane UUID through when T3 sends a thread with one.

A `window.Notification` shim in the host page, like VS Code's in `panelwarp/media/host.html:293`, would need no Rust changes. It can't tell which thread a notification belongs to, though, or which pane, and it keeps Warp's focus check. It's not enough here.

### T3

- In `t3code/apps/web/src/components/warp/warpFrameHost.ts`:
  - Validate `warp-notify`: strings with length caps and `kind` from the fixed set. Hand it to a registered handler, the way `warp-open-thread` works
  - Export `isWarpShowingThread(key)`, true while the frame is shown on that thread (`!state.hidden && state.threadKey === key`)
  - Send the pane UUID along with the thread on a click
- Add `t3code/apps/web/src/components/warp/warpNotifications.ts`, started from `appInit.tsx` next to `startWarpOpenThread`. It:
  - finds the thread with `resolveWarpThread` and drops the event if there's none
  - skips threads hidden by a tag filter
  - applies the rules below, then plays the sound and shows a toast or a `Notification`
  - on a click, runs the existing open-thread handler with the pane
- Move the `pending` tracker from `startThreadNotifications` into `t3code/apps/web/src/threadNotifications.ts`, so Warp's notifications count toward the favicon and dock badge and clear with T3's. Warp gets its own short hashed tag per pane, so it never replaces an agent notification for the same thread
- Mention terminal commands in the settings description (`t3code/apps/web/src/components/settings/NotificationSettings.tsx:31`)

"Looking" means the page is visible and has focus.

| Situation | T3 shows |
| --- | --- |
| Looking, with Warp shown on the thread and the pane in its active tab | Nothing, not even the sound |
| Looking at anything else: the panel closed, another surface or thread, or the pane in another Warp tab | A toast that opens Warp on the pane when in-app notifications are on, otherwise a system notification |
| Not looking | A system notification when the mode and permission allow it, plus the badge |

T3's agent events play their sound even while the user looks at the thread. Warp events skip it, since the output is on screen.

## Order of work

1. Warp: the hook, the payload, the away check under the host, and no browser API calls
2. Host page and T3: `warp-notify`, the rules, and the shared badge tracker
3. Focusing a pane by UUID, for clicks after an unload or reload
4. Settings: start Warp's switch on, hide the agent toggle, and update T3's description. Optionally a Warp dot in the sidebar row next to the terminal icon (`t3code/apps/web/src/components/sidebar/SidebarThreadRow.tsx:760`)

## Decisions

- Warp events follow T3's notification mode, in-app setting, permission and sound. Warp's own switch and per-event toggles decide which events count, and the switch starts on in CodeWarp
- They notify when the panel is closed, on another right panel surface, on another thread, in another browser tab or app, and when the pane is in another Warp tab. Nothing shows while the page has focus and the pane is on screen
- While the page has focus, a Warp event shows a toast when in-app notifications are on, and a system notification when they're off. T3's agent events stay as they are
- Snoozed threads drop finished commands but still get password prompts
- Each pane gets its own notification. There's no sidebar dot
- Unloaded threads and closed browser tabs don't notify

## Not checked in a browser

- The canvas blurring when T3 hides the frame
- Command completion timing in a background tab
- Whether Warp's permission request keeps the user's click through winit's async path
- That the desktop app serves `/api/warp/` from the page's origin
