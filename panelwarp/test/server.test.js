const assert = require('node:assert/strict');
const { once } = require('node:events');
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

  // Output that arrives together is joined into one frame, as for a shell of this host
  assert.deepEqual(received, [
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
