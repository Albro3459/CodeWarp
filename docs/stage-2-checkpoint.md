# Stage 2 checkpoint

November 16, 2026. The [Stage 2 plan](stage-2-plan.md) was reviewed before implementation. Focused checks, production builds and isolated proxy/browser validation passed. The independent GPT-6.1 Sol xHigh review has no unresolved finding.

On November 18, the operator brought the custom domain online and confirmed this T3 session was running through it. The results below cover the November 16 isolated run. Phone pairing and notification delivery are unverified.

## Deployment shape

The Air serves the fork's built web client and backend together through the existing Cloudflare Tunnel at `code.gocloudlaunch.com`. Cloudflare Access and T3 pairing protect browser access. T3 currently listens on loopback for the tunnel. For direct phone access over VPN or trusted Wi-Fi, CodeLaunch supports `T3_BIND=all` and T3 pairing. T3 Connect publish-only activity publishing handles account-scoped notifications separately.

CodeLaunch now starts the same-process source launcher after checking assets, dependencies and node-pty's selected executable helper. The launcher loads public config before the CLI module graph evaluates. Optional cloud config can remain absent for local serving and pairing. Publishing checks distinguish a ready publish-only link from managed, revoked and pending states.

Explicit layout restore creates new tab and pane IDs. It transfers only detached, replayable shells, rotates their reconnect IDs and keeps their detached expiry deadline. An attached browser keeps its shells. Failed transfer leaves a usable layout copy with fresh shells. Ordinary reload preserves the current layout and shells.

## Validation environment

Apple M3 Air, 24 GB RAM, macOS 26 (Darwin 25.5.0), Node 26.12.1, Chrome 157. Stage 1 used an M4 Pro with 48 GB RAM. Its measurements remain historical and are not a baseline for this machine.

The runner used a private sandbox, synthetic project, two empty durable threads, explicit base directory, high loopback ports and a separate HTTP proxy origin. Two browser profiles represented independent devices. No provider turn was started or cloud credentials copied. Provider binaries were intentionally absent from the sandbox PATH. CodeLaunch checks used disposable copies and synthetic configuration.

## Checks

| Check | Result |
| --- | --- |
| Source CLI and public-config precedence | 4 focused tests passed |
| CodeLaunch launch, ownership and publishing fixtures | 6 passed |
| Restore server checks | 35 passed |
| Frontend restore and gate checks | 14 passed |
| Daemon transfer/reconnect checks | 11 passed |
| Auth cookie checks | 3 passed, including forwarded HTTPS and direct HTTP |
| Runner isolation, proxy and native PTY fixtures | 9 passed |
| Proxy runtime checks | 8 passed, including a real 600-second attached-idle check |
| Production web build | Passed with `VITE_HTTP_URL= VITE_WS_URL= vp run --filter @t3tools/web build` |
| Release Warp bundle | Passed with `remote_tty,terminal_only`, brotli wasm/fonts and a separate target directory |
| Source preflight, affected typechecks/lint and whitespace checks | Passed |

The runtime checks cover anonymous access denial, scoped denial, refusal of the session cookie from another origin, pairing, revocation closing PTY/settings sockets, built frontend and compressed wasm delivery, ETag revalidation, compression disabled, typing, proxy reconnect, slow output with independent T3 traffic, and shell survival across a captured-server restart.

On November 19 the anonymous and read-only checks were widened to every Warp route and socket, and a new check sends the real session cookie to each of them from another host, another port and a `null` origin through the proxy. All 8 proxy runtime checks passed, without the ten-minute idle option. See [the thread tabs plan's security notes](thread-tabs-plan.md#security) for how T3 refuses those requests.

The primary's browser pass verified:

- W opens a shell in the synthetic thread directory, tabs and splits work, bounded output accepts Ctrl-C, and T3's composer accepts text without submitting a provider turn
- Two durable threads share one canvas/runtime. Closing the panel holds animation callbacks, and reopening releases them
- Reload Warp, full page reload, proxy disconnect and an isolated server restart retain the tested shell PID and pane IDs
- Two profiles receive distinct layouts. Settings changed by Warp and a keybinding written through its storage hook reach the server files and the other profile
- The actual restore menu gives a detached layout new IDs while retaining its shell PID. Reloading the restored layout retains that PID too
- Restoring the other profile's attached layout creates fresh shells and distinct pane IDs. The original profile keeps its layout, pane IDs and shell PID
- Inspected parent/iframe resource requests stay on the proxy origin

## Fixes found during validation

T3's browser-session response omitted `Secure` behind HTTPS forwarding. It now uses the existing forwarded-scheme parser to add `Secure` for HTTPS, while direct HTTP pairing keeps its existing behavior. A failing fixture was added before the fix.

A fresh T3 bundle failed when `OFL.txt` was copied before the fallback-font directory existed. Packaging now creates that directory first. T3 builds also skip the obsolete patch exporter before invoking it.

The runner's dependency check used CommonJS root resolution for an import-only package. It now locates package metadata. The xHigh review found that explicitly configuring the legacy benchmark dev default was rejected. That default works again, while Stage 2 retains its strict sandbox checks. The nine runner fixtures passed after these fixes.

## Local observations

These describe this run only. They are not real WAN measurements or comparisons with Stage 1.

| Observation | Result |
| --- | --- |
| Brotli wasm response | 11,657,391 bytes, 52,653,390 decoded |
| Initial canvas ready, network wasm | 482 ms |
| Reload canvas ready, cached wasm | 85 ms |
| T3 RPC during the controlled slow-output case | 6.0 ms |
| Ctrl-C plus output drain in that case | 4.55 s |
| Server RSS before / during / after that case | 534,096 / 538,256 / 538,512 KiB |

The slow case caps PTY downstream at 32 KiB/s for five seconds and leaves input and T3 traffic independent. The Ctrl-C number includes draining queued output while the throttle remains active. RSS values are snapshots, not peak or sustained-memory proof. Canvas timing does not measure a usable prompt. A usable prompt was verified interactively, and exact prompt/typing latency over the real network remains future measurement work. WebSocket compression stays off.

The runner writes raw results outside Git. Its pairing file and server log contain temporary test credentials and stay private.

## Repeat deployment and operator checks

The test browser tabs and test runtime were closed after validation. Use a separate service copy for deployment, with dependencies and the built web and Warp assets in place.

1. Back up real state and check source migration compatibility with the installed server. With T3 0.1.10 the source ends at migration 096
2. Follow the plan and CodeLaunch setup instructions for custom/full hosting, `T3_WARP_REPO` and the hostname. The live service copy is `/Users/alexbrodsky/GitHub/t3-code-warp-checkout`
3. When enabling publishing, supply the public cloud identifiers from the source example env file. If a managed link exists, explicitly unlink it before publish-only setup, then verify status and startup reconciliation
4. Verify Access protects the whole hostname and refuses an unauthorized account. After Access login, pair a private browser and check prompt, reload, reconnect and Ctrl-C
5. For direct phone access, enable bind-all on a trusted network, pair the phone over VPN or Wi-Fi and verify ordinary T3 use, background notifications and notification navigation. Check interruption and sleep behavior against the documented detached-shell lifetime

Follow the plan's rollback steps if needed, including restoring the previous hosting mode when switching back to managed Connect.
