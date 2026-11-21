# How T3 guards Warp's routes

Line numbers are for T3 Code v0.1.11.

- **The daemon token stays on T3's server for `/lease` and `/control`.** Both are daemon paths T3's server connects to, and only `/lease` has a browser route.
- **A page can lease any pane id it knows** and keep that shell alive. Pages can already take over panes by id, so this stays within the existing trust boundary.
- **The draft route can only close this page's shells of a thread the server doesn't know,** and it checks the id against the `ThreadId` schema. A page can already end any shell whose pane id it knows, so this stays within the existing trust boundary.
- **Other pages on the same site can't use the session cookie.** The cookie is `SameSite=Lax` (`t3code/apps/server/src/auth/http.ts:210`), so a browser attaches it to requests from a sibling subdomain or another port. Every Warp route and socket authenticates through `authenticateMediaRequest` (`auth/http.ts:168`), which falls through to the cookie check unless the request carries a `wsTicket` (`auth/EnvironmentAuth.ts:1582`). That check refuses a cookie whose `Origin` is anything but this server's host, `X-Forwarded-Host`, a same-origin `Sec-Fetch-Site` or a trusted app origin (`auth/EnvironmentAuth.ts:782-801`, `:876`). The trusted origins are the desktop app's `t3code://app` and `t3code-dev://app` (`t3code/apps/server/src/httpCors.ts:13`), the dev server and `T3CODE_DEV_ALLOWED_ORIGINS` (`:860`), and CodeLaunch sets neither of the last two. Browsers send `Origin` on every POST, PUT and WebSocket upgrade, so those all get 401.
  - A request with no `Origin` passes, as T3's own same-origin GETs and non-browser clients send none. From another page that's a no-cors GET (`<script>`, `<img>`, `<link>`) or a navigation (a link, `window.open` or a GET form), and a navigation carries the cookie even from another site. Neither does harm:
    - The browser hides a subresource's response, and Warp's JSON and host page responses send `nosniff`, so they never run as a script or style.
    - A navigation only shows the user their own data. The host page replaces any `#pty_url=` hash with its own (`panelwarp/media/t3-host.html:97`), sends `cross-origin-opener-policy: same-origin` and can't be framed (`frame-ancestors 'self'`, `WarpHttp.ts:54`).
    - No Warp GET changes state beyond pruning old layouts and block files older than 30 days (`WarpBlocks.ts:130`).
  - A page can't add `X-Forwarded-Host` either. Custom headers need a CORS preflight, and T3's CORS answer allows no credentials outside dev (`t3code/apps/server/src/http.ts:283`). This holds only while nothing in front of T3 answers preflights with credentials. Cloudflare Access can answer them itself when CORS is set up on its app, and CodeLaunch's Access setup leaves CORS off (`CodeLaunch/SETUP.md:531`). Keep it off.
  - `WarpOrigin.test.ts` and the bench's "another origin cannot use the session cookie" check cover every route and socket.
- **Optional hardening:**
  - The PTY proxy forwards every param except `token`, `wsTicket` and `dpop` (`WarpHttp.ts:19`). An allow-list would be tighter.
