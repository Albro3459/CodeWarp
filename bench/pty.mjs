// Checks T3's Warp PTY route (/api/warp/pty) from Node, without a browser. Usage:
//   node bench/pty.mjs flood     a shell runs `yes` while nothing reads: T3's memory stays flat,
//                                the shell pauses, and ctrl-c gets through
//   node bench/pty.mjs restart   holds a shell open while the dev server is restarted by hand,
//                                then reattaches to the same shell
// The cookie comes from the bench Chrome's session on the dev origin (see t3.mjs). Exits non-zero
// if a check fails
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MB, connectChrome, round, save, sleep, usage } from './lib.mjs';
import { WebSocket, T3_ORIGIN, daemonPid, ptyUrl, t3Cookie, t3ServerPid } from './t3.mjs';

const run = promisify(execFile);
const checks = [];
function expect(name, ok, detail) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`);
}

/** Opens a pane's socket. Resolves once the daemon has sent the session id, or on open for a
 * reattach by `session`, which the daemon answers with output only */
function openPane(cookie, params) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(ptyUrl({ shell: 'zsh', num_rows: 40, num_cols: 120, ...params }), {
      headers: { cookie, origin: T3_ORIGIN },
    });
    const pane = { ws, output: Buffer.alloc(0), received: 0, session: params.session ?? null, closed: null };
    if (params.session) ws.on('open', () => resolve(pane));
    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        const message = JSON.parse(data.toString());
        if (message?.session) {
          pane.session = message.session;
          resolve(pane);
        }
        return;
      }
      pane.received += data.length;
      // Only the tail is kept, enough to find a marker
      pane.output = Buffer.concat([pane.output, data]).subarray(-64 * 1024);
    });
    ws.on('close', (code, reason) => {
      pane.closed = { code, reason: reason.toString() };
    });
    ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.on('error', reject);
  });
}

const type = (pane, text) => pane.ws.send(Buffer.from(text), { binary: true });

/** Waits for `marker` (a string or a RegExp) in the pane's output and returns the time it took.
 * Markers are printed with printf, so the echo of the typed command does not match them */
async function waitFor(pane, marker, timeoutMs = 30000) {
  const started = performance.now();
  const found = () => (marker instanceof RegExp ? marker.test(pane.output.toString()) : pane.output.includes(marker));
  while (!found()) {
    if (performance.now() - started > timeoutMs) throw new Error(`no "${marker}" within ${timeoutMs} ms`);
    if (pane.closed) throw new Error(`socket closed (${pane.closed.code})`);
    await sleep(20);
  }
  return performance.now() - started;
}

/** The shell's pid, printed by the shell itself */
async function shellPid(pane) {
  type(pane, "printf 'pid-%s-pid\\n' $$\r");
  await waitFor(pane, /pid-\d+-pid/);
  return Number(/pid-(\d+)-pid/.exec(pane.output.toString())?.[1]);
}

async function childPid(parentPid, command) {
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,comm=']);
  const row = stdout
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(([, ppid, comm]) => Number(ppid) === parentPid && comm.endsWith(command));
  return row ? Number(row[0]) : null;
}

/** Fails without a session and with a client-supplied daemon token */
async function checkAuth(cookie) {
  const refused = await openPane('', {}).then(
    () => 'accepted',
    (error) => error.message,
  );
  expect('refuses a socket without a session', /HTTP 40[13]/.test(refused), refused);
  // T3's auth reads wsTicket itself. Stripping is covered by WarpHttp.test.ts, since the daemon
  // reads its own token first either way
  const pane = await openPane(cookie, { token: 'not-the-daemon-token' });
  expect("a client token doesn't block the connection", Boolean(pane.session), `session ${pane.session ? 'given' : 'missing'}`);
  // ws offers permessage-deflate by default, and frames waiting for zlib would hide from the pull rule
  expect('turns compression off', pane.ws.extensions === '', `extensions "${pane.ws.extensions}"`);
  pane.ws.send(JSON.stringify({ close: true }));
  pane.ws.close();
}

async function flood(cookie) {
  await checkAuth(cookie);
  const pane = await openPane(cookie, {});
  const shell = await shellPid(pane);
  const pids = () => [t3ServerPid(), daemonPid()];
  const memory = async () => {
    const [server, daemon] = pids();
    const all = await usage([server, daemon]);
    return { serverMB: all[server].footprint / MB, daemonMB: all[daemon].footprint / MB };
  };
  const before = await memory();
  type(pane, 'yes\r');
  while (pane.received < 4 * MB) await sleep(20);
  pane.ws.pause();
  const yesPid = await childPid(shell, 'yes');
  if (!yesPid) throw new Error('yes is not running');
  const samples = [];
  for (let second = 0; second <= 15; second++) {
    const [mem, yes] = await Promise.all([memory(), usage([yesPid])]);
    samples.push({ second, ...mem, yesCpu: yes[yesPid]?.cpu ?? null });
    await sleep(1000);
  }
  console.table(samples.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, round(v, 2)]))));
  const settled = samples.slice(3);
  const serverGrowth = Math.max(...settled.map((s) => s.serverMB)) - settled[0].serverMB;
  const daemonGrowth = Math.max(...settled.map((s) => s.daemonMB)) - settled[0].daemonMB;
  const yesCpu = settled.at(-1).yesCpu - settled[0].yesCpu;
  expect("T3's memory stays flat while nothing reads", serverGrowth < 10, `${round(serverGrowth)} MB over 12 s`);
  expect("the daemon's memory stays flat", daemonGrowth < 10, `${round(daemonGrowth)} MB over 12 s`);
  expect('the shell pauses', yesCpu < 0.25, `yes used ${round(yesCpu, 2)} s of CPU over 12 s`);

  const backlogStart = pane.received;
  type(pane, '\x03');
  type(pane, "printf 'pty%s\\n' -done\r");
  pane.ws.resume();
  const ctrlCMs = await waitFor(pane, 'pty-done');
  const drainedMB = (pane.received - backlogStart) / MB;
  expect('ctrl-c gets through once the client reads', ctrlCMs < 2000, `${round(ctrlCMs)} ms, ${round(drainedMB, 2)} MB drained`);
  pane.ws.send(JSON.stringify({ close: true }));
  pane.ws.close();
  return { before, samples, serverGrowth, daemonGrowth, yesCpu, ctrlCMs, drainedMB };
}

async function restart(cookie) {
  const pane = await openPane(cookie, {});
  const pid = await shellPid(pane);
  const { session } = pane;
  console.log(`shell ${pid} on session ${session}. Restart the dev server now`);
  while (!pane.closed) await sleep(200);
  console.log(`socket closed with ${pane.closed.code} ${pane.closed.reason}`);
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  expect('the shell keeps running while T3 is down', alive, `pid ${pid}`);
  // The page reconnects the same way: by the session id the daemon gave it
  let resumed = null;
  for (let attempt = 0; attempt < 600 && !resumed; attempt++) {
    resumed = await openPane(cookie, { session }).catch(() => null);
    if (!resumed) await sleep(1000);
  }
  if (!resumed) throw new Error('could not reconnect within 10 minutes');
  const again = await shellPid(resumed);
  expect('a reconnect gets the same shell back', again === pid, `pid ${again}, was ${pid}`);
  resumed.ws.send(JSON.stringify({ close: true }));
  resumed.ws.close();
  return { pid, closed: pane.closed };
}

const scenarios = { flood, restart };
const [name] = process.argv.slice(2);
if (!scenarios[name]) {
  console.error(`usage: node bench/pty.mjs <${Object.keys(scenarios).join('|')}>`);
  process.exit(2);
}
const chrome = await connectChrome();
const cookie = await t3Cookie(chrome);
await chrome.browser.close().catch(() => {});
let failed = false;
try {
  const result = await scenarios[name](cookie);
  save(`pty-${name}`, { scenario: `pty-${name}`, result, checks });
  failed = checks.some((check) => !check.ok);
} catch (error) {
  failed = true;
  console.error(error);
}
process.exit(failed ? 1 : 0);
