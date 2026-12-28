# Files in any folder and over SSH

T3's file panel opens any folder or file on T3's machine, and on any host with an `ssh` session in Warp. Both kinds work the same way:

- A folder tree, with `..` and breadcrumbs up to `/`
- Every preview T3 has, including HTML with its relative CSS and images
- Editing with autosave
- Name search, and "Search in folder" from a folder's menu
- Mentions, line comments and links in agent replies

There are several ways in:

- Cmd+click a path in Warp, locally or in a Warpified `ssh` session.
- Click a mention or a link in an agent's reply. Files open in a dialog over the chat, which can move them to the panel. Folders open in the panel.
- Pick a search result.
- Use the host picker in the panel header. It lists this machine and every live Warp SSH session, and opens the host's home folder.

## How it behaves

- **Saves check for changes first.** When a file changed since T3 read it, nothing is written. A banner offers "Discard my edits" or "Save mine over it". Files in projects get this check too.
- **A file T3 can't edit anymore** shows why, once a refresh finds it deleted, binary, over 1 MiB or unreadable. Unsaved edits stay on screen, under a strip that says why and offers to discard them.
- **SSH tabs** are named `user@hostname`. They re-read when the window gets focus, from the refresh button, when a turn ends, and after an agent saves on that host.
- **When an SSH session ends,** its tabs say so and keep unsaved edits. If a live session reaches the same machine, "Open in the current session" moves the edits there, and the first save runs the same check. Nothing moves without that click. Machines made from one image can share a `user@hostname`, so a session also has to match the machine ID T3 reads from the host's `/etc/machine-id`, SSH host keys or hardware UUID.
- **Agents:** mentions and line comments on SSH files carry a `t3-ssh://user@hostname/path?host=ssh-…` link. Agents follow it with the `t3_files_hosts`, `t3_files_list`, `t3_files_read`, `t3_files_search` and `t3_files_write` tools, which reach SSH hosts only. Agents use their own tools on T3's machine. Saving through `t3_files_write` needs a full-access thread.
- **Only Warp's own `ssh` sessions:** T3 reaches the sessions Warp's `ssh` wrapper starts, through the socket it keeps in `~/.ssh`. A plain `ssh` without the wrapper, `docker exec` and nested SSH aren't reached.

What each request needs, and how T3 keeps SSH requests on the right host, are in [security.md](security.md).

## Known limits

- A file over 1 MiB opens read-only, in full, on T3's machine and over SSH. An open one on an SSH host downloads again after each turn and each refresh.
- Copy path, in the tree or on a tab, gives `user@hostname:/path` for an SSH file. For a local file, the tree gives the full path and a tab gives the path inside the thread's folder.
- A save compares versions just before it writes, not atomically. On T3's machine, saves through T3 wait for each other, so only another program can write in between.
- The web app asks before a reload or close while edits are unsaved. The desktop app doesn't yet, since its window doesn't handle Electron's `will-prevent-unload`.
- Remote shells are tested under bash, zsh, dash, ksh, csh and tcsh. BusyBox and fish aren't tested.
- A host whose `uname -n` has characters outside `[A-Za-z0-9._-]` can't be opened.
- T3 records a host's machine ID on all its tabs once one of them shows while the session is live. Tabs whose session ended before then, or on a host with no `/etc/machine-id`, readable SSH host keys or hardware UUID, aren't offered another session. Clones that kept both the machine-id and the host keys share an ID, and new host keys change it.
- Search inside the thread's folder uses the project's index, like the file picker. Elsewhere, and on SSH hosts, it walks the folder: name search matches part of a name and ignores case only for ASCII letters, and both searches include files Git ignores. The Files tree shows only paths that contain the search text. The file picker also finds fuzzy matches.
- A folder lists its first 5,000 entries and says when there are more. Show more lists 5,000 more each time, up to 50,000.
- Expand all folders leaves links to folders closed, since links can loop. They open by hand.
- HTML previews reload on Refresh. On T3's machine they also reload when the page, or a CSS or script file it loaded, changes after an agent's command, so an edit made in another app shows after Refresh. SSH HTML previews reload when a turn ends or an agent saves on that host.
- Warp runs hidden commands in the shell, most often right after a prompt and while you type. An Enter pressed during one waits for the shell. So does an Enter pressed just as a command ends, when you typed the next one while it ran, for up to a second. Text typed during either wait is dropped, so the next command, typed right after Enter, can lose its first letters. Behind a hidden command at normal typing speed, that happened once in 525 tries. Scripts can also lose an Enter pressed within 50 ms of the last one. The bench waits for the shell to go idle before it types.

`node bench/surface.mjs links` checks it in the real app. With `BENCH_SSH_HOST` set it checks an SSH session too, and `BENCH_SSH_CONFIG` can point it at a throwaway `sshd` on loopback (see [bench/README.md](../bench/README.md)).
