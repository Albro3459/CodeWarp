# Files anywhere: plan

Plan from Nov 20, 2026, for branch `warp-files-anywhere` (from `main` at `720e4a8a`). It replaces PR #14 (`warp-ssh-file-links`), whose plan is [ssh-file-links-plan.md](https://github.com/Albro3459/t3-code-warp/blob/warp-ssh-file-links/docs/ssh-file-links-plan.md). The Warp side and the SSH transport from #14 carry over. Its web panel, client state and HTTP routes don't.

## Goal

T3's file panel works on any folder and any file on T3's machine, and on any host you have a Warp SSH session open to. Everything works the same on both:

- Folder tree, `..` and breadcrumbs up to `/`
- Viewing, with every preview T3 has: rendered markdown, mermaid, tables, images, video, audio, PDF, fonts, Office, notebooks and HTML with its relative CSS, scripts and images
- Editing and saving, with a check that the file hasn't changed since it was read
- Search by name and by content, in any folder
- Line comments, chat mentions and links in agent replies
- Agents can read, list, search and edit files on SSH hosts

Ways in:

- Cmd+click a path in Warp, local or in a Warpified SSH session
- A mention, a link in an agent reply, a search result
- The panel's host picker, which lists this machine and every live Warp SSH session

Out of scope:

- Windows. Paths are POSIX everywhere in new code
- Mobile. The server side is shared, so mobile can follow later with wiring only
- Rename, delete, new file and new folder. T3 has none of these today
- SSH sessions Warp's wrapper didn't start (Docker exec, plain `ssh` without the wrapper, a session on your own ControlMaster), and nested SSH, as in #14
- Uploaded attachments (files dropped in from Finder) stay as they are

## Decisions

### 1. One name for a file

```ts
type FileHostId = "local" | `ssh-${string}`;
type FileRef = { host: FileHostId; path: string };
```

`path` is always absolute and normalized: no `.` or `..` segments and no trailing slash except on `/`. `~` and relative paths are resolved once, where they enter, never deeper in. A project-relative path is only for display.

`FileRef` and a label helper live in `packages/contracts`. The label is the path for `local`, `user@hostname:/path` for SSH.

### 2. The switch is on the server

A `Files` service in `t3code/apps/server/src/files/` takes a `FileRef` and hands it to one of two backends with the same operations:

| Operation | Does |
| --- | --- |
| `list(paths)` | Entries of one or more folders, one level each: name, file or folder (symlinks followed), and on `local` `ignored` where git says so. Capped per folder, with a `truncated` flag |
| `stat(paths)` | File, folder or missing, per path |
| `readText(path)` | Text up to T3's existing 1 MiB cap, with `version`, `byteLength` and `truncated`. Binary files fail as `binary` |
| `readBytes(path, first?, last?)` | A byte stream with its size, start, count and a version, for the asset route |
| `write(path, contents, expectedVersion)` | Saves an existing regular file in place. Returns the new version, or a conflict with the current text and its version |
| `searchNames(root, query, limit)` | Paths under `root` whose name matches |
| `searchContents(root, query, flags, limit)` | Matching lines under `root`, with match ranges |

Every layer above it (web panel, previews, agents, later mobile) gets SSH by passing a different `host`. Nothing above the service branches on host.

**Local backend.** Node's fs.
- `list` goes through `WorkspaceEntries` everywhere, so `.git` is hidden and ignored files are dimmed wherever there's a git work tree. It gets a one-level mode with no root containment check: today it drops a symlink whose target is outside its `cwd` (`WorkspaceEntries.ts:435`, `:444`), which would hide `/tmp`, `/etc` and `/var` when listing `/` on macOS, and `~/proj/shared -> ~/other`. The local backend never asks for a full listing, which builds an fff index of the folder, including when listing `/`.
- Reads reuse `WorkspaceFileSystem`'s host-path read, which already accepts any absolute path.
- `write` keeps upstream's in-place write (`O_TRUNC`, `O_NOFOLLOW` on the resolved target) and its BOM handling.
- Search uses the fff index only when `root` is under a workspace that already has a live index and isn't ignored there. Otherwise it runs the SSH backend's search script under local `sh`, so other folders and SSH hosts share one implementation.
- `makeIsServerInternalPath` refuses T3's secrets and databases for every operation. Search refuses roots inside the secrets folder and drops any hit that resolves into a refused path.

**SSH backend.** #14's transport: one constant remote command, the script and data on stdin, `-F none`, Warp's master socket, nothing from the request on a command line. The script gains operations ([Remote script](#remote-script)).

### 3. Versions and saves

- Local: a SHA-256 of the bytes when the file is returned whole, otherwise size plus mtime.
- SSH: `cksum` output (CRC and size), as in #14. Files past the text cap get size plus mtime, so they aren't read twice. POSIX has no mtime tool, so `hello` picks one of `stat -c %Y`, `stat -f %m` or `date -r`. With none, those versions are size only.
- `readBytes` versions are size plus mtime. They feed ETags and the viewers' refresh, never saves.

`write` compares `expectedVersion` with the file's current version right before writing. On a mismatch it writes nothing and returns `conflict` with the current text (null past the text cap) and its version.

Saves are a 500 ms autosave today, sending only the text. The client keeps a base version per `FileRef` in the optimistic overlay entry, and each saved write replaces it, so autosaves chain. Warp's settings files already handle the hard cases: a save whose answer never came, a counter per conflict resolution, a clean buffer taking newer text. That state machine moves from `warpSettingsFile.ts` into `fileSaveSessions`, keyed by `FileRef`, and every file gets it. "Save mine over it" writes against the conflict's version. This also ends last-save-wins inside projects, where upstream has no check today.

### 4. SSH hosts

A `SshHosts` registry finds Warp's sessions itself:

- It scans `<server home>/.ssh` for names matching `^\d{1,20}$` that `lstat` says are sockets owned by the server's user (#14's check). Desktop Warp uses the same folder, so its sessions show up too. They're your sessions, and reaching them needs terminal access.
- A socket's identity is its device, inode, birth time and mtime (#14's connection id). The host id is `ssh-` plus 64 bits of a hash of the socket path and identity. The same live session keeps its id across T3 restarts. A new master at the same path gets a new one.
- A host id maps to `{ socketPath, identity }`. Every operation re-`lstat`s the socket and compares identity before it spawns ssh. A mismatch is `host-ended` for that id. One Warp pane reuses its socket path for `ssh a` then `ssh b`, so this keeps a stale id from reaching the next host.
- The first time it sees an identity, it runs `hello` through the socket for the label (`user@hostname`), home and tool checks, and keeps them in memory.
- Exit 255 from ssh means either the master is gone or sshd refused another session. The server then runs `ssh -F none -o ControlPath=<socket> -O check t3-warp-ssh`, which asks the master without opening a session. A live master means busy: retry with backoff. A dead one means `host-ended`, cached per identity so a stale socket left by a killed master costs nothing on later scans.

A Warp link carries the socket path. The server checks it, finds or adds the host, and answers with its host id and label. The web side never sees socket paths.

### 5. Limits over SSH

sshd allows 10 sessions per connection by default (`MaxSessions`), and your shell holds one.

- Per host, at most 3 operations at once for `hello`, `stat`, `list`, reads, writes and search, and 2 more for byte streams. More wait in a queue. A long video can't block a save.
- The tree lists every expanded folder in one `list` call, and expand-all lists one depth per call.
- Timeouts: 10 s for `hello`, `stat` and `list`, 30 s for reads and writes, 15 s for search. A byte stream gets 30 s to its first byte. After that, a paused reader (a video with a full buffer) doesn't time it out.
- Search runs under `timeout` when `hello` found a working one, and caps results either way, since closing the channel doesn't reliably stop a remote `find` that has stopped printing.
- A byte stream's ssh child lives in a scope that the response body closes. A client that disconnects kills it.

### 6. Server methods

A new `files.*` RPC group, keyed by `FileRef`:

| Method | Payload | Returns |
| --- | --- | --- |
| `files.hosts` | none | Live SSH hosts: id, label, home |
| `files.list` | `host`, `paths` | Per folder: entries and `truncated`, or an error. Plus `writable` per folder |
| `files.stat` | `host`, `paths` | Per path: file, folder or missing |
| `files.read` | `ref` | Text, version, byte length, truncated, `writable` |
| `files.write` | `ref`, `contents`, `expectedVersion` | New version, or a typed conflict error with the current text and version |
| `files.searchNames` | `host`, `root`, `query`, `limit` | Paths and `truncated` |
| `files.searchContents` | `host`, `root`, `query`, flags, `limit` | Matches with line, text and ranges, and `truncated` |

`writable` is the server's answer to "would this caller's save be allowed" (decision 7), so the client never copies that rule. Errors are one tagged union with reasons `missing`, `not-file`, `binary`, `too-large`, `denied`, `host-ended`, `conflict`, `failed`.

`assets.createUrl` gets a `host-file` resource `{ host, path }`. It mints an exact claim, or for HTML a folder claim, the same split `workspace-file` uses. A folder claim covers files under it for an hour, so:
- it keeps upstream's filter: no path segment starting with a dot, and only preview file types (`AssetAccess.ts:1073-1088`)
- when the folder is the host's home or any folder above it (`/`, `/Users`, `/home`), the HTML gets an exact claim instead

Scopes are checked when the URL is minted. The asset route trusts the signed claim, as it does today. The asset route streams it through `readBytes`. SSH assets are sent with `no-cache`. The image, video, audio, PDF, font, Office, large-text and HTML viewers then load any file unchanged.

Warp's host page isn't T3's web app and can't call RPCs, so it keeps one HTTP route for remote links: `POST /api/warp/ssh/resolve-paths`, as in #14, backed by the `Files` service. It answers with the host id and label beside the resolved paths. #14's `/api/warp/ssh/read` and `/api/warp/ssh/file` aren't ported.

Upstream's `projects.*` methods stay for callers that aren't about the file panel (plans, favicons, the composer's `@` search, adding a project).

### 7. Permissions

| Request | Needs |
| --- | --- |
| Read, list, stat, search on `local` | `filesystem:read` |
| Write on `local` whose resolved path is inside a known workspace and outside `.git` | `filesystem:write` |
| Write on `local`, anywhere else | `filesystem:write` and `terminal:operate` |
| Anything on an SSH host, and `files.hosts` | `terminal:operate`, plus the read or write scope |
| `host-file` asset | Same as reading that host |
| Warp's settings files | Also the settings write scope |

Anyone with `terminal:operate` can already run `vim ~/.zshrc` or `ssh` through Warp's socket, so this grants nothing new. Upstream's rules still hold for clients without terminal access.

Where each check runs:
- `requiredScopesForRpcCall` has only the payload, so it holds the payload rules: read or write scope by method, `terminal:operate` for `ssh-*` hosts and `files.hosts`, and an explicit `host-file` case in the asset branch.
- The `Files` service checks the rest with the caller's scopes, passed in by the RPC handler from the session (as `authorizeEffect` does in `ws.ts`). MCP tools pass the scopes their access rule grants (decision 10). A local write resolves the realpath and reuses `WorkspaceFileSystem`'s containment and `.git` checks, so `~/proj/link -> ~/.zshrc` still needs terminal access. Warp's settings files are matched by realpath.
- The client's copy of these rules only drives UI state, and `writable` comes from the server.

### 8. Warp's settings files

`files.write` on Warp's `settings.toml` or `keybindings.yaml` (by realpath) goes through `WarpSettings.writeFile`. `Files` reads the current text, checks the version, and passes that text as `expected`, so panelwarp is unchanged. The TOML check and the update to running Warps happen as today. The web side treats them as ordinary files, and `warp-settings-changed` still refreshes open editors.

### 9. Web

- **Surfaces.** A `file` surface holds a `FileRef`, an optional `isFolder`, and for SSH the host's `label`, so a tab whose session ended still has a title. Its id is `file:<host>:<path>`. The Files launcher opens the thread's workspace root as a folder.
- **Following the thread.** Today tabs are relative to the thread's workspace (`worktreePath ?? project root`), so they follow a worktree handoff. Each thread's panel state records the root its local tabs were opened under. When the root changes, `reconcileFileSurfaces` moves surfaces and folder trails under the old root to the new one. The migration from the current persisted version is the same function, starting from relative paths. `closedViewStore` gets the same migration.
- **No project needed.** A `FileRef` surface renders without a project, so the "no project, no file panel" checks in `RightPanelSurfaceContent`, `reconcileFileSurfaces` and `reopenClosedView` go away for them.
- **One way to open.** `openFile(threadRef, target, line?)` is the only place a string becomes a `FileRef`: a relative path against the thread root, an absolute path, `~/`, or a `t3-ssh://` URL. Its 12 or so callers (chat links, diff actions, context chips, skills, the composer, Warp, reopen) pass what they have.
- **Unsaved edits.** `ChatView`'s unsaved-edit guard keys by surface id per thread, so it covers host and SSH files and threads without a project.
- **Data.** One module in `components/files` wraps the `files.*` atoms and `host-file` assets. A lint rule (restricted imports) stops `components/files`, `browser/openFileInPreview.ts` and `media/MediaActions.tsx` from importing `projectEnvironment` file methods or building `workspace-file`/`media-file` resources themselves, so an upstream viewer that reads files its own way fails lint on the next T3 update. `t3.json` readers (`useT3ProjectFileScripts`, `SettingsScopeContext`, `readT3ProjectFile`) move to the module too, so editing `t3.json` in the panel still updates scripts live.
- **Panel.** `FilePreviewPanel` takes a `FileRef`. The `isHostFile`, `hostFolderPath` and `warpSettings` branches go away. What's left decides on facts: attachment or not, truncated, folder, `writable`. Host and SSH files get the same editor, previews, explorer toggle and line comments as project files. "Open in editor" and "Reveal in Finder" stay for `local` and are hidden for SSH.
- **Tree and breadcrumbs.** `FileBrowserPanel` and `useDirectoryEntries` take a `FileRef` folder as their root and list through `files.list`. The tree gets a `..` row, and breadcrumbs go to `/` with folder menus at every level on every host. Expanded folders are remembered per `host:root`. The tree's name search uses `files.searchNames` under its root.
- **Content search.** The content search dialog takes a `(host, folder)` root. The tree's folder menu gets "Search in folder". The command palette entry stays scoped to the project.
- **Host picker.** A control in the panel header lists "This machine" and the hosts from `files.hosts`. Picking one opens that host's home folder.
- **Refresh.** Local files and folders re-read on `workspaceMutationId`, as today, plus window focus for files outside a project. SSH files and folders re-read on window focus, the refresh button, when the thread's turn ends, and after `t3_files_write` touched that host. A re-read with the same version changes nothing. Unsaved edits are never replaced: a changed file shows the conflict banner.
- **When an SSH session ends.** Reads show "The SSH session to `<label>` ended". Unsaved edits stay, keyed by their `FileRef`. If a live host has the same label, the banner offers "Open in the current session". That opens the same path on that host with the edits as a draft still based on the old version, so the first save runs the normal conflict check. Nothing moves to another host without that click.

### 10. Agents, mentions and comments

- Mentions and comments on local files are unchanged: a relative path inside the workspace, an absolute one outside it.
- On an SSH file they use a `t3-ssh` URL with the label in it and the host id as a parameter: `[nginx.conf](t3-ssh://ubuntu@test-host/etc/nginx/nginx.conf?host=ssh-3f9a2c41d0e87b55)`. A comment's `file:` line is that URL. The composer chip keeps the basename. The agent sees which machine it's on, and its tools get the host id.
- Nothing re-matches a stale id on its own. A tool called with an ended host returns `host-ended` with the live hosts that share its label, and the agent has to pass the new id. Two machines can share a default label like `pi@raspberrypi`.
- `t3-ssh://` passes `ChatMarkdown`'s URL transform, and those links open in the panel from replies, the composer and context chips.
- New MCP tools: `t3_files_hosts`, `t3_files_list`, `t3_files_read`, `t3_files_search` and `t3_files_write`, for SSH hosts only. Agents already use their own tools on T3's machine. All five require a local thread caller (not a linked environment's agent): no existing wrapper does both for reads, so they combine `requireThreadCaller` with `assertNotLinked`. `t3_files_write` uses `writesEnvironment`, which also refuses threads without full access. Writes need the version from a read, and a conflict returns the current text and version.
- Supervised and plan-mode threads can read SSH files with no approval prompt, as agents read local files. Saving needs a full-access thread.
- The tool descriptions and any agent instructions about `t3-ssh` links are model-facing text. Step 5 adds `mcp-tool-use` eval cases for them and updates `AgentContextBudget.test.ts`. The eval's free `--dry-run` and `--context` modes run here. Paid runs need an API key this checkout doesn't have, so they're recorded as not run.

## Remote script

#14's invocation stays: `sh -c 'eval "$(dd bs=1 count=<n> 2>/dev/null)"'`, `LC_ALL=C`, script and data on stdin, one value per line, paths absolute with no newline.

The script first prints a marker line. The server drops everything before it, since a login shell's rc files can print to stdout under sshd. Exit codes from `find`, `grep` and `rg` are ignored, since they're non-zero with valid output when one entry can't be read. Every multi-line answer ends with an `end` line, and an answer without one failed.

| Operation | Input after the op line | Output |
| --- | --- | --- |
| `hello` | none | `user`, `uname -n`, `home`, `os`, `rg` 0/1, `timeout` 0/1 (`timeout 1 true` worked), mtime tool (`stat-c`, `stat-f`, `date-r` or none), one per line |
| `stat` | count, paths | `d`, `f` or `-` per path, as in #14 |
| `list` | count, paths | Per folder: `dir <i>` then `d <name>` or `f <name>` lines, or `error <i> <code>`, then `end <i> <truncated 0/1>` |
| `read` | path | `file <version>`, then the bytes. Or `error <code>` |
| `bytes` | path, first, last (either may be empty) | `bytes <size> <mtime> <start> <count>` then exactly `count` bytes, or `unsatisfiable <size>`, or `error <code>` |
| `write` | path, version, byte count, bytes | As #14, plus the current version on a conflict |
| `find` | root, pattern, max | `match <path>` lines, then `end <truncated 0/1>` |
| `grep` | root, query, flags, max | `file <path>` then `<line>:<text>` lines per file, then `end <truncated 0/1>` |

- `list` is #14's glob (`"$p"/* "$p"/.[!.]* "$p"/..?*`) with `[ -d ]`, which follows symlinked folders (`/tmp`, `/etc`, `/var` on macOS). It checks `[ -r ] && [ -x ]` per folder. A folder's error is reported for that folder and the rest go on.
- `find` and `grep` start with `cd "$root"` and walk `.`, so a symlinked root works. They prune `.git`, `node_modules` and any name with a newline. The query goes in as data with `-e`/`--`, and `-F` unless regex was asked for.
- `grep` uses `rg -0` when `hello` found it, so a `:` in a file name can't be misread. Otherwise it runs `grep -rlI` for matching files, then `grep -n` on each, up to `max` files. Lines are cut at 400 bytes, which can split a UTF-8 character, so match lines are decoded leniently. The server computes match ranges from the query and flags.
- On `local`, search runs `sh` in its own process group, and a timeout or cancel kills the group. macOS has no `timeout`, and killing only `sh` leaves its `find` and `grep` running.
- `bytes` requires `[ -f ]`, so a FIFO or `/dev/zero` can't hang it. The script skips `head` when `count` is 0, since BSD `head -c 0` fails and the server can't know a file is empty before it asks. If the body ends short of `count` because the file shrank, the server destroys the response instead of ending it cleanly.
- Names with a newline are skipped by the script. Names that aren't valid UTF-8 are skipped by the server's fatal decoder.
- The server reads stdout as a stream. `read` and `list` collect up to their caps, and `bytes` goes straight to the HTTP response with `Content-Length`.

## What carries over from #14

Brought over first, unchanged unless noted:

- `warp/` (5 files): links carry the remote host, the selection fix, the prompt-block session fix, the hidden "Reveal in Explorer" for remote links, and `link_detection_tests.rs`
- `panelwarp/media/t3-host.html`: the two host hooks. Resolve keeps its route. Open posts the host id with the path, not the socket and label
- `WarpSsh.ts`: the script, invocation, socket check, connection identity and their tests, moved into the SSH backend
- `warpFrameHost.ts` and `warpSurface.logic.ts`: the message case and its check, now opening a `FileRef`
- The bench's SSH part of `surface.mjs links`, updated for the new panel

Not carried over: `WarpRemoteFilePanel.tsx`, `warpRemoteFile.ts`, `warpRemoteFile.logic.ts`, the remote surface type in `rightPanelStore`, and the read and save routes.

## Steps

Each step is one or more commits with its tests, reviewed before the next step builds on it. Steps 1 and 2 give a working local panel that can be checked in the real app before any SSH code exists.

1. **Contracts and local backend.** `FileRef`, `files.*`, the `host-file` asset, the permission checks in both places, the `Files` service with the local backend, versioned writes, the Warp settings hook. The script module starts here with `find` and `grep`, run under local `sh` for search outside indexed workspaces. Server tests for each operation, the permission table (including the symlink case), internal-path refusals in search, and conflicts.
2. **Web on `local`.** Surfaces, the migration and root rebasing, `openFile`, the data module and its lint rule, `t3.json` readers, the panel, saves with the moved state machine and conflict banner, Warp settings files, tree, `..`, breadcrumbs, search, refresh. Unit tests for the logic. Browser tests only where a real browser matters (tree navigation, the conflict banner).
3. **SSH backend.** #14's Warp and host page commits. The rest of the script operations, `SshHosts`, the queues, `-O check`, `readBytes` streaming into the asset route, the resolve route.
4. **Web on SSH.** Warp's remote links, the host picker, SSH refresh, the ended-session flow, hidden local-only actions.
5. **Agents.** `t3-ssh` mentions, comments and links, the MCP tools, their access rules, the evals and the context budget test.
6. **End to end.** Rebuild the Warp bundle. Run the bench's `links` scenario with `BENCH_SSH_HOST` set to the test host. One pass in the real app on an isolated dev server: a local folder outside any project, a project file, and the SSH host, covering the tree, `..`, each preview kind, a save, a conflict, search, the host picker, an ended session, and a mention an agent follows.

## Tests

- **Script.** Run through the remote command under each login shell that parses it (bash, zsh, dash, ksh, csh, tcsh), with each `sh` that runs it (dash, `bash --posix`, BusyBox ash). BusyBox and missing shells are skipped with a logged reason on machines without them. Names with spaces, quotes, `$()`, leading dashes, `:`, and newlines that try to forge entries. A symlinked folder, an unreadable entry mid-listing, a FIFO for `bytes`, ranges from both ends, a file that shrinks mid-stream, rc-file output before the marker.
- **Server path.** A stub `ssh` on `PATH` runs the remote command locally. It covers framing, ranges, aborts (the child is gone after the client disconnects), the queues and `host-ended`. The real `ssh` against a socket with no master covers the 255 path without a network.
- **Real SSH.** When `/usr/sbin/sshd` can run as this user, a test starts one on loopback with a temp host key and `MaxSessions 3`, opens a master at `<temp home>/.ssh/4242`, and runs hello, list, read, write and a conflict, a byte range, search, a refused session that must not count as ended, and `kill -9` of the master. Otherwise it's skipped with a logged reason.
- **The test host.** Only the bench and the app pass in step 6.

## Testing rules

- Dev servers in this checkout always get `--home-dir <checkout>/t3code/.t3`. Without it the main checkout defaults to `~/.t3`. Seed it with `vp run migrate-dev-db` (a read-only copy of real data) when real threads help.
- Never touch the live T3 (its port, its checkout, `~/.t3/userdata`). Warp bundles built here go in a new folder under `warp/target/t3-bundle`, leaving `current` and `live` alone.
- On the test host, read and write only inside `/tmp/t3-ssh-links`. No sudo, no installs. Keep connections few, since it drops bursts of new ones. Leave `hello.txt` holding `Hello, World`.
- Every direct command on the remote, every push and every `gh` command that changes GitHub gets a second agent's review before it runs.

## Known limits

- Links from a terminal block open on the session Warp reports for that block, after the host name check under Results.
- A save compares versions just before writing, not atomically, on both backends.
- A file over 1 MiB opens read-only in the large-text viewer, as upstream does today.
- BusyBox remotes are only tested where BusyBox is installed. This Mac has none.
- fish as the remote login shell is untested.
- Unsaved edits live in memory. The web app asks before a reload or close while any are unsaved, but the desktop app doesn't, since its window doesn't handle Electron's `will-prevent-unload` yet.
- Case-insensitive name search outside an fff index folds ASCII letters only, so `À` doesn't find `à.txt`.
- A host whose `uname -n` has characters outside `[A-Za-z0-9._-]` can't be used. Its `hello` fails and isn't cached, so each scan tries it again.
- SSH HTML previews reload, losing their scroll, when a turn ends or an agent writes on that host.

## Results

Built Nov 20, 2026, in 37 commits on `warp-files-anywhere` (152 files, +12,985 −3,068), each step reviewed by an xHigh agent and its findings fixed before the next built on it.

How it differs from the plan above:

- The script's answers grew so short output is detected: `read` answers `file <writable> <size> <count> <version>`, a conflict `conflict <count|-> <version>`, and `stat` ends with `end`. Every request starts with the op, the mtime tool and a search timeout. `find` answers `d|f <path>` and takes a name or path mode. `grep` takes letter flags, and `rg` marks each match with bytes 1 and 2, so match ranges come from rg's own engine and no user regex ever runs in the server.
- Local exact `host-file` claims reuse `media-file-exact`, which pins the file's identity. Only the folder claim is new. Over SSH, a folder claim also refuses symlinked files and files whose real folder isn't under the claim's.
- `/api/warp/ssh/resolve-paths` also takes the block's `hostname`, and answers 410 when it isn't the host's `uname -n`, so output from `ssh a` can't open on `ssh b` in the same pane.
- Tabs store the live host's label once T3 sees it, and a link's own label never replaces it. The MCP tools refuse a link whose label isn't its host's.
- `t3-ssh` links are built and parsed in one place, `t3code/packages/shared/src/sshFileLink.ts`.
- The MCP tools are deferred behind `tool_search`. The tool list grows from 49,736 to 52,152 bytes, so CI's context-budget check needs the `agent-context-increase` label.

Tests:

- **Server:** the files service, script, SSH registry, assets, HTTP routes, auth and MCP tools. The script runs through bash, zsh, dash, ksh, csh and tcsh as login shells, with dash and `bash --posix` as `sh`. A stub `ssh` covers framing, ranges, aborts and the queues. A loopback `sshd` with `MaxSessions 3` covers a real master: refusals that aren't an ended session, `kill -9` of the master, and a replaced master.
- **Web:** unit and browser tests for tabs and their migration, `openFile`, saves and conflicts, the tree, SSH labels, ended sessions and links.
- **Evals:** four `mcp-tool-use` cases. Only the free `--dry-run` and `--context` modes ran, since this checkout has no API key.
- **Bench:** `surface.mjs links` passes 28 of 28 on an isolated server with `BENCH_SSH_HOST` set to the test host: 13 local checks and 15 over SSH, from Cmd+click through both conflicts, `..` to `/`, the host picker, an ended session, and "Open in the current session".
- **Real app:** a local pass covered the tree to `/`, every preview kind, saves, both conflict buttons, search, reload and reopen. An SSH pass covered every preview kind on the host, saves, the tree, the host picker, Copy path, search, mentions and the ended session.
- **Agents in the real app:** on the test host, a supervised Haiku thread read a mentioned file through `t3_files_read`, and its `t3_files_write` was refused for lacking full access, as designed. Against a throwaway `sshd` on this Mac's loopback, a full-access Haiku thread read and saved through the tools. The panel showed its new line, and a second write with a stale version got the conflict and asked before retrying. Writes through a full-access agent weren't run on the test host, since that agent could also use its own shell there.

Found while testing:

- In a Warpified SSH session, Warp runs hidden commands right after each prompt, and a line typed in that moment is lost. The bench waits for them to finish. Someone typing fast could hit it too. It's Warp's behaviour, outside this branch.
- Browser automation that doesn't hold Cmd through the click can't open Warp's links, but a real Cmd+click does.
