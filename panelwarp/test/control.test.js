const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { test } = require('node:test');
const { WebSocket, WebSocketServer } = require('ws');
const { fakeShellSetup, until } = require('./fakeShell');

const sessionId = async (page) => {
  await until(() => page.got.control.some((message) => message?.session), 'the session id');
  return page.got.control.find((message) => message?.session).session;
};

// Sends `message` to /control and returns the close code the daemon refuses it with
const refusal = async (server, message) => {
  const socket = new WebSocket(server.ptyBaseUrl.replace('/create?', '/control?'));
  await once(socket, 'open');
  socket.send(JSON.stringify(message));
  const [code] = await once(socket, 'close');
  return code;
};

test("closeThread closes only the thread's shells, tells their pages after the last output and returns their panes once they've exited", { timeout: 10000 }, async (t) => {
  const { server, open, detached, control } = await fakeShellSetup(t);
  const shown = await open('pane=aa&thread=t1');
  await until(() => shown.got.output.includes('fake % '), 'the prompt');
  // Prints BYE on SIGHUP and exits 100 ms later
  shown.send(Buffer.from('hup bye\r'));
  await until(() => shown.got.output.includes('hup set'), 'the SIGHUP handler');
  const other = await open('pane=bb&thread=t2');
  await detached('pane=cc&thread=t1');
  await until(() => server.stats().sessions === 3, 'three shells');

  const { closed } = await control({ closeThread: { thread: 't1' } });
  assert.deepEqual(closed.sort(), ['aa', 'cc']);
  // Answered once they exited
  assert.equal(server.stats().sessions, 1);
  await until(() => shown.got.closeCode !== null, 'the shown pane to close');
  const frames = shown.got.frames;
  const bye = frames.findIndex((frame) => typeof frame === 'string' && frame.includes('BYE'));
  const threadClosed = frames.indexOf('thread_closed');
  const exited = frames.findIndex((frame) => frame?.exited !== undefined);
  assert.ok(bye !== -1 && bye < threadClosed && threadClosed === exited - 1, JSON.stringify(frames.slice(-4)));
  assert.equal(frames.filter((frame) => frame === 'thread_closed').length, 1);
  assert.equal(frames[exited].exited, 1);
  assert.ok(!other.got.control.includes('thread_closed'));
  assert.deepEqual(await control({ closeThread: { thread: 't1' } }), { closed: [] });
});

test("a shell that ignores SIGHUP gets SIGKILL, and the answer waits for it", { timeout: 10000 }, async (t) => {
  const { server, open, control } = await fakeShellSetup(t);
  const page = await open('pane=aa&thread=t1');
  await until(() => page.got.output.includes('fake % '), 'the prompt');
  page.send(Buffer.from('hup ignore\r'));
  await until(() => page.got.output.includes('hup set'), 'the SIGHUP handler');

  const started = Date.now();
  assert.deepEqual(await control({ closeThread: { thread: 't1' } }), { closed: ['aa'] });
  assert.ok(Date.now() - started >= 1900, `answered after ${Date.now() - started} ms`);
  assert.equal(server.stats().sessions, 0);
  await until(() => page.got.closeCode !== null, 'the pane to close');
  // 128 + SIGKILL, where node-pty reports 0
  assert.deepEqual(page.got.control.slice(-2), ['thread_closed', { exited: 137 }]);
});

test('a field this build does not know is refused instead of ignored, at either level', { timeout: 10000 }, async (t) => {
  const { server, detached } = await fakeShellSetup(t);
  await detached('pane=aa&thread=t1&page=abcdefgh');
  assert.equal(await refusal(server, { closeThread: { thread: 't1', project: 'p1' } }), 1008);
  assert.equal(await refusal(server, { closeThread: { thread: 't1' }, page: 'abcdefgh' }), 1008);
  assert.equal(await refusal(server, { closeThread: 't1' }), 1008);
  assert.equal(await refusal(server, { closeThread: { thread: 't1', page: '' } }), 1008);
  assert.equal(await refusal(server, { closeThread: { thread: 't1', page: null } }), 1008);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(server.stats().sessions, 1);
});

test('a shell is tagged at spawn, keeps its tag on adoption and gets one on adoption if it had none', { timeout: 10000 }, async (t) => {
  const { server, detached, adopt, control } = await fakeShellSetup(t);
  // From before thread tags
  await detached('pane=aa');
  await adopt('pane=aa&thread=t1');
  await detached('pane=bb&thread=t2');
  await adopt('pane=bb&thread=t3');

  assert.deepEqual(await control({ closeThread: { thread: 't3' } }), { closed: [] });
  assert.deepEqual(await control({ closeThread: { thread: 't1' } }), { closed: ['aa'] });
  assert.deepEqual(await control({ closeThread: { thread: 't2' } }), { closed: ['bb'] });
  await until(() => server.stats().sessions === 0, 'both shells to end');
});

test('closeThread with a page closes only the shells whose thread and page both match', { timeout: 10000 }, async (t) => {
  const { server, open, detached, control } = await fakeShellSetup(t);
  const shown = await open('pane=aa&thread=t1&page=p1');
  await until(() => shown.got.output.includes('fake % '), 'the prompt');
  const otherPage = await open('pane=bb&thread=t1&page=p2');
  await detached('pane=cc&thread=t2&page=p1');
  // Spawned by a host page from before page tags
  await detached('pane=dd&thread=t1');
  await until(() => server.stats().sessions === 4, 'four shells');

  assert.deepEqual(await control({ closeThread: { thread: 't1', page: 'p1' } }), { closed: ['aa'] });
  assert.equal(server.stats().sessions, 3);
  await until(() => shown.got.closeCode !== null, 'the shown pane to close');
  assert.deepEqual(shown.got.control.slice(-2), ['thread_closed', { exited: 129 }]);
  assert.ok(!otherPage.got.control.includes('thread_closed'));
  assert.deepEqual(await control({ closeThread: { thread: 't1', page: 'p1' } }), { closed: [] });
  assert.deepEqual(await control({ closeThread: { thread: 't3', page: 'p2' } }), { closed: [] });

  // Without a page, every page's shells of the thread
  const { closed } = await control({ closeThread: { thread: 't1' } });
  assert.deepEqual(closed.sort(), ['bb', 'dd']);
  assert.equal(server.stats().sessions, 1);
  assert.deepEqual(await control({ closeThread: { thread: 't2', page: 'p1' } }), { closed: ['cc'] });
});

test('the page tag moves to the page that adopts the shell', { timeout: 10000 }, async (t) => {
  const { server, detached, adopt, leave, control } = await fakeShellSetup(t);
  await detached('pane=aa&thread=t1&page=p1');
  await leave(await adopt('pane=aa&thread=t1&page=p2'));
  // A host page from before page tags takes the shell with no page
  await detached('pane=bb&thread=t1&page=p1');
  await adopt('pane=bb&thread=t1');

  assert.deepEqual(await control({ closeThread: { thread: 't1', page: 'p1' } }), { closed: [] });
  assert.deepEqual(await control({ closeThread: { thread: 't1', page: 'p2' } }), { closed: ['aa'] });
  assert.deepEqual(await control({ closeThread: { thread: 't1' } }), { closed: ['bb'] });
  await until(() => server.stats().sessions === 0, 'both shells to end');
});

test('a page reattaching to a shell that ended while it was away gets the exit, until it is forgotten', { timeout: 10000 }, async (t) => {
  const ENDED_SESSION_MS = 1000;
  const { server, open, leave, detached, control } = await fakeShellSetup(t, { endedSessionMs: ENDED_SESSION_MS });
  const closedPage = await detached('pane=aa&thread=t1');
  const closedSession = await sessionId(closedPage);
  const exitingPage = await open('pane=bb');
  const exitingSession = await sessionId(exitingPage);
  await until(() => exitingPage.got.output.includes('fake % '), 'the prompt');
  exitingPage.send(Buffer.from('exit 3 200\r'));
  await leave(exitingPage);
  await control({ closeThread: { thread: 't1' } });
  await until(() => server.stats().sessions === 0, 'both shells to end');

  const closedAgain = await open(`session=${closedSession}`);
  const exitedAgain = await open(`session=${exitingSession}`);
  await until(() => closedAgain.got.closeCode !== null && exitedAgain.got.closeCode !== null, 'the replays');
  assert.equal(closedAgain.got.control.length, 2);
  assert.equal(closedAgain.got.control[0], 'thread_closed');
  assert.equal(typeof closedAgain.got.control[1].exited, 'number');
  assert.deepEqual(exitedAgain.got.control, [{ exited: 3 }]);
  assert.equal(exitedAgain.got.closeCode, 1000);

  await new Promise((resolve) => setTimeout(resolve, ENDED_SESSION_MS + 200));
  const late = await open(`session=${exitingSession}`);
  await until(() => late.got.closeCode !== null, 'the late reattach to close');
  // Once forgotten it's an unknown session, whose terminal ends like any stale reconnect's
  assert.equal(late.got.closeCode, 4404);
  assert.deepEqual(late.got.control, [{ exited: 0 }]);
});

test('closeThread goes on to previous builds and returns their panes, and a build that refuses /control has none', { timeout: 10000 }, async (t) => {
  // A previous build with /control, which records what it's sent
  const received = [];
  const previous = http.createServer();
  const previousWss = new WebSocketServer({ noServer: true });
  previous.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith('/control')) return socket.destroy();
    previousWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data) => {
        received.push({ url: req.url, message: data.toString() });
        ws.send(JSON.stringify({ closed: ['dd', 'aa', 'not a pane'] }));
      });
    });
  });
  // A stage 1 build, whose ws server takes only /create and answers 400 to /control
  const stage1 = http.createServer();
  const stage1Wss = new WebSocketServer({ server: stage1, path: '/create' });
  stage1Wss.on('connection', (ws) => ws.close());
  // A build from steps 3 to 5, which answers 404 to /control
  const leaseBuild = http.createServer();
  leaseBuild.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await Promise.all([listen(previous), listen(stage1), listen(leaseBuild)]);
  t.after(() => {
    for (const client of previousWss.clients) client.terminate();
    previous.close();
    stage1Wss.close();
    stage1.close();
    leaseBuild.close();
  });

  const { server, open, control } = await fakeShellSetup(t, {
    previousHosts: [
      { pid: process.pid, ptyBaseUrl: `ws://127.0.0.1:${previous.address().port}/create?token=old` },
      { pid: process.pid, ptyBaseUrl: `ws://127.0.0.1:${stage1.address().port}/create?token=stage1` },
      { pid: process.pid, ptyBaseUrl: `ws://127.0.0.1:${leaseBuild.address().port}/create?token=lease` },
    ],
  });
  // No previous build has the pane, so it gets its own shell after asking each
  await open('pane=aa&thread=t1');
  await until(() => server.stats().sessions === 1, 'the shell');

  const message = { closeThread: { thread: 't1' } };
  const started = Date.now();
  const { closed } = await control(message);
  assert.deepEqual(closed.sort(), ['aa', 'dd']);
  assert.ok(Date.now() - started < 2000, `answered after ${Date.now() - started} ms`);
  assert.deepEqual(received, [{ url: '/control?token=old', message: JSON.stringify(message) }]);
});
