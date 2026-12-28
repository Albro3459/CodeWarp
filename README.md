# CodeWarp

CodeWarp is an unofficial fork based on the T3 Code source code. It adds Warp's terminal in the right panel, and a file panel that opens any folder on your machine or on the hosts you `ssh` into from Warp.

It is not affiliated with, endorsed by or supported by T3 Tools Inc. (T3 Code) or Denver Technologies, Inc. (Warp), so please don't send its bugs to them. See [NOTICE.md](NOTICE.md).

![A demo thread in CodeWarp with two stacked Warp terminal panes](docs/codewarp-desktop.webp)

## What it adds

- **Warp's terminal.** Open a thread, open the right panel and press W. CodeWarp keeps Warp's settings and keybindings with its own data, in `~/.t3/userdata/warp/settings/`.
- **Files anywhere.** Open any folder or file on CodeWarp's machine, or on a host you reach with `ssh` in Warp. Cmd+click a path in Warp to open it. Agents can read and edit files over those SSH sessions too. [docs/files-and-ssh.md](docs/files-and-ssh.md) has the details and known limits.

Everything else works like T3 Code at the version a release names, and [T3's user guides](t3code/docs/user/) apply.

## Install

You need macOS 13.5 or newer on Apple silicon, and Node.js 20.11 or newer for `npx`:

```sh
npx @albro3459/codewarp@latest
```

The first run downloads the release, about 300 MB, into `~/.t3/runtime/versions/`. Then it starts CodeWarp and opens it in your browser. Add `serve` to start it without a browser.

CodeWarp supports the web app only. It doesn't ship a desktop app, and the one you can build from this repo's source isn't supported. Skip the desktop parts of T3's guides.

Before starting a thread, install and sign in to a provider such as Codex or Claude Code, as [T3's install guide](t3code/docs/user/install.md#requirements) says.

It keeps its data in `~/.t3`, the same folder as T3 Code, so you see the same threads and settings. Run one of them at a time. A newer T3 Code can upgrade the database past what this release knows, and this release may not open it after that.

T3 Code's `t3` can clean up CodeWarp's downloaded runtime when it is idle. The next launch of CodeWarp downloads it again.

Compared to T3 Code's `t3` command:

- It has no `up`, `service`, `install`, `uninstall` or `triage`. Those install T3 Code itself, share its background service or file bugs with T3 Tools.
- Anonymous usage telemetry is off. T3 Code's sends to T3 Tools.
- The command is `codewarp`, or `npx @albro3459/codewarp`.

## Using it from other devices

To reach it from a phone or another computer, start it with `--lan` on a private network you control, such as Tailscale, or put it behind Cloudflare Tunnel with Cloudflare Access. T3's pairing still applies. T3's guide covers it in [Pair over a LAN or private network](t3code/docs/user/remote-access.md#pair-over-a-lan-or-private-network) and [Tailscale HTTPS](t3code/docs/user/remote-access.md#tailscale-https). `codewarp status` shows whether the running server accepts LAN connections.

CodeWarp's web app connects only to CodeWarp servers, since its file panel needs APIs T3 Code doesn't have. It refuses a saved connection, pairing link or T3 Connect environment that leads to a stock T3 Code server, and a CodeWarp server from a release before this check until that server is updated.

### T3 Connect

T3 Connect is T3 Tools' service. Release builds carry the same public T3 Connect settings as T3's own builds, so CodeWarp can publish agent activity to T3's mobile app. Run `codewarp connect login`, then `codewarp connect publish`, and restart CodeWarp. T3's guide to [mobile notifications](t3code/docs/user/mobile-notifications.md) covers the app's side.

Remote access through T3 Connect isn't supported, since its hosted app at app.t3.codes serves T3's own client, which has no Warp terminal. `codewarp connect` and `codewarp connect link` set up publishing only, and `codewarp connect --for` stops with an error.

If you set up remote access on this computer with T3 Code, CodeWarp still starts that tunnel. While it runs, the server also accepts connections from your private network without `--lan`. `codewarp connect unlink` turns both off, along with publishing.

## What's in this repo

Three codebases, each imported as a git subtree, so one commit can span all of them.

| Folder | What | Imported from | License |
| --- | --- | --- | --- |
| `t3code/` | T3 Code | `pingdotgg/t3code`, tag `v0.1.18` (`54edf6a`) | MIT |
| `warp/` | Warp, the terminal app that builds to wasm | `warpdotdev/warp` at `f2ca97a`, with the 78 panelwarp patches and CodeWarp's changes on top | AGPL-3.0, some crates MIT |
| `panelwarp/` | PTY host, page host and VS Code extension | `Albro3459/panelwarp`, branch `dev` (`08b9d42`) | AGPL-3.0 |
| `bench/` | Harness that measures Warp in a browser page | | |
| `docs/` | How to work on this repo, the file panel, browser measurements, the panelwarp host contract and how CodeWarp guards Warp's routes and files | | |

[docs/development.md](docs/development.md) covers pulling upstream changes, building from source and testing. [docs/security.md](docs/security.md) covers how CodeWarp keeps Warp's routes and SSH files to the signed-in user.

## License

A release build is AGPL-3.0-only as a whole, and its MIT parts keep their own notices. Each folder keeps its own license file. [NOTICE.md](NOTICE.md) has the details, and [LICENSE](LICENSE) covers the files outside the three folders.
