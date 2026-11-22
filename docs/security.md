# How T3 guards Warp's routes and files

Line numbers are for T3 Code v0.1.11.

## Warp's routes

- **Warp runs with the user's full T3 session.** The host page and the wasm load from `/api/warp/` on T3's own origin, so Warp's code can call any T3 API as the user, and so can a bug in Warp or a bad bundle. That's fine on the user's own machines. Revisit it before anyone else uses this.
- **The daemon token never reaches the browser.** T3 builds the `/pty` upstream URL from the daemon's own URL, which carries the token, and drops any `token`, `wsTicket` or `dpop` the client sends (`WarpHttp.ts:19`, `:215-218`). `/lease` and `/control` are daemon paths T3's server connects to, and only `/lease` has a browser route.
- **A page can lease any pane id it knows** and keep that shell alive. Pages can already take over panes by id, so this stays within the existing trust boundary.
- **The draft route can only close this page's shells of a thread the server doesn't know,** and it checks the id against the `ThreadId` schema. A page can already end any shell whose pane id it knows, so this stays within the existing trust boundary.
- **Other pages on the same site can't use the session cookie.** The cookie is `SameSite=Lax` (`t3code/apps/server/src/auth/http.ts:210`), so a browser attaches it to requests from a sibling subdomain or another port. Every Warp route and socket authenticates through `authenticateMediaRequest` (`auth/http.ts:168`), which falls through to the cookie check unless the request carries a `wsTicket` (`auth/EnvironmentAuth.ts:1582`). That check refuses a cookie whose `Origin` is anything but this server's host, `X-Forwarded-Host`, a same-origin `Sec-Fetch-Site` or a trusted app origin (`auth/EnvironmentAuth.ts:782-801`, `:876`). The trusted origins are the desktop app's `t3code://app` and `t3code-dev://app` (`t3code/apps/server/src/httpCors.ts:13`), the dev server and `T3CODE_DEV_ALLOWED_ORIGINS` (`auth/EnvironmentAuth.ts:860`), and CodeLaunch sets neither of the last two. Browsers send `Origin` on every POST, PUT and WebSocket upgrade, so those all get 401.
  - A request with no `Origin` passes, as T3's own same-origin GETs and non-browser clients send none. From another page that's a no-cors GET (`<script>`, `<img>`, `<link>`) or a navigation (a link, `window.open` or a GET form), and a navigation carries the cookie even from another site. Neither does harm:
    - The browser hides a subresource's response, and Warp's JSON and host page responses send `nosniff`, so they never run as a script or style.
    - A navigation only shows the user their own data. The host page replaces any `#pty_url=` hash with its own (`panelwarp/media/t3-host.html:97`), sends `cross-origin-opener-policy: same-origin` and can't be framed (`frame-ancestors 'self'`, `WarpHttp.ts:54`).
    - No Warp GET changes state beyond pruning old layouts and block files older than 30 days (`WarpBlocks.ts:130`).
  - A page can't add `X-Forwarded-Host` either. Custom headers need a CORS preflight, and T3's CORS answer allows no credentials outside dev (`t3code/apps/server/src/http.ts:283`). This holds only while nothing in front of T3 answers preflights with credentials. Cloudflare Access can answer them itself when CORS is set up on its app, and CodeLaunch's Access setup leaves CORS off (`CodeLaunch/SETUP.md:531`). Keep it off.
  - `WarpOrigin.test.ts` and the bench's "another origin cannot use the session cookie" check cover every route and socket.
- **Optional hardening:**
  - The PTY proxy forwards every param except `token`, `wsTicket` and `dpop` (`WarpHttp.ts:19`). An allow-list would be tighter.

## Files and SSH sessions

The file panel opens any file on T3's machine and on hosts with a Warp SSH session. The `Files` service (`t3code/apps/server/src/files/`) serves both, and every check below runs on the server.

| Request | Needs |
| --- | --- |
| Read, list or search on T3's machine | `filesystem:read` |
| Save on T3's machine, inside a project and outside its `.git` | `filesystem:write` |
| Save anywhere else on T3's machine | `filesystem:write` and `terminal:operate` |
| Anything on an SSH host, and the list of hosts | `terminal:operate`, plus the read or write scope |
| A `host-file` asset URL | The same as reading that file, checked when the URL is made |
| Warp's `settings.toml` and `keybindings.yaml` | Also the settings write scope |

- **These grant nothing a terminal doesn't.** Anyone with `terminal:operate` can already run any command in Warp, including `ssh` through the same sessions. Clients without terminal access keep upstream's rules.
- **Each rule runs in one place.** `requiredScopesForRpcCall` checks what the payload shows: the method and the host. The `Files` service checks the rest with the caller's scopes. A save on T3's machine resolves the real path first, so a symlink inside a project that points out of it still needs terminal access. The server also answers whether each file and folder is writable, and the client only uses that to show it.
- **T3's own files stay closed.** Every operation refuses T3's secrets and databases. Search refuses a root inside the secrets folder and drops any hit that resolves into a refused path.
- **Asset URLs reach one file.** HTML is the exception: it gets a claim on its folder, so its relative CSS and images load. That claim covers only preview file types and paths without a segment that starts with a dot. A page in the home folder or above it, such as `/`, gets a claim on that one file instead. Over SSH, a folder claim also refuses symlinked files and files whose real folder isn't under it.
- **SSH runs through Warp's own sessions.** T3 uses only sockets in `~/.ssh` that are named like Warp's (digits only) and owned by the server's user. Before every request it checks the socket is still the session it first saw: same device, inode, birth time and mtime. A pane that runs `ssh a`, `exit`, `ssh b` reuses one socket path, and this keeps a request for `a` from reaching `b`.
- **Nothing from a request goes on a command line.** T3 runs one fixed remote command with `-F none`. The POSIX `sh` script and its data go on stdin. A search query goes in as data too, and match ranges come from `rg`'s own markers, so no regex from a request runs in T3's server. Each host gets at most 3 requests and 2 byte streams at once.
- **Links open on the host that printed them.** `/api/warp/ssh/resolve-paths` checks the hostname Warp saw for the block against the session's `uname -n`, and answers 410 when they name different machines. A `t3-ssh://` link's `user@hostname` label never renames a tab.
- **Agents reach SSH hosts only through the `t3_files_*` tools.** The tools serve a thread on this server only, never an agent from a linked environment. Saving through them needs a full-access thread in default mode, or a full-access client, plus the version from a read. They refuse a link whose label isn't its host's. When a session ends, nothing moves on its own: the agent gets the live hosts with that label and has to pick one.
