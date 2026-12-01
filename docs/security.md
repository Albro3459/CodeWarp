# How T3 guards Warp's routes and files

CodeWarp keeps T3 Code's trust model, in [`t3code/SECURITY.md`](../t3code/SECURITY.md). T3 runs as your OS user, and a full-scope session, which pairing gives by default, can do anything you can, since it can open a terminal. So what matters is who can pair and reach the server:

- **Loopback by default.** `codewarp` listens on `127.0.0.1`. Your threads, files and terminals need a session, loopback included. A session comes from a one-time pairing code or from `codewarp auth session issue` on the server. An MCP sign-in you approve gives an outside agent a session that works only on `/mcp`, within the access you granted. Links a session makes, such as signed file links and guest shares, carry their own credential. `SECURITY.md` lists what's open without a session.
- **Your own network.** `--lan` serves plain HTTP to your LAN, Tailscale or other VPN. That's your call, the same as in T3: anyone who can watch that traffic can take a session, so use it on networks you trust.
- **Through a tunnel.** Cloudflare Tunnel with Cloudflare Access in front, locked to your own login, adds a sign-in before anyone reaches T3's pairing.

Everything below is about keeping Warp and the file panel inside that model. Line numbers are for T3 Code v0.1.11.

## Warp's routes

- **Warp runs with the page's T3 session.** The host page and the wasm load from `/api/warp/` on T3's own origin, so Warp's code can call any T3 API that session's scopes allow, and so can a bug in Warp or a bad bundle. Warp's routes need `terminal:operate`, which already opens a shell, so this adds no new authority. Warp's code is only as trustworthy as the release or checkout it comes from.
- **The daemon token never reaches the browser.** T3 builds the `/pty` upstream URL from the daemon's own URL, which carries the token, and drops any `token`, `wsTicket` or `dpop` the client sends (`WarpHttp.ts:19`, `:215-218`). `/lease` and `/control` are daemon paths T3's server connects to, and only `/lease` has a browser route.
- **A page can lease any pane id it knows** and keep that shell alive. Pages can already take over panes by id, so this stays within the existing trust boundary.
- **The draft route can only close this page's shells of a thread the server doesn't know,** and it checks the id against the `ThreadId` schema. A page can already end any shell whose pane id it knows, so this stays within the existing trust boundary.
- **Other pages on the same site can't use the session cookie.** The cookie is `SameSite=Lax` (`t3code/apps/server/src/auth/http.ts:210`), so a browser attaches it to requests from a sibling subdomain or another port. Every Warp route and socket authenticates through `authenticateMediaRequest` (`auth/http.ts:168`), which falls through to the cookie check unless the request carries a `wsTicket` (`auth/EnvironmentAuth.ts:1582`). That check refuses a cookie whose `Origin` is anything but this server's host, `X-Forwarded-Host`, a same-origin `Sec-Fetch-Site` or a trusted app origin (`auth/EnvironmentAuth.ts:782-801`, `:876`). The trusted origins are the desktop app's `t3code://app` and `t3code-dev://app` (`t3code/apps/server/src/httpCors.ts:13`), the dev server and `T3CODE_DEV_ALLOWED_ORIGINS` (`auth/EnvironmentAuth.ts:860`), and CodeLaunch sets neither of the last two. Browsers send `Origin` on every POST, PUT and WebSocket upgrade, so those all get 401.
  - A request with no `Origin` passes, as T3's own same-origin GETs and non-browser clients send none. From another page that's a no-cors GET (`<script>`, `<img>`, `<link>`) or a navigation (a link, `window.open` or a GET form), and a navigation carries the cookie even from another site. Neither does harm:
    - The browser hides a subresource's response, and Warp's JSON and host page responses send `nosniff`, so they never run as a script or style.
    - A navigation only shows the user their own data. The host page replaces any `#pty_url=` hash with its own (`panelwarp/media/t3-host.html:97`), sends `cross-origin-opener-policy: same-origin` and can't be framed (`frame-ancestors 'self'`, `WarpHttp.ts:54`).
    - Opening the host page starts Warp, and Warp starts a shell, so a site that sends you to `/api/warp/` opens a terminal tab. It can't type into it or read it. Otherwise no Warp GET changes state beyond pruning old layouts and block files older than 30 days (`WarpBlocks.ts:130`).
  - A page can't add `X-Forwarded-Host` either. Custom headers need a CORS preflight, and T3's CORS answer allows no credentials outside dev (`t3code/apps/server/src/http.ts:407`). This holds only while nothing in front of T3 answers preflights with credentials. Cloudflare Access can answer them itself when CORS is set up on its app, and CodeLaunch's Access setup leaves CORS off (`CodeLaunch/SETUP.md:531`). Keep it off.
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
- **T3's own files stay closed.** Every operation refuses T3's secrets and databases by their real path, so a symlink to one is refused too. Search refuses a root inside the secrets folder and drops any hit that resolves into a refused path.
- **Asset URLs reach one file.** HTML is the exception: it gets a claim on its folder, so its relative CSS and images load. That claim covers only preview file types and paths without a segment that starts with a dot. A page in the home folder or above it, such as `/`, gets a claim on that one file instead. Over SSH, a folder claim also refuses symlinked files and files whose real folder isn't under it.
- **A previewed page can't read the PDFs, images, HTML or media in its folder.** Previews run in a sandbox with an opaque origin. On a folder claim, the page's own requests get a CORS header only for CSS, scripts and fonts (`appendFilePreviewCors` in `t3code/apps/server/src/http.ts`), so its script can read those types and nothing else. A page from `~/Downloads` can't `fetch` the PDFs next to it and send them out. Images and media still load normally, but not with a `crossorigin` attribute, since that would let the page read them. Its URL is still a signed link like any asset URL, and the page can read it: for an hour it opens the folder's preview files to anyone who can reach T3. Through Cloudflare Access, that's only you.
- **SSH runs through Warp's own sessions.** T3 uses only sockets in `~/.ssh` that are named like Warp's (digits only) and owned by the server's user. Before every request it checks the socket is still the session it first saw: same device, inode, birth time and mtime. A pane that runs `ssh a`, `exit`, `ssh b` reuses one socket path, and this keeps a request for `a` from reaching `b`.
- **Nothing from a request goes on a command line.** T3 runs one fixed remote command with `-F none`. The POSIX `sh` script and its data go on stdin. A search query goes in as data too, and match ranges come from `rg`'s own markers, so no regex from a request runs in T3's server. Each host gets at most 3 requests and 2 byte streams at once.
- **Links open on the host that printed them.** `/api/warp/ssh/resolve-paths` checks the hostname Warp saw for the block against the session's `uname -n`, and answers 410 when they name different machines. A `t3-ssh://` link's `user@hostname` label never renames a tab.
- **Agents reach SSH hosts through the `t3_files_*` tools.** Agents on this server can list, read and search through them in any runtime mode, the same way they read files on T3's machine. Agents from a linked environment can't use them. Saving needs a full-access thread in default mode, plus the version from a read. They refuse a link whose label isn't its host's. When a session ends, nothing moves on its own: the agent gets a list of live hosts and has to pick one.
