// Local backend for Warp-on-web built with the `remote_tty` feature.
//
// PTY protocol (see warp app/src/terminal/remote_tty/event_loop.rs):
//   - client connects to ws://127.0.0.1:<ptyPort>/create?[token=T&]shell=S&num_rows=R&num_cols=C
//     [&shell_path=P][&default_cwd=D][&cwd=C][&pane=U][&thread=K][&page=G] (`shell` tells Warp
//     which bootstrap to use; the server runs `shell_path`, else its default shell; a restored tab
//     asks for `cwd`; `pane` is Warp's pane uuid, see "Adoption" below; `thread` is T3's thread and
//     `page` the browser tab showing it, see "Control")
//   - binary frames carry raw PTY bytes in both directions
//   - text frames from the client are JSON resize events: {width, height, width_px, height_px}
//     where width/height are columns/rows, or {"close": true} when the pane was closed for good
//     (the shell is ended)
//   - text frames from the server are JSON control messages: {"session": id}, {"exited": code}
//     (128 + the signal for a shell a signal ended, 1 for one that couldn't start),
//     "password_prompt" (see watchPasswordPrompts), {"adopt": ...} / "adopted" and "thread_closed"
//     (below)
// Lease: a page connects to ws://127.0.0.1:<ptyPort>/lease?[token=T] and sends {"panes": [...]},
// every pane id in its saved layout, again after every save. A detached shell whose pane an open
// lease lists has no timeout, so a page keeps the shells of its threads that have no socket. `{}`
// is a keepalive. Each list is also sent on to the previous builds' PTY hosts, over a lease with
// `forwarded=1`. That lease keeps their shells, but a host with none left still exits
// Control: only T3's server connects to ws://127.0.0.1:<ptyPort>/control?token=T, never a page, and
// never without the token. It sends {"closeThread": {"thread": key, "page"?: id}} and gets
// {"closed": [pane, ...]} back once those shells have exited: every shell spawned or adopted with
// `thread=<key>` is killed, only those last spawned or adopted with `page=<id>` when `page` is given
// (a discarded draft), and its page gets "thread_closed" after the shell's last output, then the
// usual {"exited": code}. Previous builds get the same message, and their panes are in the answer.
// A build from before `page` refuses it, so it closes nothing there. A page reattaching with `session=` to a shell that ended in the last
// ENDED_SESSION_MS gets those last messages instead of a 404
// Adoption: shells outlive the page (daemon.js keeps this server running across VS Code window
// reloads). When a reloaded page asks for a pane whose shell is still running and detached, it
// gets that shell instead of a new one: {"adopt": {"session", "session_ids"}}, the shell's
// recorded output (shellRecorder.js), then "adopted".
// Warp writes its own shell bootstrap over the socket, so we only spawn the shell (see shellLaunch).
//
// Auth: with a token (T3, the VS Code extension and `node server.js <bundle>` always have one),
// every PTY connection must carry ?token=<token>. A direct startServer call without one only
// accepts connections from the dev page's own origin, since browsers let any website open
// WebSockets to localhost.
//
// The static server serves Warp's web bundle (mirroring warp's crates/serve-wasm routes) plus
// media/host.html as the page. It holds no secrets: the token only ever travels in the page URL's
// fragment, which browsers never send to the server.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { pipeline } = require('stream');
const { execFile } = require('child_process');
const { WebSocket, WebSocketServer } = require('ws');
// node-pty is native code: loaded only in the PTY host (on the first spawn), never in VS Code's
// extension host, which shares its process with other extensions (e.g. Claude Code) and loads
// this file for shellLaunch/wasmEtag. Replacing the extension under a loaded addon crashed it.
let pty;
const { ShellRecorder } = require('./shellRecorder');

const HOST = '127.0.0.1';

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const HOST_PAGE = path.join(__dirname, 'media', 'host.html');
// Warp normally loads fallback fonts (e.g. ⌘⇧⌥ from Noto Sans Symbols 2) from app.warp.dev, which
// CORS blocks for us; our Warp build requests them from this server instead.
const FALLBACK_FONTS_PREFIX = '/assets/client/static/fallback-fonts/';
const FALLBACK_FONTS_DIR = path.join(__dirname, 'media', 'fallback-fonts');

// A shell whose page disconnected (sleep, network change) waits this long for it to reattach,
// buffering up to DETACHED_BUFFER_BYTES of output meanwhile.
const DETACHED_TIMEOUT_MS = 10 * 60 * 1000;
const PANE = /^[0-9a-f]{1,64}$/;
// How long a page asking for a pane waits for the page that still has it to let go. A reloaded
// page (T3's "Reload Warp", a page reload) can connect before its old socket has closed
const DETACH_WAIT_MS = 1500;
const DETACHED_BUFFER_BYTES = 2 * 1024 * 1024;
// A page whose socket was down when its shell ended still gets the exit when it reattaches
const ENDED_SESSION_MS = 5 * 60 * 1000;
// A shell of a closed thread that hasn't exited after SIGHUP gets SIGKILL this long after
const CLOSE_GRACE_MS = 2000;
// How long closing a thread waits for each previous build's answer, which comes once its shells
// have exited
const CONTROL_FORWARD_TIMEOUT_MS = CLOSE_GRACE_MS + 3000;

// PTY reads (1 KB at most on macOS) that arrive together go out as one frame, since the page
// handles each frame as its own task. After a quiet spell a frame leaves on the next event loop
// turn, so a key echo isn't held back. While output streams (the last frame left under
// FRAME_WAIT_MS ago) it waits up to FRAME_WAIT_MS to fill up, as programs that print line by line
// write a few bytes at a time. Frames stay under MAX_FRAME_BYTES so the page never parses a huge
// one in one go
const MAX_FRAME_BYTES = 64 * 1024;
const FRAME_WAIT_MS = 2;

// A page that falls behind stops the PTY reads, so the kernel blocks the program like a real
// terminal does. The backlog counted here is what the host holds. The socket buffers on both
// ends hold a few MB more, so at the page's 17 MB/s or more ctrl-c shows within about half a
// second. Reading starts again once the backlog is under OUTPUT_LOW_WATER
const OUTPUT_HIGH_WATER = 1024 * 1024;
const OUTPUT_LOW_WATER = 256 * 1024;
// A shell that exits while its reads are paused has its unread output thrown away by node-pty
// 200 ms later, so a paused shell is checked this often and read to the end once it is gone
const PAUSED_EXIT_POLL_MS = 50;

/** `dir` if it's an absolute path to an existing directory. */
function existingDirectory(dir) {
  if (!dir || !path.isAbsolute(dir)) return null;
  try {
    return fs.statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

const isOpen = (ws) => ws?.readyState === 1; // WebSocket.OPEN

/** The T3 thread a page's pane belongs to (`thread=` in its URL), or null */
const threadTag = (url) => url.searchParams.get('thread') || null;
/** The browser tab a page's pane is in (`page=` in its URL), or null */
const pageTag = (url) => url.searchParams.get('page') || null;

/** Sends shell output in frames of up to MAX_FRAME_BYTES */
function sendFrames(ws, data, onSent) {
  for (let start = 0; start < data.length; start += MAX_FRAME_BYTES) {
    ws.send(data.subarray(start, start + MAX_FRAME_BYTES), { binary: true }, onSent);
  }
}

/** Keeps output for when the page reattaches, dropping the oldest past the cap */
function keepForReattach(session, data) {
  session.pending.push(data);
  session.pendingBytes += data.length;
  while (session.pendingBytes > DETACHED_BUFFER_BYTES && session.pending.length > 1) {
    session.pendingBytes -= session.pending.shift().length;
  }
}

/** Output the page hasn't taken yet: queued here, or not yet written to its socket */
const backlog = (session) => session.outBytes + (isOpen(session.ws) ? session.ws.bufferedAmount : 0);

/** Stops reading the PTY while the page is behind. A detached shell always reads (see
 * keepForReattach), and so does one that has exited, since nothing can block it any more */
function updateFlow(session) {
  const attached = isOpen(session.ws);
  if (!session.paused && attached && backlog(session) > OUTPUT_HIGH_WATER && isAlive(session.term.pid)) {
    session.paused = true;
    session.term.pause();
    session.exitWatch = setInterval(() => updateFlow(session), PAUSED_EXIT_POLL_MS);
    session.exitWatch.unref();
  } else if (
    session.paused &&
    (!attached || backlog(session) < OUTPUT_LOW_WATER || !isAlive(session.term.pid))
  ) {
    session.paused = false;
    clearInterval(session.exitWatch);
    session.term.resume();
  }
}

/** Sends the queued output as one frame (or a few past MAX_FRAME_BYTES), or keeps it if the page is gone */
function flushOutput(session) {
  // A flush that was scheduled must not fire later and cut the next frame short
  session.cancelFlush?.();
  session.cancelFlush = null;
  if (session.outBytes) {
    const data = session.out.length === 1 ? session.out[0] : Buffer.concat(session.out, session.outBytes);
    session.out = [];
    session.outBytes = 0;
    if (isOpen(session.ws)) {
      sendFrames(session.ws, data, session.onSent);
      session.lastFrameAt = performance.now();
    } else {
      keepForReattach(session, data);
    }
  }
  updateFlow(session);
}

/** Queues a PTY read for the page, joined with the reads around it */
function queueOutput(session, data) {
  if (!isOpen(session.ws)) {
    // Detached: what was queued for the page comes first
    flushOutput(session);
    keepForReattach(session, data);
    return;
  }
  if (session.outBytes + data.length > MAX_FRAME_BYTES) flushOutput(session);
  session.out.push(data);
  session.outBytes += data.length;
  if (session.outBytes >= MAX_FRAME_BYTES) {
    flushOutput(session);
  } else if (!session.cancelFlush) {
    const flush = () => flushOutput(session);
    if (performance.now() - session.lastFrameAt < FRAME_WAIT_MS) {
      const timer = setTimeout(flush, FRAME_WAIT_MS);
      session.cancelFlush = () => clearTimeout(timer);
    } else {
      // Reads that are ready now arrive in this turn, so a lone one leaves right after them
      const immediate = setImmediate(flush);
      session.cancelFlush = () => clearImmediate(immediate);
    }
  }
}

/** Sends a control message after the output before it */
function sendControl(session, message) {
  flushOutput(session);
  if (isOpen(session.ws)) session.ws.send(JSON.stringify(message));
}

/** A full-screen program redraws on a size change; an adopted one is nudged to (see adopt). */
const REDRAW_NUDGE_MS = 500;

const PASSWORD_POLL_MS = 1000;

/**
 * Tells the page when the running command shows a password prompt, for Warp's "needs input"
 * notification. Like desktop Warp's termios poller: echo off with line editing on is a password
 * prompt (full-screen apps turn both off, shells turn line editing off at their prompt). Only
 * checks while a command, not the shell, is in the foreground, and reports each command once.
 */
function watchPasswordPrompts(session, shellName) {
  const sttyFlag = process.platform === 'darwin' ? '-f' : '-F';
  let reported = null;
  let checking = false;
  const timer = setInterval(() => {
    let foreground;
    try {
      foreground = session.term.process;
    } catch {
      return;
    }
    if (!foreground || foreground === shellName) {
      reported = null;
      return;
    }
    if (foreground === reported || checking || !isOpen(session.ws)) return;
    checking = true;
    execFile('stty', ['-a', sttyFlag, session.term.ptsName], { timeout: 1000 }, (error, stdout) => {
      checking = false;
      if (error) return;
      const flags = stdout.split(/\s+/);
      if (flags.includes('-echo') && flags.includes('icanon') && isOpen(session.ws)) {
        reported = foreground;
        sendControl(session, 'password_prompt');
      }
    });
  }, PASSWORD_POLL_MS);
  timer.unref();
  return timer;
}

/** The static server's ETag for a file: changes whenever the file is rebuilt. */
const etagFor = (stat) => `"${stat.size}-${Math.round(stat.mtimeMs)}"`;

/** The wasm's current ETag, so the page can use its cached copy without asking first. */
function wasmEtag(bundleDir) {
  try {
    return etagFor(fs.statSync(servedFile(path.join(bundleDir, 'wasm', 'warp_bg.wasm')).file));
  } catch {
    return null;
  }
}

// The packaged extension ships large files brotli-compressed as `<file>.br` (scripts/package.sh)
// and lists each one's decoded size here, so the page can still show download progress.
const PRECOMPRESSED_LIST = path.join(__dirname, 'precompressed.json');
let precompressedSizes;
const decodedSize = (brFile) => {
  if (!precompressedSizes) {
    try {
      precompressedSizes = JSON.parse(fs.readFileSync(PRECOMPRESSED_LIST, 'utf8'));
    } catch {
      precompressedSizes = {};
    }
  }
  return precompressedSizes[path.relative(__dirname, brFile.slice(0, -3)).split(path.sep).join('/')];
};

/** The file to serve for `file`: itself, or its precompressed `.br` copy in the packaged extension. */
function servedFile(file) {
  if (fs.existsSync(file)) return { file, brotli: false };
  const br = `${file}.br`;
  return fs.existsSync(br) ? { file: br, brotli: true } : { file, brotli: false };
}

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
};

// node-pty's prebuilt spawn-helper ships without the executable bit on some installs.
function ensureSpawnHelperExecutable() {
  const helper = path.join(
    path.dirname(require.resolve('node-pty/package.json')),
    'prebuilds',
    `${process.platform}-${process.arch}`,
    'spawn-helper',
  );
  try {
    fs.chmodSync(helper, 0o755);
  } catch {
    // Not present for this platform; node-pty will report a real error if it's needed.
  }
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => resolve(server.address().port));
  });
}

// Bash keeps the user's history at full length until Warp's bootstrap has sourced their rc files,
// which then may set their own sizes (desktop Warp's sentinel, see `local_tty/unix.rs`).
const BASH_HISTORY_SIZE_SENTINEL = '57265949261';

/**
 * How to start `shell` for Warp, like desktop Warp does (`local_tty/shell.rs`): Warp's bootstrap
 * sources the zsh and bash startup files itself, so those start without them (otherwise they'd
 * run twice); fish reads its config itself. Warp types its init line prefixed with a space; the
 * flags keep such lines out of the history file. Unsupported shells fall back to zsh or bash.
 * @param {string} shell
 * @returns {{kind: 'zsh' | 'bash' | 'fish', file: string, args: string[], env: object}}
 */
function shellLaunch(shell) {
  const name = path.basename(shell).replace(/^-/, '');
  if (name === 'zsh') return { kind: 'zsh', file: shell, args: ['-l', '-g', '--no-rcs'], env: {} };
  if (name === 'bash') {
    return {
      kind: 'bash',
      file: shell,
      args: ['--noprofile', '--norc'],
      env: {
        HISTFILESIZE: BASH_HISTORY_SIZE_SENTINEL,
        HISTSIZE: BASH_HISTORY_SIZE_SENTINEL,
        WARP_INITIAL_HISTFILESIZE: BASH_HISTORY_SIZE_SENTINEL,
        WARP_INITIAL_HISTSIZE: BASH_HISTORY_SIZE_SENTINEL,
      },
    };
  }
  // no-mark-prompt: fish's OSC 133 marks confuse Warp (desktop passes it too).
  if (name === 'fish') return { kind: 'fish', file: shell, args: ['--login', '-f', 'no-mark-prompt'], env: {} };
  return fs.existsSync('/bin/zsh') ? shellLaunch('/bin/zsh') : shellLaunch('/bin/bash');
}

/**
 * Starts the PTY WebSocket server and the static bundle server.
 * @param {{bundleDir: string, token?: string, ptyPort?: number, staticPort?: number,
 *          cwd?: string, shell?: string, log?: (msg: string) => void, detachTimeoutMs?: number}} options
 */
async function startServer({
  bundleDir,
  token,
  ptyPort = 0,
  staticPort = 0,
  cwd = process.env.HOME,
  shell = process.env.SHELL || '/bin/zsh',
  log = console.log,
  // PTY hosts of earlier extension builds ({pid, ptyBaseUrl}) whose shells a page may still want.
  previousHosts = [],
  detachTimeoutMs = DETACHED_TIMEOUT_MS,
  endedSessionMs = ENDED_SESSION_MS,
}) {
  ensureSpawnHelperExecutable();
  const defaultLaunch = shellLaunch(shell);
  if (defaultLaunch.file !== shell) log(`${shell} isn't supported (zsh, bash or fish); using ${defaultLaunch.file}`);
  /** @type {Map<string, any>} id -> {id, pane, thread, page, term, ws, recorder, pending, pendingBytes, expiry, debug} */
  const sessions = new Map();
  /** @type {Map<string, {exitCode: number, threadClosed: boolean}>} sessions that ended in the last endedSessionMs */
  const ended = new Map();
  let devOrigins = new Set();
  /** When a page last asked for something (for the daemon's idle exit). */
  let lastActivity = Date.now();

  const isAuthorized = (req, pathname) => {
    // A page from the dev origin never closes threads
    if (!token) return pathname !== '/control' && devOrigins.has(req.headers.origin);
    const given = Buffer.from(new URL(req.url, 'http://localhost').searchParams.get('token') || '');
    const expected = Buffer.from(token);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  };

  const ptyHttp = http.createServer((req, res) => {
    // A request target like `//` doesn't parse, and a throw here ends the daemon with its shells
    const target = URL.canParse(req.url, 'http://localhost') ? new URL(req.url, 'http://localhost') : null;
    if (target?.pathname !== '/transfer') {
      res.writeHead(404).end();
      return;
    }
    const given = Buffer.from(req.headers.authorization || '');
    const expected = Buffer.from(`Bearer ${token}`);
    if (!token || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      req.resume();
      res.writeHead(401).end();
      return;
    }
    if (req.method !== 'POST') {
      req.resume();
      res.writeHead(405).end();
      return;
    }
    let bytes = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 128 * 1024) {
        if (!res.writableEnded) res.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      let panes;
      try {
        ({ panes } = JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        res.writeHead(400).end();
        return;
      }
      const paneId = /^[0-9a-f]{1,64}$/;
      if (!Array.isArray(panes) || panes.length > 512 || panes.some((pair) =>
        !pair || typeof pair.fromPaneId !== 'string' || !paneId.test(pair.fromPaneId) ||
        typeof pair.toPaneId !== 'string' || !paneId.test(pair.toPaneId))) {
        res.writeHead(400).end();
        return;
      }
      // No await between checking ownership and rotating identities: reconnect wins or transfer does
      const sources = new Map();
      const destinations = new Map();
      for (const { fromPaneId, toPaneId } of panes) {
        sources.set(fromPaneId, (sources.get(fromPaneId) || 0) + 1);
        destinations.set(toPaneId, (destinations.get(toPaneId) || 0) + 1);
      }
      const byPane = new Map();
      for (const session of sessions.values()) {
        const matches = byPane.get(session.pane) || [];
        matches.push(session);
        byPane.set(session.pane, matches);
      }
      let moved = 0;
      for (const { fromPaneId, toPaneId } of panes) {
        const matches = byPane.get(fromPaneId);
        if (sources.get(fromPaneId) !== 1 || destinations.get(toPaneId) !== 1 ||
            sources.has(toPaneId) || byPane.has(toPaneId) || matches?.length !== 1) continue;
        const session = matches[0];
        // A page still open, maybe in another browser, keeps its unloaded threads' detached shells
        // through its lease
        if (session.ws || isLeased(session.pane) || !session.recorder.replay()) continue;
        sessions.delete(session.id);
        session.id = crypto.randomBytes(16).toString('hex');
        session.pane = toPaneId;
        sessions.set(session.id, session);
        // Keep the original detached expiry timer until a destination page attaches
        moved++;
      }
      lastActivity = Date.now();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ moved }));
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  const leaseWss = new WebSocketServer({ noServer: true });
  const controlWss = new WebSocketServer({ noServer: true });
  // One upgrade handler for every path: a ws server with a path refuses all the others, so two of
  // them on one HTTP server would refuse each other's
  const socketPaths = new Map([
    ['/create', wss],
    ['/lease', leaseWss],
    ['/control', controlWss],
  ]);
  ptyHttp.on('upgrade', (req, socket, head) => {
    // A target URL can throw (`http://a:99999/`), and a throw here ends the daemon with its shells
    const pathname = req.url.split('?')[0];
    const target = socketPaths.get(pathname);
    const status = !target ? 404 : isAuthorized(req, pathname) ? null : 401;
    if (status) {
      if (status === 401) log(`rejected ${pathname} connection (origin: ${req.headers.origin || 'none'})`);
      socket.on('error', () => socket.destroy());
      socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    target.handleUpgrade(req, socket, head, (ws) => target.emit('connection', ws, req));
  });

  wss.on('connection', (ws, req) => {
    lastActivity = Date.now();
    const url = new URL(req.url, 'http://localhost');
    const resumeId = url.searchParams.get('session');
    if (resumeId) {
      const session = sessions.get(resumeId);
      const end = ended.get(resumeId);
      if (!session && end) {
        if (end.threadClosed) ws.send(JSON.stringify('thread_closed'));
        ws.send(JSON.stringify({ exited: end.exitCode }));
        ws.close(1000, 'shell exited');
        return;
      }
      if (!session) {
        log(`no session ${resumeId} to reattach to`);
        ws.send(JSON.stringify({ exited: 0 }));
        ws.close(4404, 'unknown session');
        return;
      }
      attach(session, ws);
      // The page gets what the shell printed while detached, so a later adoption needn't repeat it
      session.recorder.markSeen();
      log(`session ${session.term.pid} reattached`);
      return;
    }

    const pane = PANE.test(url.searchParams.get('pane') || '') ? url.searchParams.get('pane') : null;
    const attached = pane && [...sessions.values()].find((s) => s.pane === pane && s.ws);
    if (attached) {
      // The page talks right away (its size); kept until the pane's shell is settled
      const early = [];
      const keep = (data, isBinary) => early.push([data, isBinary]);
      ws.on('message', keep);
      waitForDetach(attached).then(() => {
        ws.off('message', keep);
        if (ws.readyState !== WebSocket.OPEN) return;
        connectPane(ws, url, pane);
        for (const [data, isBinary] of early) ws.emit('message', data, isBinary);
      });
      return;
    }
    connectPane(ws, url, pane);
  });

  async function waitForDetach(session) {
    const until = Date.now() + DETACH_WAIT_MS;
    while (session.ws && sessions.has(session.id) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  function connectPane(ws, url, pane) {
    if (pane) {
      // Another page (window) may show the same restored pane; only a detached shell is taken.
      const previous = [...sessions.values()].find((s) => s.pane === pane && !s.ws);
      if (previous && adopt(previous, ws)) {
        // Shells from before thread tags get their thread once it's shown. The shell now belongs
        // to the adopting page, whose discarded draft closes it
        previous.thread ??= threadTag(url);
        previous.page = pageTag(url);
        return;
      }
      if (previous) {
        log(`session ${previous.term.pid} can't be taken over; ending it`);
        previous.term.kill();
      }
      // After an update the pane's shell may still run in the previous build's PTY host.
      if (!previous && previousHosts.some((host) => isAlive(host.pid))) {
        // The page talks right away (its size); kept until it's clear who gets it.
        const early = [];
        const keep = (data, isBinary) => early.push([data, isBinary]);
        ws.on('message', keep);
        proxyToPreviousHost(ws, url).then((proxied) => {
          ws.off('message', keep);
          if (proxied) {
            for (const [data, isBinary] of early) proxied.send(data, { binary: isBinary });
            return;
          }
          if (ws.readyState !== WebSocket.OPEN) return;
          spawnShell(ws, url, pane);
          for (const [data, isBinary] of early) ws.emit('message', data, isBinary);
        });
        return;
      }
    }
    spawnShell(ws, url, pane);
  }

  function spawnShell(ws, url, pane) {

    const launch = url.searchParams.get('shell_path') ? shellLaunch(url.searchParams.get('shell_path')) : defaultLaunch;
    const rows = Number(url.searchParams.get('num_rows')) || 24;
    // A restored tab asks for the directory it was in; the page's default if that's gone.
    const sessionCwd =
      existingDirectory(url.searchParams.get('cwd')) || existingDirectory(url.searchParams.get('default_cwd')) || cwd;
    const cols = Number(url.searchParams.get('num_cols')) || 80;

    let term;
    try {
      // With no pty free, node-pty's macOS spawn closes a descriptor past the end of its array,
      // which can be any of the daemon's (node-pty #950). A pty taken between this check and the
      // spawn still gets there
      if (process.platform === 'darwin') {
        fs.closeSync(fs.openSync('/dev/ptmx', fs.constants.O_RDWR | fs.constants.O_NOCTTY));
      }
      pty ??= require('node-pty');
      term = pty.spawn(launch.file, launch.args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: sessionCwd,
        env: {
          ...process.env,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          HISTCONTROL: 'ignorespace',
          ...launch.env,
        },
        encoding: null,
      });
    } catch (e) {
      // A throw here would end the daemon and every shell in it. Warp shows the pane's shell as
      // exited and doesn't reconnect
      log(`couldn't start ${launch.file}: ${e.message}`);
      if (isOpen(ws)) {
        ws.send(JSON.stringify({ exited: 1 }));
        ws.close(1011, 'shell failed to start');
      }
      return;
    }
    const session = {
      id: crypto.randomBytes(16).toString('hex'),
      pane,
      thread: threadTag(url),
      page: pageTag(url),
      threadClosed: false,
      term,
      ws: null,
      recorder: new ShellRecorder(),
      pending: [],
      pendingBytes: 0,
      expiry: null,
      // Output for the attached page, not yet sent (see queueOutput)
      out: [],
      outBytes: 0,
      cancelFlush: null,
      lastFrameAt: 0,
      paused: false,
      exitWatch: null,
    };
    session.onSent = () => updateFlow(session);
    sessions.set(session.id, session);
    log(`session ${term.pid}: ${launch.file} ${cols}x${rows} in ${sessionCwd}`);

    const debug = process.env.WARP_PANEL_DEBUG
      ? (dir, buf) => log(`${dir} ${buf.length}B ${JSON.stringify(buf.toString('utf8').slice(0, 160))}`)
      : () => {};

    term.onData((data) => {
      debug('pty->warp', data);
      session.recorder.record(data, isOpen(session.ws));
      queueOutput(session, data);
    });
    const passwordWatch = watchPasswordPrompts(session, path.basename(launch.file));
    term.onExit(({ exitCode: code, signal }) => {
      // node-pty reports 0 for a shell a signal ended. 128 + signal, as shells do, so Warp doesn't
      // show a clean exit
      const exitCode = signal ? 128 + signal : code;
      sessions.delete(session.id);
      clearTimeout(session.expiry);
      clearInterval(passwordWatch);
      clearInterval(session.exitWatch);
      log(`session ${term.pid} exited (${exitCode}${signal ? `, signal ${signal}` : ''})`);
      ended.set(session.id, { exitCode, threadClosed: session.threadClosed });
      setTimeout(() => ended.delete(session.id), endedSessionMs).unref();
      if (isOpen(session.ws)) {
        // After the shell's last output, so a dying program's output doesn't land under Warp's banner
        if (session.threadClosed) sendControl(session, 'thread_closed');
        sendControl(session, { exited: exitCode });
        session.ws.close(1000, 'shell exited');
      }
    });

    session.debug = debug;
    attach(session, ws);
    sendControl(session, { session: session.id });
  }

  /** Page connections passed through to a previous PTY host. */
  const proxies = new Set();

  /**
   * Asks the previous builds' PTY hosts for the page's pane. A host that still has the shell
   * detached hands it over (its first message is `adopt`) and the connection is passed through;
   * one that doesn't starts a fresh shell (first message `session`), which is ended right away.
   * Resolves to the previous host's socket, or null.
   */
  async function proxyToPreviousHost(ws, url) {
    for (const host of previousHosts) {
      if (!isAlive(host.pid) || ws.readyState !== WebSocket.OPEN) continue;
      const target = new URL(host.ptyBaseUrl);
      for (const [name, value] of url.searchParams) if (name !== 'token') target.searchParams.set(name, value);
      const old = new WebSocket(target);
      // A handover's output can arrive together with its first message; kept until it's clear
      // the page gets it.
      const received = [];
      let deliver = (data, isBinary) => received.push([data, isBinary]);
      old.on('message', (data, isBinary) => deliver(data, isBinary));
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        old.once('message', done);
        old.once('error', done);
        old.once('close', done);
      });
      const first = received[0] && !received[0][1] ? received[0][0].toString() : null;
      let message = null;
      try {
        message = JSON.parse(first);
      } catch {}
      if (!message?.adopt || ws.readyState !== WebSocket.OPEN) {
        if (message?.session && old.readyState === WebSocket.OPEN) old.send(Buffer.from('exit\r'));
        old.close();
        continue;
      }
      log(`pane ${url.searchParams.get('pane')}: passing through to the previous PTY host ${host.pid}`);
      // The previous host's socket stands in for the PTY: its output is joined into frames, and
      // reading it stops while the page is behind, which in turn fills the previous host's send
      // buffer (a host with flow control then stops reading its PTY, an older one keeps growing)
      const relay = {
        ws,
        term: { pid: host.pid, pause: () => old.pause(), resume: () => old.resume() },
        pending: [],
        pendingBytes: 0,
        out: [],
        outBytes: 0,
        cancelFlush: null,
        lastFrameAt: 0,
        paused: false,
        exitWatch: null,
      };
      relay.onSent = () => updateFlow(relay);
      deliver = (data, isBinary) => {
        if (!isOpen(ws)) return;
        if (isBinary) {
          queueOutput(relay, data);
        } else {
          flushOutput(relay);
          ws.send(data, { binary: false });
        }
      };
      for (const [data, isBinary] of received) deliver(data, isBinary);
      ws.on('message', (data, isBinary) => {
        if (old.readyState === WebSocket.OPEN) old.send(data, { binary: isBinary });
      });
      proxies.add(relay);
      // The previous host keeps the shell detached for its own timeout when the page goes away.
      ws.on('close', () => {
        proxies.delete(relay);
        // A close handshake would wait behind output nobody reads any more
        old.terminate();
      });
      old.on('close', (code, reason) => {
        proxies.delete(relay);
        flushOutput(relay);
        if (ws.readyState === WebSocket.OPEN) ws.close(code >= 3000 && code < 5000 ? code : 1000, reason);
      });
      return old;
    }
    return null;
  }

  // Hands a reloaded page its pane's running shell (see "Adoption" at the top). Returns false if
  // the shell can't be taken over (it hadn't finished bootstrapping, or printed too much then).
  function adopt(session, ws) {
    const replay = session.recorder.replay();
    if (!replay) return false;
    ws.send(
      JSON.stringify({
        adopt: { session: session.id, session_ids: session.recorder.sessionIds, running: session.recorder.running },
      }),
    );
    // Counts toward the backlog once attached, so its frames also let the PTY reads resume
    sendFrames(ws, Buffer.concat(replay), session.onSent);
    session.recorder.markSeen();
    ws.send(JSON.stringify('adopted'));
    // The replay already has what was buffered while detached.
    session.pending = [];
    session.pendingBytes = 0;
    attach(session, ws);
    log(`session ${session.term.pid} taken over by a new page (${replay.reduce((n, c) => n + c.length, 0)} B replayed)`);
    if (session.recorder.running) {
      // The replay ends with a full-screen program's screen half drawn; a size change makes it
      // redraw (the page's own resize may not change the size).
      setTimeout(() => {
        try {
          const { cols, rows } = session.term;
          session.term.resize(cols + 1, rows);
          setTimeout(() => session.term.resize(cols, rows), 50);
        } catch {
          // The shell exited meanwhile.
        }
      }, REDRAW_NUDGE_MS);
    }
    return true;
  }

  // Connects a page to a shell. When the connection drops without the shell exiting (the
  // browser closes sockets on sleep or network changes), the shell keeps running so the page
  // can reattach; it's ended if nobody does within DETACHED_TIMEOUT_MS.
  function attach(session, ws) {
    if (session.ws && session.ws !== ws) session.ws.close(4000, 'replaced');
    session.ws = ws;
    clearTimeout(session.expiry);
    session.expiry = null;
    // Output queued for a replaced page goes to this one, then what was kept while detached
    for (const chunk of session.pending) session.out.push(chunk);
    session.outBytes += session.pendingBytes;
    session.pending = [];
    session.pendingBytes = 0;
    // Also reads the PTY again if it was paused for the previous page
    flushOutput(session);

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        session.debug('warp->pty', Buffer.from(data));
        session.recorder.input();
        session.term.write(Buffer.from(data));
        return;
      }
      try {
        const { width, height, close } = JSON.parse(data.toString());
        if (close === true) {
          // The pane was closed for good (after Warp's undo-close window): end the shell now
          // instead of keeping it for a reattach.
          log(`session ${session.term.pid} closed by the page`);
          session.term.kill();
          return;
        }
        if (width > 0 && height > 0) session.term.resize(width, height);
      } catch (e) {
        log(`bad control message: ${e.message}`);
      }
    });
    ws.on('close', (code) => {
      if (session.ws !== ws || !sessions.has(session.id)) return;
      session.ws = null;
      // Keeps what the page didn't get and reads the PTY again
      flushOutput(session);
      log(`session ${session.term.pid} disconnected (${code}); waiting for the page to reattach`);
      updateExpiry(session);
    });
  }

  /** The pane ids each open lease lists, and whether a newer build's PTY host forwards it */
  const leases = new Map();
  const isLeased = (pane) => [...leases.values()].some(({ panes }) => panes.has(pane));

  /** A detached shell times out unless an open lease lists its pane */
  function updateExpiry(session) {
    if (session.ws || !sessions.has(session.id)) return;
    if (session.pane && isLeased(session.pane)) {
      clearTimeout(session.expiry);
      session.expiry = null;
    } else if (!session.expiry) {
      session.expiry = setTimeout(() => {
        log(`session ${session.term.pid} not reattached; closing it`);
        session.term.kill();
      }, detachTimeoutMs);
    }
  }

  leaseWss.on('connection', (ws, req) => {
    const forwarded = new URL(req.url, 'http://localhost').searchParams.has('forwarded');
    if (!forwarded) lastActivity = Date.now();
    leases.set(ws, { panes: new Set(), forwarded });
    // Shells still in a previous build's PTY host get the list too. Builds from before the lease
    // refuse /lease (their ws server takes only /create), and their shells keep the usual timeout
    let list = null;
    const forwards = previousHosts
      .filter((host) => isAlive(host.pid))
      .map((host) => {
        const url = new URL(host.ptyBaseUrl);
        url.pathname = '/lease';
        url.searchParams.set('forwarded', '1');
        const forward = new WebSocket(url);
        forward.on('error', () => {});
        forward.on('open', () => list && forward.send(list));
        return forward;
      });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let panes;
      try {
        ({ panes } = JSON.parse(data.toString()));
      } catch {
        return;
      }
      // `{}`, the page's keepalive
      if (!Array.isArray(panes)) return;
      const listed = new Set(panes.filter((pane) => typeof pane === 'string' && PANE.test(pane)));
      leases.set(ws, { panes: listed, forwarded });
      for (const session of sessions.values()) updateExpiry(session);
      list = JSON.stringify({ panes: [...listed] });
      for (const forward of forwards) if (isOpen(forward)) forward.send(list);
    });
    ws.on('close', () => {
      leases.delete(ws);
      for (const session of sessions.values()) updateExpiry(session);
      for (const forward of forwards) forward.terminate();
    });
  });

  /** Kills every shell tagged with `thread`, and with `page` if given, as T3's own terminals are:
   * SIGHUP, then SIGKILL after CLOSE_GRACE_MS. Resolves to their pane ids once they have all exited */
  async function closeThread(thread, page) {
    const closing = [...sessions.values()].filter(
      (session) => session.thread === thread && (page === undefined || session.page === page),
    );
    log(`closing ${closing.length} shell(s) of thread ${thread}${page === undefined ? '' : ` in page ${page}`}`);
    await Promise.all(
      closing.map(
        (session) =>
          new Promise((resolve) => {
            session.threadClosed = true;
            const force = setTimeout(() => session.term.kill('SIGKILL'), CLOSE_GRACE_MS);
            session.term.onExit(() => {
              clearTimeout(force);
              resolve();
            });
            session.term.kill();
          }),
      ),
    );
    return closing.map((session) => session.pane).filter(Boolean);
  }

  /** Sends a control message on to a previous build and resolves to the panes it closed. A build
   * from before /control refuses it and has nothing to close */
  function forwardControl(host, message) {
    return new Promise((resolve) => {
      const url = new URL(host.ptyBaseUrl);
      url.pathname = '/control';
      const forward = new WebSocket(url);
      const done = (panes) => {
        clearTimeout(timer);
        forward.terminate();
        resolve(panes);
      };
      const timer = setTimeout(() => done([]), CONTROL_FORWARD_TIMEOUT_MS);
      forward.on('open', () => forward.send(message));
      forward.on('message', (data) => {
        try {
          const { closed } = JSON.parse(data.toString());
          done(Array.isArray(closed) ? closed.filter((pane) => typeof pane === 'string' && PANE.test(pane)) : []);
        } catch {
          done([]);
        }
      });
      forward.on('error', () => done([]));
      forward.on('close', () => done([]));
    });
  }

  controlWss.on('connection', (ws) => {
    ws.on('message', async (data, isBinary) => {
      let thread;
      let page;
      let unknownKeys = [];
      try {
        const { closeThread: args, ...others } = JSON.parse(data.toString());
        let rest;
        ({ thread, page, ...rest } = args);
        unknownKeys = [...Object.keys(others), ...Object.keys(rest)];
      } catch {}
      // A field this build doesn't know (a later build's) would narrow the close, so ignoring it
      // would close too much. Refused, it counts as nothing closed here
      if (
        isBinary ||
        typeof thread !== 'string' ||
        !thread ||
        (page !== undefined && (typeof page !== 'string' || !page)) ||
        unknownKeys.length
      ) {
        ws.close(1008, 'unknown message');
        return;
      }
      // A build forwards to every older one it knows, so a pane can come back twice
      const [closed, older] = await Promise.all([
        closeThread(thread, page),
        Promise.all(
          previousHosts.filter((host) => isAlive(host.pid)).map((host) => forwardControl(host, data.toString())),
        ),
      ]);
      if (isOpen(ws)) ws.send(JSON.stringify({ closed: [...new Set([...closed, ...older.flat()])] }));
    });
  });

  const staticHttp = http.createServer((req, res) => {
    lastActivity = Date.now();
    let pathname = null;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {}
    // A target that doesn't parse, or a NUL byte fs would throw on, would end the daemon's shells
    if (pathname === null || pathname.includes('\0')) {
      res.writeHead(400).end();
      return;
    }
    let file;
    if (pathname === '/') {
      file = HOST_PAGE;
    } else if (pathname.startsWith(FALLBACK_FONTS_PREFIX)) {
      file = path.join(FALLBACK_FONTS_DIR, pathname.slice(FALLBACK_FONTS_PREFIX.length));
      if (!file.startsWith(FALLBACK_FONTS_DIR + path.sep)) {
        res.writeHead(403).end();
        return;
      }
      // Most fallback families ship only a regular weight; Warp's bold requests get it too
      // (the same file, without a duplicate in the package).
      if (file.endsWith('-Bold.ttf') && !fs.existsSync(servedFile(file).file)) {
        file = file.replace(/-Bold\.ttf$/, '-Regular.ttf');
      }
    } else {
      const rel = pathname
        .replace(/^\/assets\/client\/wasm\//, '/wasm/')
        .replace(/^\/assets\/client\/static\//, '/assets/');
      file = path.join(bundleDir, rel);
      if (!file.startsWith(bundleDir + path.sep)) {
        res.writeHead(403).end();
        return;
      }
    }
    const served = servedFile(file);
    fs.stat(served.file, (statErr, stat) => {
      if (statErr || !stat.isFile()) {
        res.writeHead(404).end();
        return;
      }
      // Revalidate every load, but let the browser reuse its cached copy (304) while the file is
      // unchanged, so the ~100 MB wasm isn't downloaded again on every panel start.
      const etag = etagFor(stat);
      const headers = {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        ETag: etag,
      };
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, headers).end();
        return;
      }
      // A file gone since the stat, or a bad .br, ends this response instead of the daemon
      const send = (...transforms) =>
        pipeline(fs.createReadStream(served.file), ...transforms, res, () => {});
      if (!served.brotli) {
        res.writeHead(200, { ...headers, 'Content-Length': stat.size });
        send();
        return;
      }
      const size = decodedSize(served.file);
      if (size) headers['X-Decoded-Length'] = size;
      if (/\bbr\b/.test(req.headers['accept-encoding'] || '')) {
        res.writeHead(200, { ...headers, 'Content-Encoding': 'br', 'Content-Length': stat.size });
        send();
      } else {
        res.writeHead(200, size ? { ...headers, 'Content-Length': size } : headers);
        send(zlib.createBrotliDecompress());
      }
    });
  });

  const actualPtyPort = await listen(ptyHttp, ptyPort);
  // A preferred port that's taken falls back to a random one.
  const actualStaticPort = await listen(staticHttp, staticPort).catch(() => listen(staticHttp, 0));
  devOrigins = new Set([`http://${HOST}:${actualStaticPort}`, `http://localhost:${actualStaticPort}`]);

  // Warp reads `shell` to pick its bootstrap (see shellLaunch for the server's side).
  const ptyBaseUrl = `ws://${HOST}:${actualPtyPort}/create${token ? `?token=${token}` : ''}`;
  const ptyUrl = `${ptyBaseUrl}${token ? '&' : '?'}shell=${defaultLaunch.kind}`;
  return {
    pageUrl: `http://${HOST}:${actualStaticPort}/`,
    staticOrigin: `http://${HOST}:${actualStaticPort}`,
    ptyUrl,
    /** Without `shell`, for a page that picks its own shell (`shell`, `shell_path`). */
    ptyBaseUrl,
    wasmEtag: () => wasmEtag(bundleDir),
    /** Running shells, how many pages show one, and when a page last made a request. A page's open
     * lease counts as a request now, so a page whose shells all ended doesn't see the daemon exit.
     * A forwarded one doesn't, so a replaced daemon exits once its shells end */
    stats() {
      const all = [...sessions.values()];
      // A passed-through shell counts as one of ours.
      return {
        sessions: all.length + proxies.size,
        attached: all.filter((s) => isOpen(s.ws)).length + proxies.size,
        lastActivity: [...leases.values()].some(({ forwarded }) => !forwarded) ? Date.now() : lastActivity,
        /** Shell output held for pages, which pausing the reads keeps bounded */
        heldBytes: all.reduce((n, s) => n + backlog(s) + s.pendingBytes, 0) + [...proxies].reduce((n, p) => n + backlog(p), 0),
      };
    },
    /** Drops every page connection without ending the shells, like a network change does (tests). */
    dropConnections() {
      for (const { ws } of sessions.values()) ws?.terminate();
      for (const { ws } of proxies) ws.terminate();
    },
    close() {
      for (const { term, expiry } of sessions.values()) {
        clearTimeout(expiry);
        term.kill();
      }
      // Leases that close now find no shell to give a timer
      sessions.clear();
      for (const ws of leases.keys()) ws.terminate();
      for (const ws of controlWss.clients) ws.terminate();
      wss.close();
      leaseWss.close();
      controlWss.close();
      ptyHttp.close();
      staticHttp.close();
    },
  };
}

module.exports = { shellLaunch, startServer, wasmEtag };

if (require.main === module) {
  const bundleDir = path.resolve(process.argv[2] || '');
  if (!process.argv[2] || !fs.existsSync(path.join(bundleDir, 'wasm', 'warp.js'))) {
    console.error('usage: node server.js <path to warp wasm bundle dir>');
    process.exit(1);
  }
  startServer({
    bundleDir,
    // Without a token, any web page could frame the page and drive its shells
    token: process.env.WARP_PANEL_TOKEN || crypto.randomBytes(32).toString('hex'),
    ptyPort: Number(process.env.PTY_PORT || 3030),
    staticPort: Number(process.env.STATIC_PORT || 8080),
  }).then(({ pageUrl, ptyUrl }) => {
    console.log(`PTY backend: ${ptyUrl}`);
    console.log(`open ${pageUrl}#pty_url=${ptyUrl}`);
  });
}
