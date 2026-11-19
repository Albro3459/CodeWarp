# File links in SSH sessions: plan

Plan from Nov 19, 2026, for branch `warp-ssh-file-links` (from `warp-stage-1` at `c6ce1656`). It builds on the file links from PR #4 (see "File links" in [warp-surface-plan.md](warp-surface-plan.md)).

## Goal

In a Warpified `ssh <host>` session, Cmd+click on a path the remote shell printed opens that remote file in T3's file surface. The file is editable and saves back over SSH. A remote folder opens in a folder view listed over SSH, and its entries open the same way.

Out of scope, unchanged from today:
- Docker exec and other remote sessions that Warp's SSH wrapper didn't start get no links.
- Plain `ssh` without the wrapper links local paths, as in desktop Warp, since its output belongs to the local shell.
- Local links work as before.

## Decisions

1. **Reuse Warp's own SSH connection.** The wrapper runs `ssh -o ControlMaster=yes -o ControlPath=$HOME/.ssh/<session id>` on T3's machine (`warp/app/assets/bundled/bootstrap/bash_body.sh:1244`, `SSH_SOCKET_DIR` from `warp/app/src/terminal/remote_tty/event_loop.rs:189`). T3's server runs beside the PTYs, so it can multiplex commands through that socket. That means no new login, no prompt and no second authentication. A new connection from the server was rejected: the typed destination isn't stored, `user@hostname` from the shell may not resolve from here, and it could prompt or use other keys.
2. **Only Warp-owned masters.** The socket must be `<server home>/.ssh/<digits>`, a socket, owned by the server's user. A session that attached to the user's own ControlMaster (`WARP_SSH_REUSE_CONTROL_MASTER=1`, off by default) has a socket elsewhere and gets no links.
3. **No new connection when the session ended.** The server runs `ssh -F none -o ControlMaster=no -o ControlPath=<socket> -o ProxyCommand=false -o BatchMode=yes -o ConnectTimeout=10 -o RequestTTY=no -o RemoteCommand=none t3-warp-ssh <command>`. `-F none` keeps the user's config out (no `RemoteCommand`, `Match exec` or `ProxyJump`). If the master is gone, ssh falls back to a normal connection, and the failing `ProxyCommand` ends that in about 10 ms with exit 255. The fixed destination `t3-warp-ssh` is never resolved: the master ignores it, and a `ProxyCommand` skips DNS. A missing socket is caught before ssh runs. Both give "The SSH session to `<host>` ended".
4. **Warp sends the remote host with the link.** A file link carries an optional remote host: socket path, user, hostname and home. The home is the block's own session's, so `~` after `sudo -i` is root's. Warp finds it by walking from the block's session up its spawning sessions while the hostname matches the block's. The first SSH wrapper session found is used only if the session that spawned it is on T3's machine. Nested SSH (`ssh a`, then `ssh b` from `a`) has its socket on `a`, so it gets no links. New host hooks (`warpPanelResolveRemotePaths`, `warpPanelOpenRemoteFile`) carry it. A host page without them, like VS Code's, leaves remote output unlinked as today.
5. **A remote file is a file surface with a `remote` field**, like `attachment`. The tab title is the file name. The panel header reads `user@hostname:/abs/path`. Persisted tabs come back after a reload, and fail with the "session ended" error once the SSH session is gone. Re-clicking in the new session opens it again. Edits are keyed by that label too, so unsaved edits outlive the session: a failed read keeps them on screen beside the error. They never move to another SSH connection on their own, since `ubuntu@cloudlaunch` can name sibling hosts built from one image. A read over another connection shows "These edits were made over an earlier SSH session… Save them over this one?" with "Save here" and "Discard my edits", and "Save here" still goes through the version check. Tabs in different threads share the file by label, so the banner's buttons act only for the tab whose read raised it, and saves only go through the connection of the tab showing the file, the last to read it. Line comments name the file by the label, so the agent knows which machine it's on.
6. **Its own small panel.** `WarpRemoteFilePanel` reads through the new routes and reuses `EditableFileSurface` with save sessions, like Warp's settings files. FilePreviewPanel's reads, previews and folder tree all go through the workspace RPC, so threading a remote source through it would touch most of its 1,900 lines. The remote panel has a plain list for folders (folders first, then files, plus the parent folder) and no previews. Binary files and files over 5 MiB show an error.
7. **Saves keep the file in place.** A save stages the new text in a temp file beside the file (in `$TMPDIR` when its folder isn't writable), checks the version, then copies the temp file into the opened path with `cat tmp > path`. This keeps the file's mode, owner, ACLs, hard links and symlinks (the link's target gets the text). An atomic rename would replace a symlink with a regular file, give the file our owner, and need write access to the folder. The cost: a reader at the same moment can see a partly written file, and a full disk can leave it short. Staging first means a dropped connection never touches the file. Only existing regular files are written. A save never creates, renames or deletes anything.
8. **Conflicts work like Warp's settings files.** A read returns a version, the output of POSIX `cksum` (CRC and byte count). A save sends it back, and the remote compares it with the file's current `cksum` in the same invocation, right before the copy. A mismatch refuses the save and returns the current text, and the panel offers "Discard my edits" and "Save mine over it". The check and the copy are a few milliseconds apart in one remote shell, not one atomic step. CRC is enough to notice someone else's edit. It's no defence against a remote that wants to fool us, and a remote that wants to change the file can do so anyway.

## Remote protocol

Every invocation runs the same constant command, so nothing from terminal output ever reaches a shell command line:

```
sh -c 'eval "$(dd bs=1 count=<script length> 2>/dev/null)"'
```

sshd hands it to the remote login shell. It has no backslash, newline, `!` or nested single quote, so bash, zsh, fish, sh and csh all pass the single-quoted part to `sh` unchanged. Tests run it through sh, bash, dash, zsh, ksh, csh and tcsh. fish wasn't available to test, and its single quotes only treat `\\` and `\'` specially, neither of which appears. `dd bs=1` reads exactly the script from stdin and nothing more. The script is a constant POSIX `sh` program kept in `t3code/apps/server/src/warp/WarpSsh.ts`. The rest of stdin is data: the operation, then one value per line. Paths are absolute and can't contain a newline or NUL (the server refuses them). Script and data both go on stdin, and the server writes all of it in one go.

| Operation | Input after the op line | Output |
| --- | --- | --- |
| `stat` | count, then that many paths | One line per path: `d` folder, `f` other existing file, `-` missing |
| `read` | path | `dir`, then `d <name>` or `f <name>` per entry (names with a newline left out, at most 5,000). Or `file <version>`, then the bytes. Or `error <code>` |
| `write` | path, version, byte count, then the bytes to EOF | `saved <version>`, `conflict <version>` then the current bytes, or `error <code>` |

Error codes: `missing`, `not-file`, `denied`, `too-large`, `staging`, `short`, `write-failed`. The server maps them to messages and statuses: 404, 422, 403, 413, and 502 for the rest. A session that ended is 410, a refused socket 400, a binary file 415. Relative paths and `~` are resolved by the server with POSIX path rules, against the block's remote cwd and the remote home Warp reported, so the script only ever sees absolute paths.

## Server

`t3code/apps/server/src/warp/WarpSsh.ts` (service) and `WarpSshHttp.ts` (routes), registered beside `WarpFilesHttp` in `server.ts`:

- `POST /api/warp/ssh/resolve-paths` `{ socketPath, cwd, home, candidates }` returns `[{ absolutePath, isDir } | null]`
- `POST /api/warp/ssh/read` `{ socketPath, path }` returns `{ kind: "file", contents, version, connection }` or `{ kind: "folder", entries }`
- `PUT /api/warp/ssh/file` `{ socketPath, path, version, connection, contents }` returns `{ version }`, 412 `moved` when the socket now leads to another master, or 409 `{ current, version }` on a conflict (`current` is null past 5 MiB)

Each needs terminal:operate through `authenticateMediaRequest`, like the other Warp routes, and the same origin checks. Request bodies are capped at 6 MiB, room for a 5 MiB file and its JSON escaping, and the file text itself at 5 MiB. ssh's stdout is capped at 5 MiB plus a header (the process is killed past it). Timeouts are 10 s to resolve and 30 s to read or save. ssh's own spawn helpers in `@t3tools/ssh` collect output without a cap, so the service spawns `ssh` itself with `resolveSshCommand` and `baseSshArgs` (BatchMode, no TTY, no `RemoteCommand`).

## Security model

Terminal output from a remote machine is hostile input, and so is everything a Warpified shell reports about itself, including the socket path in its SSH hook.

- **Paths and text are data.** The remote command is constant. Paths, versions and file text travel on stdin, so they're safe whatever the remote shell is and whatever the path contains.
- **Saves stay on the connection they read over.** `connection` is the socket file's device, inode, birth time and mtime, which a new master makes anew, also at the same path. mtime is when the master bound the socket, and keeps the id apart where there's no birth time (Node reports 0 or ctime, as on NFS) and a freed inode comes back: the wrapper names its socket after the local shell, so `ssh a` then `ssh b` from one pane reuse the path. The server refuses a save over another connection, and the client asks before moving edits.
- **The socket path is checked on every request.** It must resolve to exactly `<server home>/.ssh/<1–20 digits>`, `lstat` must say socket (no symlinks), and its owner must be the server's user. Anything else is a 400 before ssh runs.
- **ssh can't be steered.** `-F none` ignores config files. The destination is a fixed word. Options come before it, and nothing from the request becomes an ssh argument except the checked socket path.
- **Routes** need terminal:operate, which already lets the caller type into the same SSH session, so they add no new power. They use the existing cookie and origin checks.
- **Bounds:** 512 candidates of up to 4,096 characters, 6 MiB bodies, 5 MiB files, 5,000 folder entries, capped ssh output, timeouts.
- **Known limit.** A hostile remote can print a fake SSH hook naming another live Warp session's socket. A click in its output would then open that path on the other session's host, under a label the remote also chose. It needs the user to click, reaches nothing the user's own terminal can't, and no check on T3's side can tell which host a master socket leads to.

## Where the Warp change lives

As in PR #4 (`4b68b3de`, then `048a67ae` and its drop in `74f5310b`), the Rust change is a commit in `warp/`. panelwarp's matching `warp-patches/` patch goes upstream separately and is dropped when a panelwarp pull brings it in, so this repo gains no patch file. No panelwarp PR is opened from this branch.

## Tests

- Server: the script against real `sh` with temp files (stat, read, write, conflict, short input, paths with spaces, quotes, `$()` and leading dashes), socket validation, route auth and limits.
- Warp: remote host detection for wrapper SSH, nested SSH, docker-like sessions and local sessions, beside the existing link tests.
- Web: remote path helpers, the store's `openRemoteFile`, the frame host's message handling.
- Bench: `surface.mjs links` gains an SSH part that runs only when `BENCH_SSH_HOST` names a host.

## Results

Built Nov 19, 2026. `surface.mjs links` with `BENCH_SSH_HOST=cloudgateway-chi` passes 25 of 25 on a release bundle: the 13 local checks plus the 12 SSH ones, among them unsaved edits surviving `exit`, and a reconnect from a new tab asking before it saves them. Warp reported the host as `ubuntu@cloudlaunch` (the remote `hostname`, not the alias typed after `ssh`), and the label shows that.

Found while testing:

- **Cmd+click left a text selection open.** The click's mouse-down starts a selection, and its mouse-up only ends one the last layout saw starting. The host took the focus first, so the next click back in Warp stretched the selection from the link, and Warp underlined no paths until another click cleared it. Local links had it too. Warp now ends the selection when it hands a link to the host.
- **Between commands the prompt's block has no session**, and a remote block's paths fell through to the local resolver, as before this change. The block's own session now stands in.
- **Review fixes.** Edits were keyed by socket, so a reconnect orphaned unsaved ones, and the error replaced the editor. dash, Ubuntu's `sh`, skips EXIT traps when a signal kills it, so a save cut off mid-way left its staged copy; HUP, PIPE and TERM now exit through the trap, and the tests run the script with dash as `sh`. Line comments carried a bare path. Keying by label then let edits move to a sibling host with the same name, so saves are now tied to the connection they read over. Reopening a closed remote tab opened a local one, and "Copy path" copied the bare path.
- **The test host drops bursts of new SSH connections.** Feature traffic rides Warp's one connection, and the bench's own checks share one more.

Open:

- fish as the remote login shell is untested.
- "Save here" clicked while an earlier save of the same edits is still in flight acts on the waiting read, and the earlier save's answer can move the base under it. The version check still guards the write.
- The server checks the socket's connection id, then starts ssh. A new master bound in the milliseconds between them would take the write. That needs the session to end and a new one to start at the same path in that window.
- The Warp change needs a matching patch in panelwarp's `warp-patches/` when it goes upstream.
