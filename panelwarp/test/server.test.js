const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { WebSocket, WebSocketServer } = require('ws');
const { startServer } = require('../server');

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

// Polls `check` until it holds or `ms` pass
async function until(check, what, ms = 5000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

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

// Stands in for a shell Warp bootstrapped, printing the hooks shellRecorder.js reads. Named `bash`
// so shellLaunch runs it. `run <name> <file>` prints `DONE-<NAME>` after 300 ms, then a prompt,
// then writes <file>. The output differs from the command, whose echo is replayed too
const FAKE_SHELL = `#!/usr/bin/env node
const fs = require('fs');
const hook = (name, value = {}) =>
  '\\x1bP$d' + Buffer.from(JSON.stringify({ hook: name, value: { session_id: 42, ...value } })).toString('hex') + '\\x1b\\\\';
const prompt = () => process.stdout.write(hook('Precmd', { pwd: '/' }) + 'fake % ');
process.stdout.write('bootstrap\\r\\n' + hook('InitShell') + hook('Bootstrapped'));
prompt();
process.stdin.on('data', (data) => {
  const [command, name, file] = data.toString().trim().split(' ');
  if (command !== 'run') return;
  process.stdout.write(hook('Preexec', { command: 'run' }) + 'started\\r\\n');
  setTimeout(() => {
    process.stdout.write('DONE-' + name.toUpperCase() + '\\r\\n' + hook('CommandFinished', { exit_code: 0 }));
    prompt();
    fs.writeFileSync(file, '');
  }, 300);
});
`;

async function fakeShellSetup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panelwarp-shell-'));
  const shell = path.join(dir, 'bash');
  fs.writeFileSync(shell, FAKE_SHELL, { mode: 0o755 });
  const server = await startServer({ bundleDir: __dirname, token: 'f'.repeat(64), shell, log: () => {} });
  const pages = [];
  t.after(() => {
    for (const page of pages) page.terminate();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // A page's control messages and everything the shell sent it
  const open = async (params) => {
    const page = new WebSocket(`${server.ptyBaseUrl}&shell=bash&${params}`);
    pages.push(page);
    page.got = { control: [], output: '' };
    page.on('message', (data, isBinary) => {
      if (isBinary) page.got.output += data.toString('latin1');
      else page.got.control.push(JSON.parse(data.toString()));
    });
    await once(page, 'open');
    return page;
  };
  const leave = async (page) => {
    page.close();
    await until(() => server.stats().attached === 0, 'the page to leave');
  };
  // Starts a command, leaves before it ends and waits for it to end
  const runWhileAway = async (page, name) => {
    const done = path.join(dir, name);
    await until(() => page.got.output.includes('fake % '), 'the prompt');
    page.send(Buffer.from(`run ${name} ${done}\r`));
    await until(() => page.got.output.includes('started'), 'the command to start');
    await leave(page);
    await until(() => fs.existsSync(done), 'the command to end');
  };
  // What a page taking over the pane gets replayed
  const adopt = async (pane) => {
    const page = await open(`pane=${pane}`);
    await until(() => page.got.control.includes('adopted'), 'the adoption');
    return page;
  };
  return { open, leave, runWhileAway, adopt };
}

test('a block that ended while no page showed the shell is replayed to one page only', { timeout: 10000 }, async (t) => {
  const { open, leave, runWhileAway, adopt } = await fakeShellSetup(t);
  await runWhileAway(await open('pane=abc123'), 'one');

  const first = await adopt('abc123');
  assert.ok(first.got.output.includes('DONE-ONE'));
  await leave(first);
  const second = await adopt('abc123');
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
  const next = await adopt('def456');
  assert.ok(next.got.output.includes('bootstrap') && !next.got.output.includes('DONE-TWO'), next.got.output);
});
