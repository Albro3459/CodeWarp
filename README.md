# t3-code-warp

T3 Code with Warp's terminal in the right panel, and a file panel that opens any folder on your machine or on the hosts you `ssh` into from Warp.

This is an unofficial fork. It is not affiliated with, endorsed by or supported by T3 Tools Inc. (T3 Code) or Denver Technologies, Inc. (Warp), so please don't send its bugs to them. See [NOTICE.md](NOTICE.md).

## What it adds

- **Warp in T3.** Open a thread, open the right panel and press W. T3 keeps Warp's settings and keybindings with its own data, in `~/.t3/userdata/warp/settings/`.
- **Files anywhere.** Open any folder or file on T3's machine, or on a host you reach with `ssh` in Warp. Cmd+click a path in Warp to open it. Agents can read and edit files over those SSH sessions too. [docs/files-and-ssh.md](docs/files-and-ssh.md) has the details and known limits.

Everything else is T3 Code at the version a release names, and [T3's user guides](t3code/docs/user/) apply.

## Install

You need macOS on Apple silicon and Node.js, for `npx`:

```sh
npx @albro3459/t3-code-warp@latest
```

The first run downloads the release, about 300 MB, into `~/.t3/runtime/versions/`. Then it starts T3 Code and opens it in your browser. Add `serve` to start it without a browser.

Before starting a thread, install and sign in to a provider such as Codex or Claude Code, as [T3's install guide](t3code/docs/user/install.md#requirements) says.

It keeps its data in `~/.t3`, the same folder as T3 Code, so you see the same threads and settings. Run one of them at a time. A newer T3 Code can upgrade the database past what this release knows, and this release may not open it after that.

Upstream `t3` can clean up this fork's downloaded runtime when it is idle. The next launch of the fork downloads it again.

Compared to T3 Code's `t3` command:

- It has no `up`, `service`, `install`, `uninstall` or `triage`. Those install T3 Code itself, share its background service or file bugs with T3 Tools.
- Anonymous usage telemetry is off. T3 Code's sends to T3 Tools.
- Its `--help` still calls the command `t3`. Run `npx @albro3459/t3-code-warp` in its place.

## Using it from other devices

To reach it from a phone or another computer, start it with `--lan` on a private network you control, such as Tailscale, or put it behind Cloudflare Tunnel with Cloudflare Access. T3's pairing still applies. T3's guide covers it in [Pair over a LAN or private network](t3code/docs/user/remote-access.md#pair-over-a-lan-or-private-network) and [Tailscale HTTPS](t3code/docs/user/remote-access.md#tailscale-https).

### T3 Connect

T3 Connect is T3 Tools' service. Release builds include none of its settings, and this project doesn't provide them or support remote access through it.

If you set `T3CODE_RELAY_URL`, `T3CODE_CLERK_PUBLISHABLE_KEY` and `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID` yourself and sign in, publishing activity still works: T3's iOS app, signed in to the same T3 Connect account, notifies you about threads on this server.

## What's in this repo

Three codebases, each imported as a git subtree, so one commit can span all of them.

| Folder | What | Imported from | License |
| --- | --- | --- | --- |
| `t3code/` | T3 Code | `pingdotgg/t3code`, tag `v0.1.11` (`59651c1`) | MIT |
| `warp/` | Warp, the terminal app that builds to wasm | `warpdotdev/warp` at `f2ca97a`, with the 74 panelwarp patches and T3's changes on top | AGPL-3.0, some crates MIT |
| `panelwarp/` | PTY host, page host and VS Code extension | `Albro3459/panelwarp`, branch `dev` (`05e2621`) | AGPL-3.0 |
| `bench/` | Harness that measures Warp in a browser page | | |
| `docs/` | How to work on this repo, the file panel, browser measurements, the panelwarp host contract and how T3 guards Warp's routes and files | | |

[docs/development.md](docs/development.md) covers pulling upstream changes, building from source and testing. [docs/security.md](docs/security.md) covers how T3 keeps Warp's routes and SSH files to the signed-in user.

## License

A release build is AGPL-3.0-only as a whole, and its MIT parts keep their own notices. Each folder keeps its own license file. [NOTICE.md](NOTICE.md) has the details, and [LICENSE](LICENSE) covers the files outside the three folders.
