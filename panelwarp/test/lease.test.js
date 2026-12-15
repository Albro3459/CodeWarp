const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const { test } = require('node:test');
const { WebSocket, WebSocketServer } = require('ws');
const { startServer } = require('../server');

const TOKEN = 'f'.repeat(64);
const DETACH_TIMEOUT_MS = 300;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Polls `check` until it holds or `ms` pass
async function until(check, what, ms = 5000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

async function setup(t, options = {}) {
  const logs = [];
  const server = await startServer({
    bundleDir: __dirname,
    token: TOKEN,
    detachTimeoutMs: DETACH_TIMEOUT_MS,
    log: (line) => logs.push(line),
    ...options,
  });
  const sockets = [];
  t.after(() => {
    for (const socket of sockets) socket.terminate();
    server.close();
  });
  const connect = async (url) => {
    const socket = new WebSocket(url);
    sockets.push(socket);
    await once(socket, 'open');
    return socket;
  };
  const leaseUrl = server.ptyBaseUrl.replace('/create?', '/lease?');
  // A pane's shell, left detached once its page goes
  const detachedShell = async (pane) => {
    const before = server.stats().sessions;
    const page = await connect(`${server.ptyBaseUrl}&shell=zsh&pane=${pane}`);
    await until(() => server.stats().sessions === before + 1, `${pane}'s shell`);
    page.close();
    await until(() => server.stats().attached === 0, `${pane} to detach`);
  };
  const lease = async (panes) => {
    const socket = await connect(leaseUrl);
    socket.send(JSON.stringify({ panes }));
    return socket;
  };
  return { server, logs, connect, leaseUrl, detachedShell, lease };
}

// Whether a shell's pane timed out: its pid is logged when it's closed
const timedOut = (logs) => logs.filter((line) => line.includes('not reattached')).length;

test('a detached shell an open lease lists outlives the timeout, and times out once a new list drops it', { timeout: 10000 }, async (t) => {
  const { server, logs, detachedShell, lease } = await setup(t);
  const leased = await lease(['aa', 'bb']);
  await detachedShell('aa');
  await detachedShell('cc');
  await until(() => timedOut(logs) === 1, 'the unlisted shell to time out');
  await sleep(DETACH_TIMEOUT_MS * 2);
  assert.equal(server.stats().sessions, 1);

  // The page's keepalive changes nothing
  leased.send('{}');
  await sleep(DETACH_TIMEOUT_MS * 2);
  assert.equal(server.stats().sessions, 1);

  leased.send(JSON.stringify({ panes: ['bb'] }));
  await until(() => server.stats().sessions === 0, 'the dropped pane to time out');
});

test('a lease reopened within the timeout, with its list resent, keeps the shell', { timeout: 10000 }, async (t) => {
  const { server, logs, detachedShell, lease } = await setup(t);
  const first = await lease(['aa']);
  await detachedShell('aa');
  first.close();
  await once(first, 'close');
  // The page reconnects within the timeout and sends its last list again
  await lease(['aa']);
  await sleep(DETACH_TIMEOUT_MS * 3);
  assert.equal(server.stats().sessions, 1);
  assert.equal(timedOut(logs), 0);
});

test('a shell times out once the last lease that lists it closes', { timeout: 10000 }, async (t) => {
  const { server, detachedShell, lease } = await setup(t);
  const one = await lease(['aa']);
  const other = await lease(['aa']);
  await detachedShell('aa');
  one.close();
  await sleep(DETACH_TIMEOUT_MS * 2);
  assert.equal(server.stats().sessions, 1);
  other.close();
  await until(() => server.stats().sessions === 0, 'the shell to time out');
});

test('each list goes on to the previous builds, and a build that refuses /lease leaves the lease working', { timeout: 10000 }, async (t) => {
  // A previous build with /lease, which records what it's sent
  const received = [];
  const previous = http.createServer();
  const previousWss = new WebSocketServer({ noServer: true });
  previous.on('upgrade', (req, socket, head) => {
    // It has no shell for a pane this build asks it for
    if (!req.url.startsWith('/lease')) return socket.destroy();
    previousWss.handleUpgrade(req, socket, head, (ws) => {
      received.push({ url: req.url, messages: [] });
      const entry = received.at(-1);
      ws.on('message', (data) => entry.messages.push(data.toString()));
      ws.on('close', () => (entry.closed = true));
    });
  });
  // A stage 1 build, set up like its server.js: a ws server with the /create path, which answers
  // 400 to /lease
  const stage1 = http.createServer();
  const stage1Upgrades = [];
  stage1.on('upgrade', (req) => stage1Upgrades.push(req.url));
  const stage1Wss = new WebSocketServer({ server: stage1, path: '/create' });
  stage1Wss.on('connection', (ws) => ws.close());
  const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await Promise.all([listen(previous), listen(stage1)]);
  t.after(() => {
    for (const client of previousWss.clients) client.terminate();
    previous.close();
    stage1Wss.close();
    stage1.close();
  });

  const { server, detachedShell, lease } = await setup(t, {
    previousHosts: [
      { pid: process.pid, ptyBaseUrl: `ws://127.0.0.1:${previous.address().port}/create?token=old` },
      { pid: process.pid, ptyBaseUrl: `ws://127.0.0.1:${stage1.address().port}/create?token=stage1` },
    ],
  });
  const leased = await lease(['aa']);
  await until(() => received[0]?.messages.length === 1, 'the list to reach the previous build');
  leased.send('{}');
  // Only pane ids go on
  leased.send(JSON.stringify({ panes: ['aa', 'bb', 'not a pane', 7] }));
  await until(() => received[0].messages.length === 2, 'the second list');
  assert.deepEqual(received[0], {
    url: '/lease?token=old&forwarded=1',
    messages: ['{"panes":["aa"]}', '{"panes":["aa","bb"]}'],
  });
  assert.deepEqual(stage1Upgrades, ['/lease?token=stage1&forwarded=1']);
  stage1Upgrades.length = 0;

  // The refusal leaves this build's lease alone
  await detachedShell('aa');
  await sleep(DETACH_TIMEOUT_MS * 2);
  assert.equal(server.stats().sessions, 1);
  // Asked for the pane's shell, which it didn't have
  assert.deepEqual(stage1Upgrades.map((url) => url.split('?')[0]), ['/create']);

  leased.close();
  await until(() => received[0].closed === true, 'the forwarded lease to close');
});

const status = (url, options) =>
  new Promise((resolve) => {
    const socket = new WebSocket(url, options);
    socket.on('unexpected-response', (_req, res) => {
      resolve(res.statusCode);
      socket.terminate();
    });
    socket.on('open', () => {
      resolve('open');
      socket.terminate();
    });
    socket.on('error', () => {});
  });

test('one upgrade handler routes /create, /lease and /control, and refuses other paths and missing tokens', { timeout: 10000 }, async (t) => {
  const { server, connect, leaseUrl } = await setup(t);
  const base = server.ptyBaseUrl.split('?')[0].replace('/create', '');
  assert.equal(await status(`${base}/create?shell=zsh`), 401);
  assert.equal(await status(`${base}/lease`), 401);
  assert.equal(await status(`${base}/lease?token=${'0'.repeat(64)}`), 401);
  assert.equal(await status(`${base}/control`), 401);
  assert.equal(await status(`${base}/control?token=${'0'.repeat(64)}`), 401);
  assert.equal(await status(`${base}/other?token=${TOKEN}`), 404);
  assert.equal(await status(leaseUrl), 'open');
  assert.equal(await status(`${base}/control?token=${TOKEN}`), 'open');
  // Neither starts a shell
  await sleep(100);
  assert.equal(server.stats().sessions, 0);
  await connect(`${server.ptyBaseUrl}&shell=zsh`);
  await until(() => server.stats().sessions === 1, 'the shell');
});

test('without a token, the dev page can lease but never reach /control', { timeout: 10000 }, async (t) => {
  const server = await startServer({ bundleDir: __dirname, log: () => {} });
  t.after(() => server.close());
  const base = server.ptyBaseUrl.split('?')[0].replace('/create', '');
  assert.equal(await status(`${base}/lease`, { origin: server.staticOrigin }), 'open');
  assert.equal(await status(`${base}/control`, { origin: server.staticOrigin }), 401);
});

test('a request target that URL parsing refuses gets a 404, and the daemon keeps running', { timeout: 10000 }, async (t) => {
  const { server, connect } = await setup(t);
  const { port } = new URL(server.ptyBaseUrl);
  const response = await new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), '127.0.0.1');
    let text = '';
    socket.on('data', (data) => (text += data));
    socket.on('end', () => resolve(text));
    socket.on('error', reject);
    socket.write(
      'GET http://a:99999/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
  });
  assert.match(response, /^HTTP\/1\.1 404 /);
  await connect(server.ptyBaseUrl.replace('/create?', '/lease?'));
});

test('an open lease counts as activity, so the daemon stays up for a page with no shells', { timeout: 10000 }, async (t) => {
  const { server, lease } = await setup(t);
  const leased = await lease([]);
  await sleep(100);
  const asked = Date.now();
  assert.ok(server.stats().lastActivity >= asked);
  leased.close();
  await once(leased, 'close');
  // Back to when the lease connected
  await until(() => server.stats().lastActivity < asked, 'the lease to stop counting');
});

test('a lease forwarded to a previous build keeps its detached shells, and leaves it free to exit without any', { timeout: 10000 }, async (t) => {
  const old = await setup(t);
  const current = await setup(t, { previousHosts: [{ pid: process.pid, ptyBaseUrl: old.server.ptyBaseUrl }] });
  await old.detachedShell('aa');
  const before = old.server.stats().lastActivity;
  const leased = await current.lease(['aa']);
  await sleep(DETACH_TIMEOUT_MS * 2);
  assert.equal(old.server.stats().sessions, 1);
  assert.equal(old.server.stats().lastActivity, before);
  assert.ok(current.server.stats().lastActivity > before);

  // The page closed the pane
  leased.send('{"panes":[]}');
  await until(() => old.server.stats().sessions === 0, 'the dropped pane to time out');
  assert.equal(old.server.stats().lastActivity, before);
  assert.equal(leased.readyState, WebSocket.OPEN);
});
