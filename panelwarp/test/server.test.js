const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { once, EventEmitter } = require('node:events');
const fs = require('node:fs');
const { test } = require('node:test');
const { WebSocket, WebSocketServer } = require('ws');
const { startServer } = require('../server');
const { fakeShellSetup, until } = require('./fakeShell');

// Control messages are text frames and shell bytes are binary ones, so each is kept with its type
const frame = (data, isBinary) => [data.toString(), isBinary];

test("a shell handed over by the previous build's PTY host reaches the page whole", { timeout: 10000 }, async (t) => {
  const handover = [
    JSON.stringify({ adopt: { session: 'abc', session_ids: ['42'], running: false } }),
    Buffer.from('bootstrap'),
    Buffer.from('prompt'),
    JSON.stringify('adopted'),
  ];
  // The previous host still has the pane's shell: it sends the whole handover at once, like
  // `adopt` in server.js, then the shell's output once the page has sent its size
  const previous = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let server;
  let page;
  t.after(() => {
    page?.terminate();
    for (const client of previous.clients) client.terminate();
    previous.close();
    server?.close();
  });
  await once(previous, 'listening');
  const fromPage = [];
  previous.on('connection', (ws) => {
    for (const message of handover) ws.send(message);
    ws.on('message', (data, isBinary) => {
      fromPage.push(frame(data, isBinary));
      ws.send(Buffer.from('later output'));
    });
  });
  server = await startServer({
    bundleDir: __dirname,
    token: 'f'.repeat(64),
    log: () => {},
    previousHosts: [{ pid: process.pid, ptyBaseUrl: `ws://127.0.0.1:${previous.address().port}/create` }],
  });
  page = new WebSocket(`${server.ptyBaseUrl}&shell=zsh&pane=abc123`);

  const size = JSON.stringify({ width: 80, height: 24 });
  page.on('open', () => page.send(size));
  const received = [];
  await new Promise((resolve) => {
    page.on('message', (data, isBinary) => {
      received.push(frame(data, isBinary));
      if (data.toString() === 'later output') resolve();
    });
  });

  // Transport scheduling may split adjacent shell frames without changing their bytes
  const joined = [];
  for (const item of received) {
    if (item[1] && joined.at(-1)?.[1]) joined.at(-1)[0] += item[0];
    else joined.push(item);
  }
  assert.deepEqual(joined, [
    [handover[0], false],
    ['bootstrapprompt', true],
    ['"adopted"', false],
    ['later output', true],
  ]);
  assert.deepEqual(fromPage, [[size, false]]);
});

async function paneSetup(t) {
  const logs = [];
  const server = await startServer({ bundleDir: __dirname, token: 'f'.repeat(64), log: (line) => logs.push(line) });
  const pages = [];
  t.after(() => {
    for (const page of pages) page.terminate();
    server.close();
  });
  const open = async () => {
    const page = new WebSocket(`${server.ptyBaseUrl}&shell=zsh&pane=abc123`);
    pages.push(page);
    await once(page, 'open');
    return page;
  };
  return { server, logs, open };
}

test("a reloaded page that connects before its old socket closes gets the pane's shell", { timeout: 10000 }, async (t) => {
  const { server, logs, open } = await paneSetup(t);
  const old = await open();
  await until(() => server.stats().sessions === 1, 'the first shell');
  await open();
  await new Promise((resolve) => setTimeout(resolve, 300));
  // No second shell while the old page still has the pane
  assert.equal(server.stats().sessions, 1);
  old.close();
  // The new page found the shell detached. A shell that never ran Warp's bootstrap can't be
  // adopted, so it's replaced, where a real one would be taken over
  await until(() => logs.some((line) => line.includes("can't be taken over")), 'the old shell to be found');
  await until(() => server.stats().attached === 1 && server.stats().sessions === 1, 'the new page to get a shell');
});

test('another page showing the same pane gets its own shell after a short wait', { timeout: 10000 }, async (t) => {
  const { server, logs, open } = await paneSetup(t);
  await open();
  await until(() => server.stats().sessions === 1, 'the first shell');
  const started = Date.now();
  await open();
  await until(() => server.stats().sessions === 2, 'the second shell');
  assert.ok(Date.now() - started >= 1000, `second shell after ${Date.now() - started} ms`);
  assert.equal(server.stats().attached, 2);
  assert.ok(!logs.some((line) => line.includes("can't be taken over")));
});

test('a block that ended while no page showed the shell is replayed to one page only', { timeout: 10000 }, async (t) => {
  const { open, leave, runWhileAway, adopt } = await fakeShellSetup(t);
  await runWhileAway(await open('pane=abc123'), 'one');

  const first = await adopt('pane=abc123');
  assert.ok(first.got.output.includes('DONE-ONE'));
  await leave(first);
  const second = await adopt('pane=abc123');
  assert.ok(second.got.output.includes('bootstrap') && !second.got.output.includes('DONE-ONE'), second.got.output);
});

test('a block a page got by reattaching to its session is not replayed to the next page', { timeout: 10000 }, async (t) => {
  const { open, leave, runWhileAway, adopt } = await fakeShellSetup(t);
  const page = await open('pane=def456');
  await until(() => page.got.control.some((message) => message?.session), 'the session id');
  const { session } = page.got.control.find((message) => message?.session);
  await runWhileAway(page, 'two');

  const reattached = await open(`session=${session}`);
  await until(() => reattached.got.output.includes('DONE-TWO'), 'the output kept while away');
  await leave(reattached);
  const next = await adopt('pane=def456');
  assert.ok(next.got.output.includes('bootstrap') && !next.got.output.includes('DONE-TWO'), next.got.output);
});

// This process's pty descriptors (masters, and ttys, which lsof shows as revoked once their shell
// ends) and kqueues, one per running shell in node-pty
const descriptors = () => {
  const lines = execFileSync('lsof', ['-n', '-P', '-w', '-p', String(process.pid)], { stdio: ['ignore', 'pipe', 'ignore'] })
    .toString()
    .split('\n');
  return {
    ptys: lines.filter((line) => /\/dev\/ptmx|\/dev\/ttys|\(revoked\)/.test(line)).length,
    kqueues: lines.filter((line) => /KQUEUE/.test(line)).length,
  };
};

test('shells that ended leave no pty descriptors or kqueues open in the daemon', { timeout: 15000 }, async (t) => {
  const { server, open } = await fakeShellSetup(t);
  const before = descriptors();
  for (let i = 0; i < 6; i++) {
    const page = await open('');
    await until(() => page.got.output.includes('fake % '), 'the prompt');
    // Exits on its own, or is ended by the page (SIGHUP)
    page.send(i % 2 ? Buffer.from('exit 0 0\r') : JSON.stringify({ close: true }));
    await until(() => page.got.closeCode !== null, 'the shell to end');
  }
  assert.equal(server.stats().sessions, 0);
  // Fewer once shells of earlier tests have closed. node-pty 1.1.0 left 2 pty descriptors and a
  // kqueue per shell
  await until(() => {
    const now = descriptors();
    return now.ptys <= before.ptys && now.kqueues <= before.kqueues;
  }, `the descriptors back to ${JSON.stringify(before)}`);
});

// Makes node-pty's spawn throw until the test ends, counting the calls
function failSpawns(t) {
  const pty = require('node-pty');
  const spawn = pty.spawn;
  const calls = [];
  pty.spawn = (...args) => {
    calls.push(args);
    throw new Error('posix_spawn failed: Resource temporarily unavailable');
  };
  const restore = () => (pty.spawn = spawn);
  t.after(restore);
  return { calls, restore };
}

test("a shell that can't start closes only its page, with an exit", { timeout: 10000 }, async (t) => {
  const { server, open } = await fakeShellSetup(t);
  const other = await open('pane=aa');
  await until(() => other.got.output.includes('fake % '), 'the prompt');

  const { calls, restore } = failSpawns(t);
  const failed = await open('pane=bb');
  await until(() => failed.got.closeCode !== null, 'the page to close');
  restore();
  assert.equal(calls.length, 1);
  assert.deepEqual(failed.got.control, [{ exited: 1 }]);
  assert.equal(failed.got.closeCode, 1011);
  assert.equal(server.stats().sessions, 1);

  // The other shell and the daemon go on
  const next = await open('pane=cc');
  await until(() => next.got.output.includes('fake % '), 'the next prompt');
  other.send(Buffer.from('exit 3 0\r'));
  await until(() => other.got.closeCode !== null, 'the other shell to exit');
  assert.deepEqual(other.got.control.at(-1), { exited: 3 });
});

test('with no pty free, the shell fails before node-pty spawns it', { timeout: 10000, skip: process.platform !== 'darwin' }, async (t) => {
  const { server, open } = await fakeShellSetup(t);
  // A shell that goes on
  const first = await open('pane=aa');
  await until(() => first.got.output.includes('fake % '), 'the prompt');

  const { calls } = failSpawns(t);
  const openSync = fs.openSync;
  fs.openSync = (file, ...rest) => {
    if (file === '/dev/ptmx') throw Object.assign(new Error("ENXIO: no such device or address, open '/dev/ptmx'"), { code: 'ENXIO' });
    return openSync(file, ...rest);
  };
  const restore = () => (fs.openSync = openSync);
  t.after(restore);
  const failed = await open('pane=bb');
  await until(() => failed.got.closeCode !== null, 'the page to close');
  restore();
  assert.equal(calls.length, 0);
  assert.deepEqual(failed.got.control, [{ exited: 1 }]);
  assert.equal(failed.got.closeCode, 1011);
  assert.equal(server.stats().sessions, 1);
});

test('request targets that fail to parse get an error answer instead of ending the daemon', async (t) => {
  const { server } = await paneSetup(t);
  const raw = (url, target) =>
    new Promise((resolve, reject) => {
      const socket = require('node:net').connect(Number(new URL(url).port), '127.0.0.1');
      let answer = '';
      socket.on('data', (chunk) => (answer += chunk));
      socket.on('end', () => resolve(answer.split('\r\n', 1)[0]));
      socket.on('error', reject);
      socket.end(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
  assert.equal(await raw(server.ptyBaseUrl, '//'), 'HTTP/1.1 404 Not Found');
  assert.equal(await raw(server.ptyBaseUrl, 'http://a:99999/'), 'HTTP/1.1 404 Not Found');
  assert.equal(await raw(server.pageUrl, '//'), 'HTTP/1.1 400 Bad Request');
  assert.equal(await raw(server.pageUrl, '/%ZZ'), 'HTTP/1.1 400 Bad Request');
  assert.equal(await raw(server.pageUrl, '/%00'), 'HTTP/1.1 400 Bad Request');
  assert.equal(await raw(server.ptyBaseUrl, '/transfer'), 'HTTP/1.1 401 Unauthorized');
});

test('a precompressed file that fails to decompress ends its response, not the daemon', async (t) => {
  const bundleDir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'panelwarp-bundle-'));
  fs.mkdirSync(`${bundleDir}/wasm`);
  fs.writeFileSync(`${bundleDir}/wasm/broken.js.br`, 'not brotli');
  const server = await startServer({ bundleDir, token: 'f'.repeat(64) });
  t.after(() => {
    server.close();
    fs.rmSync(bundleDir, { recursive: true, force: true });
  });
  await fetch(new URL('/wasm/broken.js', server.pageUrl), { headers: { 'accept-encoding': 'identity' } })
    .then((response) => response.text())
    .catch(() => {});
  assert.equal((await fetch(new URL('/nothing.js', server.pageUrl))).status, 404);
});

test('an unknown reconnect ends the terminal before closing the socket', async (t) => {
  const { server } = await paneSetup(t);
  const page = new WebSocket(`${server.ptyBaseUrl}&session=missing`);
  t.after(() => page.terminate());
  const messages = [];
  page.on('message', (data, isBinary) => messages.push(frame(data, isBinary)));
  const [code] = await once(page, 'close');
  assert.deepEqual(messages, [[JSON.stringify({ exited: 0 }), false]]);
  assert.equal(code, 4404);
});


async function transferSetup(t, token = 'transfer-secret') {
  const terms = [];
  t.mock.method(require('node-pty'), 'spawn', () => {
    const events = new EventEmitter();
    const term = {
      pid: 900000 + terms.length,
      cols: 80,
      rows: 24,
      killed: false,
      writes: [],
      onData: (callback) => events.on('data', callback),
      onExit: (callback) => events.on('exit', callback),
      write(data) { this.writes.push(data); },
      resize() {},
      pause() {},
      resume() {},
      kill() {
        if (this.killed) return;
        this.killed = true;
        events.emit('exit', { exitCode: 0 });
      },
      output: (data) => events.emit('data', Buffer.from(data)),
    };
    terms.push(term);
    return term;
  });
  const events = new EventEmitter();
  const server = await startServer({
    bundleDir: __dirname,
    token,
    log: (line) => { if (line.includes('disconnected')) events.emit('detached'); },
  });
  const pages = [];
  t.after(() => {
    server.dropConnections();
    for (const page of pages) page.socket.terminate();
    server.close();
  });
  const open = async (query) => {
    const socket = new WebSocket(`${server.ptyBaseUrl}&${query}`);
    const messages = [];
    const adopted = new Promise((resolve) => socket.on('message', (data, binary) => {
      messages.push(frame(data, binary));
      if (!binary && data.toString() === '"adopted"') resolve();
    }));
    const first = once(socket, 'message');
    const page = { socket, messages, adopted };
    pages.push(page);
    const [data] = await first;
    page.control = JSON.parse(data.toString());
    return page;
  };
  const detach = async (page) => {
    const detached = once(events, 'detached');
    const closed = once(page.socket, 'close');
    page.socket.close();
    await Promise.all([detached, closed]);
  };
  const bootstrap = (term) => {
    const hook = (name) => '\x1bP$d' + Buffer.from(JSON.stringify({ hook: name, value: { session_id: 42 } })).toString('hex') + '\x1b\\';
    term.output(hook('InitShell') + hook('Bootstrapped'));
  };
  const url = new URL(server.ptyBaseUrl);
  url.protocol = 'http:';
  url.pathname = '/transfer';
  url.search = '';
  const transfer = async (panes, authorization = `Bearer ${token}`, method = 'POST') => {
    const response = await fetch(url, {
      method,
      headers: { authorization, 'Content-Type': 'application/json', connection: 'close' },
      ...(method === 'POST' ? { body: typeof panes === 'string' ? panes : JSON.stringify({ panes }) } : {}),
    });
    const body = await response.text();
    return { status: response.status, body };
  };
  return { terms, server, open, detach, bootstrap, transfer };
}

test('detached transfer rotates the reconnect handle and survives destination reload', async (t) => {
  const { terms, server, open, detach, bootstrap, transfer } = await transferSetup(t);
  const source = await open('pane=aaaa');
  const oldSessionId = source.control.session;
  bootstrap(terms[0]);
  await detach(source);
  assert.deepEqual(await transfer([{ fromPaneId: 'aaaa', toPaneId: 'bbbb' }]), { status: 200, body: '{"moved":1}' });
  const stale = await open(`session=${oldSessionId}`);
  assert.deepEqual(stale.control, { exited: 0 });
  await once(stale.socket, 'close');
  assert.equal(server.stats().attached, 0);
  assert.equal(terms[0].killed, false);

  const destination = await open('pane=bbbb');
  await destination.adopted;
  const newSessionId = destination.control.adopt.session;
  assert.notEqual(newSessionId, oldSessionId);
  assert.equal(terms.length, 1);
  await detach(destination);
  const reloaded = await open('pane=bbbb');
  await reloaded.adopted;
  assert.equal(reloaded.control.adopt.session, newSessionId);
  assert.equal(terms.length, 1);
  const staleWhileAttached = await open(`session=${oldSessionId}`);
  assert.deepEqual(staleWhileAttached.control, { exited: 0 });
  assert.equal(reloaded.socket.readyState, WebSocket.OPEN);
  const freshSource = await open('pane=aaaa');
  assert.ok(freshSource.control.session);
  assert.notEqual(freshSource.control.session, newSessionId);
  assert.equal(terms.length, 2);
  terms[0].kill();
  await once(reloaded.socket, 'close');
  assert.equal(server.stats().sessions, 1);
  const ended = await open(`session=${newSessionId}`);
  assert.deepEqual(ended.control, { exited: 0 });
});

test('an attached source or a source that reconnects first stays with its page', async (t) => {
  const { terms, server, open, detach, bootstrap, transfer } = await transferSetup(t);
  const source = await open('pane=aaaa');
  bootstrap(terms[0]);
  assert.equal((await transfer([{ fromPaneId: 'aaaa', toPaneId: 'bbbb' }])).body, '{"moved":0}');
  assert.equal(source.socket.readyState, WebSocket.OPEN);
  await detach(source);
  const reconnected = new WebSocket(`${server.ptyBaseUrl}&session=${source.control.session}`);
  t.after(() => reconnected.terminate());
  await once(reconnected, 'open');
  assert.equal((await transfer([{ fromPaneId: 'aaaa', toPaneId: 'cccc' }])).body, '{"moved":0}');
  assert.equal(server.stats().attached, 1);
  assert.equal(reconnected.readyState, WebSocket.OPEN);
  assert.equal(terms[0].killed, false);
});

test('missing, ambiguous, unreplayable and occupied destinations are skipped', async (t) => {
  const { terms, open, detach, bootstrap, transfer } = await transferSetup(t);
  const unreplayable = await open('pane=aaaa');
  await detach(unreplayable);
  assert.equal((await transfer([{ fromPaneId: 'aaaa', toPaneId: 'dddd' }])).body, '{"moved":0}');
  assert.equal((await transfer([{ fromPaneId: 'ffff', toPaneId: 'dddd' }])).body, '{"moved":0}');

  const source = await open('pane=bbbb');
  bootstrap(terms[1]);
  await detach(source);
  const occupied = await open('pane=cccc');
  assert.equal((await transfer([{ fromPaneId: 'bbbb', toPaneId: 'cccc' }])).body, '{"moved":0}');
  assert.equal((await transfer([
    { fromPaneId: 'bbbb', toPaneId: 'dddd' },
    { fromPaneId: 'bbbb', toPaneId: 'eeee' },
  ])).body, '{"moved":0}');
  assert.equal((await transfer([
    { fromPaneId: 'aaaa', toPaneId: 'dddd' },
    { fromPaneId: 'bbbb', toPaneId: 'dddd' },
  ])).body, '{"moved":0}');
  assert.equal(occupied.socket.readyState, WebSocket.OPEN);
  assert.ok(terms.every((term) => !term.killed));

  // Two pages can own the same pane after the existing detach wait
  const first = await open('pane=1111');
  bootstrap(terms[3]);
  const second = await open('pane=1111');
  bootstrap(terms[4]);
  await detach(first);
  await detach(second);
  assert.equal((await transfer([{ fromPaneId: '1111', toPaneId: '2222' }])).body, '{"moved":0}');
  assert.ok(terms.every((term) => !term.killed));
});

test("a shell an open page's lease lists stays with that page", async (t) => {
  const { terms, server, open, detach, bootstrap, transfer } = await transferSetup(t);
  const source = await open('pane=aaaa');
  bootstrap(terms[0]);
  await detach(source);
  // An unloaded thread's shell, kept by a page still open in another browser
  const lease = new WebSocket(server.ptyBaseUrl.replace('/create?', '/lease?'));
  t.after(() => lease.terminate());
  await once(lease, 'open');
  lease.send(JSON.stringify({ panes: ['aaaa'] }));
  // The lease answers nothing
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await transfer([{ fromPaneId: 'aaaa', toPaneId: 'bbbb' }])).body, '{"moved":0}');

  lease.close();
  await once(lease, 'close');
  assert.equal((await transfer([{ fromPaneId: 'aaaa', toPaneId: 'bbbb' }])).body, '{"moved":1}');
  assert.equal(terms[0].killed, false);
});

test('transfer keeps the detached expiry deadline', async (t) => {
  const { terms, open, detach, bootstrap, transfer } = await transferSetup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = await open('pane=aaaa');
  bootstrap(terms[0]);
  await detach(source);
  t.mock.timers.tick(9 * 60 * 1000);
  assert.equal((await transfer([{ fromPaneId: 'aaaa', toPaneId: 'bbbb' }])).body, '{"moved":1}');
  t.mock.timers.tick(60 * 1000 - 1);
  assert.equal(terms[0].killed, false);
  t.mock.timers.tick(1);
  assert.equal(terms[0].killed, true);
});

test('transfer is token-only, bounded and validates the whole batch before changing sessions', async (t) => {
  const { terms, open, detach, bootstrap, transfer } = await transferSetup(t);
  const source = await open('pane=aaaa');
  bootstrap(terms[0]);
  await detach(source);
  const pair = { fromPaneId: 'aaaa', toPaneId: 'bbbb' };
  assert.equal((await transfer([pair], '')).status, 401);
  assert.equal((await transfer([pair], 'Bearer wrong')).status, 401);
  assert.equal((await transfer([pair], 'Bearer transfer-secret', 'GET')).status, 405);
  assert.equal((await transfer('{')).status, 400);
  assert.equal((await transfer(' '.repeat(128 * 1024 + 1))).status, 413);
  for (const bad of [null, {}, [{ ...pair, toPaneId: '../escape' }], [pair, {}], Array(513).fill(pair)]) {
    assert.equal((await transfer(bad)).status, 400);
  }
  const reloaded = await open('pane=aaaa');
  await reloaded.adopted;
  assert.equal(reloaded.control.adopt.session, source.control.session);
  assert.equal(terms[0].killed, false);
});

test('development origin authorization cannot authorize a daemon transfer', async (t) => {
  const { transfer } = await transferSetup(t, null);
  assert.equal((await transfer([])).status, 401);
});


test('destination adoption cancels the old expiry and a later detach starts its own deadline', async (t) => {
  const { terms, open, detach, bootstrap, transfer } = await transferSetup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = await open('pane=aaaa');
  bootstrap(terms[0]);
  await detach(source);
  t.mock.timers.tick(9 * 60 * 1000);
  assert.equal((await transfer([{ fromPaneId: 'aaaa', toPaneId: 'bbbb' }])).body, '{"moved":1}');
  const destination = await open('pane=bbbb');
  await destination.adopted;
  t.mock.timers.tick(2 * 60 * 1000);
  assert.equal(terms[0].killed, false);
  await detach(destination);
  t.mock.timers.tick(10 * 60 * 1000 - 1);
  assert.equal(terms[0].killed, false);
  t.mock.timers.tick(1);
  assert.equal(terms[0].killed, true);
});
