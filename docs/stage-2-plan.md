# Stage 2: remote Warp on the custom T3 frontend

Status: revised after independent xHigh review, November 16, 2026

## Outcome

Run this fork's built T3 frontend and server on the Air, served together at `https://code.gocloudlaunch.com` by the existing CodeLaunch Cloudflare Tunnel and Access setup. T3 pairing remains required after Access. The official `app.t3.codes` frontend cannot load our Warp surface.

The iPhone app keeps its normal T3 interface and connects directly over VPN or trusted Wi-Fi with T3 pairing. `T3_BIND=all` is the chosen setting. T3 Connect publish-only activity publishing supplies account-scoped notifications separately from the browser tunnel. Warp on mobile is outside this stage.

This plan supersedes the managed-T3-Connect instructions in the original Stage 2 section of `/Users/alexbrodsky/GitHub/t3-code-warp/docs/warp-surface-plan.md`. Stage 1 remains the local implementation checkpoint.

## Boundaries

- Keep the current T3 server, Connect link, CodeLaunch ownership files, Cloudflare configuration and real T3 home running unchanged throughout agent work
- Use a fresh test home, fixture projects, free ports and a separate browser profile. Never run a test against `/Users/alexbrodsky/.t3/userdata`, copy cloud credentials, or register a test environment with the production relay
- Change source on the existing `warp-stage-1` and CodeLaunch `t3-code-warp` branches. No new branches, pushes or live cutover
- Commit this plan only after an independent GPT-6.1 Sol xHigh review and resolution of material findings. Implementation agents use GPT-6.1 Sol High, reviews use xHigh, all on `codex_secure`. Children do not delegate
- Functional testing, the build commands and cleanup of only processes spawned for this work are authorized. Capture each child PID at spawn. Never terminate processes by name or touch the running session's server
- A real Cloudflare Access login, tunnel smoke test, phone notification delivery and final cutover are operator checks. Do not attempt Cloudflare account login or get blocked on bot detection

## 1. Make the source launch reproducible

Work spans this repository and `/Users/alexbrodsky/GitHub/CodeLaunch`.

- Keep fnm in charge of exact Node `26.12.1`, with global Vite+ `1.6.0` and Rust `1.92.0` for Warp
- Add a same-process source launcher that assigns `loadRepoEnv()` before dynamically importing `binMain.ts` and explicitly invoking `runCliCommand()`. Importing `bin.ts` alone does not execute its entrypoint guard. Preserve argv and the parser's precedence (process environment, local file, root file), including conflicting aliases. Force empty `VITE_HTTP_URL` and `VITE_WS_URL` for the production web build so Vite cannot reload file-provided localhost origins
- Update both CodeLaunch server recognizers (`codelaunch_t3_is_serve` and `codelaunch_t3_unowned_pids`) for the launcher, retaining packaged and old source recognition. Preserve PID/start-time/command ownership verification and the daemon shutdown exclusion
- Make CodeLaunch use that entry point for all source CLI operations: serve, pairing and publish-only setup/status. Missing optional public cloud config must leave local paired operation usable and give actionable guidance before requested publishing starts
- Preflight the built web client, Warp JS/wasm and brotli bundle, installed dependencies and usable node-pty helper. Detect the newer-npm missing execute bit; provide a narrow, explicit repair rather than reinstalling everything or silently chmodding unrelated files
- Correct the web build instruction to `vp run --filter @t3tools/web build`. A full monorepo build is unnecessary
- Keep `T3_WARP_REPO` opt-in. An empty value preserves CodeLaunch's existing packaged-T3 path
- Skip panelwarp's obsolete patch exporter before invocation when `--t3` is set. Use a private build log and an isolated target directory because packaging also renames the profile's `warp.js`
- In custom-mode publishing checks, inspect `desired`, `revoked` and `linkMode` as well as the current readiness booleans. Require desired mode `publish_only` for ready status, and warn on managed, revoked or pending links without automatically converting them

Check source CLI help/status against a fresh home with and without public config, inspect environment precedence using fixture env files, and verify preflight failures using fixture checkout paths. No login or relay mutation is needed for these checks.

## 2. Make restoring layouts safe across browsers

Stage 1's explicit restore reuses another browser's tab ID. On two devices that can overwrite each other's layout. Reloading a page must still keep its own tab ID and running shells.

- Add authenticated `POST /api/warp/layout/<source>/restore`. Validate the saved pane tree, generate a new destination tab ID and terminal UUIDs on the server, and atomically write an ordinary layout copy. Keep the source layout unchanged
- After the write succeeds, send one bounded, token-authenticated loopback daemon request containing transient `{fromPaneId, toPaneId}` pairs. Expose no generic daemon-management route through T3 and persist no transfer hints
- In one synchronous daemon operation, move only an unambiguous, detached, replayable session into an unused destination pane. Rebind its pane and rotate its session ID, removing the old map key. Skip attached, missing, ambiguous or unreplayable sources without terminating them
- A source reconnect that wins first makes the shell attached, so transfer skips it. A transfer that wins first invalidates the old reconnect handle. An unknown session reconnect receives the existing terminal-ended control before close, avoiding Warp's reconnect loop without a Rust protocol change
- Preserve the detached expiry deadline until the destination attaches. Normal pane adoption handles first load and reload. If the daemon request fails or its response is lost, retain the valid layout copy: destination panes adopt successfully moved shells and otherwise start fresh. No persistent retries or cross-file/daemon transaction
- Change browser session storage and reload the iframe only after the copy endpoint succeeds. Ordinary page reload keeps its current tab ID and shells
- Keep restore under terminal-operate auth and existing body/path limits. Add focused layout and daemon cases for live and detached sources, identity rotation, reconnect ordering, ambiguity, repeated restore, reload after restore, invalid input and denied access

## 3. Verify the reverse-proxy path without the live tunnel

Keep the existing relative URLs and same-origin cookie design. A runner-owned local HTTP reverse proxy on a separate localhost port must support ordinary HTTP and WebSocket upgrades, preserve Host/Origin headers and permit controlled disconnects and a bounded slow-output case. Throttle only PTY downstream traffic, leaving input and T3 traffic independent. Test forwarded HTTPS handling with focused request fixtures. It models transport and headers only, not real TLS or Cloudflare Access.

Run the built custom web client and source server behind it, with synthetic data and no cloud link. Verify:

- An unpaired browser cannot fetch the Warp page, bundle, layouts or settings, or open PTY/settings sockets. Pairing establishes the expected session, required scopes apply, and revocation closes live sockets
- The public origin serves the custom frontend, `/ws`, `/api/warp/`, JS, brotli wasm with MIME/decoded length/cache revalidation, settings and PTY sockets. Requests never fall back to localhost URLs or the official hosted frontend
- W opens a usable shell in the thread directory. Typing, a bounded flood plus Ctrl-C, tabs/splits, thread switches and T3 composer interaction remain usable
- Page reload, Reload Warp and a restart of only the captured test server retain the expected shells. Proxy disconnect/reconnect restores the connection. An attached idle pane survives at least 10 minutes; detached-shell expiry keeps its documented 10-minute boundary
- Independent browser contexts keep distinct layouts and exercise the restore cases in step 2. Settings and keybindings reach another browser
- Warp stays lazy: no daemon or WASM before use, one runtime per T3 browser tab, and hidden Warp does not draw frames

Extend the existing bench harness where it already owns these behaviors. Every Stage 2 runner, including reused helpers, must use a runner-created sandbox, explicit `--base-dir`, captured server PID and explicit proxy origin. Validate canonical state paths and server runtime identity against the sandbox rather than rejecting the basename `userdata`. Refuse the live home/port and unowned servers. Run CodeLaunch fixture checks from disposable copies with synthetic config and a temporary home, never the working installation's lifecycle/pair/publish scripts. The runner owns server restart and bounded deadlines, replacing the existing scenario's indefinite manual-restart wait. Keep output private outside the repo and teardown limited to captured PIDs. The primary agent runs one integrated browser pass after integration, using T3's Browser panel when available. Subagents run focused tests and do not launch their own dev servers. Keep one real ten-minute attached-idle check, and cover detached expiry with focused timer checks.

## 4. Performance guardrails

This is an M3 Air with 24 GB RAM. Stage 1 used an M4 Pro with 48 GB. Record this machine and browser for every observation and compare changes only on this machine with equivalent settings.

Record cold/cached prompt startup, wasm transfer size, Ctrl-C under bounded output, server memory/backlog and T3 socket responsiveness during slow output. Make functional completion the priority. A local proxy does not establish real WAN latency or Cloudflare buffering behavior.

Leave WebSocket compression off in this implementation. A compression experiment requires visibility into the compressed send queue and belongs after a real remote measurement. Add an acknowledgement window or hidden-pane transport redesign only if the functional checks establish a concrete blocker and after updating this plan. Do not silently turn this stage into a terminal-state redesign.

## 5. Build, review and handoff

1. Run focused tests for changed launch/config, layout/auth and daemon behavior, plus affected package typecheck/lint. Do not run repo-wide suites or rebuild unchanged native Warp code just for checks
2. Build only the T3 web frontend and the `remote_tty,terminal_only` Warp bundle needed for integrated testing. Prefer the production bundle for final readiness, keep build concurrency modest on the Air and record any build limitation honestly
3. Have an independent GPT-6.1 Sol xHigh agent review the integrated changes for auth gaps, layout/session ownership, source-config bootstrap, live-instance isolation and accidental performance costs. Fix material findings and request a fresh review if their resolution changes the design
4. Record automated results separately from operator checks in a Stage 2 checkpoint. Update stale entry docs and the original Stage 2 section to point at this plan
5. Leave the checkout ready for the operator's cutover. Implementation changes remain uncommitted unless separately requested. The reviewed plan is its own local commit

Operator cutover, after this session ends:

- Prepare `/Users/alexbrodsky/GitHub/t3-code-warp-checkout` from the reviewed source, with its own Git configuration, dependencies and built assets. Verify node-pty's helper after install. Keep the working checkout out of the running service path
- Back up real state and verify the source migration level against the installed server before allowing that source onto real data
- In CodeLaunch, set `T3_MODE=custom`, `T3_CUSTOM_ACCESS=full`, `T3_WARP_REPO=/Users/alexbrodsky/GitHub/t3-code-warp-checkout`, `T3_HOSTNAME=code.gocloudlaunch.com`, `T3_BIND=all` and `T3_PUBLISH_ACTIVITY=1`
- Verify the existing tunnel ingress and Access policy. Access must protect the whole hostname, including assets and upgrades. T3 pairing is still a separate gate. Authenticated Origin Pulls is unnecessary for this Tunnel origin
- Using CodeLaunch's documented publish-only setup, verify sign-in, desired link mode and successful startup reconcile. A flag in the env file alone does not prove push delivery
- Restart under operator control, pair a private browser at the custom domain and check a prompt, reconnect and Ctrl-C. Pair the phone directly on VPN/Wi-Fi, check ordinary T3 use, background push receipt and notification navigation
- Roll back by stopping only the operator-selected service and restoring the previous CodeLaunch configuration and compatible state if needed. Clearing `T3_WARP_REPO` alone is not a complete mode rollback from custom to Connect

## Plan review

The first independent GPT-6.1 Sol xHigh review requested changes before commit. This revision resolves the findings with session-ID rotation and terminal-ended handling, both CodeLaunch process recognizers, a same-process executable bootstrap, publish-only mode checks, sandbox validation for reused harnesses, bounded runner-owned restarts, and an isolated T3 bundle build. The transient daemon transfer replaces the draft's persisted hint proposal.

## Completion criteria

The source launch is reproducible, focused checks and the isolated proxy/browser pass pass, multi-browser layout restore is safe, the independent review has no unresolved material issue, and the checkpoint names every remaining operator check. Actual Cloudflare and phone results remain pending until the operator performs them. Do not describe Stage 2 as validated over the real tunnel before that happens.
