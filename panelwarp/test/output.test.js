// Shell output through the real server and a real shell: reads joined into frames, and the
// PTY reads paused while the page is behind
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test } = require('node:test');
const { WebSocket, WebSocketServer } = require('ws');
const { startServer } = require('../server');

const SHELL = fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash';
const KiB = 1024;
// The host's high-water mark plus a frame, with room to spare. A host without backpressure
// holds tens of MB in these tests
const HELD_LIMIT = 2 * 1024 * KiB;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, what, timeout = 20000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(20);
  }
}

const numberedLines = (n) => Array.from({ length: n }, (_, i) => `${i + 1}\n`).join('');

// The macOS tty sometimes repeats the CR it adds before a newline when the program's write
// blocks, so commands whose output is compared turn that off
const exactOutput = (command) => `stty -onlcr; ${command}; stty onlcr\r`;

/** Compares long output, reporting where it first differs instead of all of it */
function assertSameOutput(actual, expected) {
  if (actual === expected) return;
  let i = 0;
  while (i < actual.length && actual[i] === expected[i]) i++;
  const around = (text) => JSON.stringify(text.slice(Math.max(0, i - 40), i + 80));
  assert.fail(
    `output differs at byte ${i} of ${expected.length} (got ${actual.length}):\n  got      ${around(actual)}\n  expected ${around(expected)}`,
  );
}

/** A page's connection: shell output as latin1 text, each binary frame, and control messages in order */
class Page {
  constructor(url) {
    this.ws = new WebSocket(url);
    // Output is kept in parts, as joining tens of MB on every message slows the server down too
    this.parts = [];
    this.length = 0;
    this.frames = [];
    this.messages = [];
    this.ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.frames.push({ at: this.length, bytes: data.length, time: performance.now() });
        this.parts.push(data.toString('latin1'));
        this.length += data.length;
        this.messages.push({ binary: data.length });
      } else {
        this.messages.push({ control: JSON.parse(data.toString()), at: this.length });
      }
    });
    this.closed = new Promise((resolve) => this.ws.on('close', (code) => resolve(code)));
  }

  control(key) {
    return this.messages.find((m) => m.control?.[key] !== undefined)?.control[key];
  }

  type(text) {
    this.ws.send(Buffer.from(text), { binary: true });
  }

  get text() {
    if (this.parts.length > 1) this.parts = [this.parts.join('')];
    return this.parts[0] ?? '';
  }

  /** The output from about `from` on, and where it starts */
  tail(from) {
    let i = this.parts.length;
    let offset = this.length;
    while (i > 0 && offset > from) offset -= this.parts[--i].length;
    return { offset, text: this.parts.slice(i).join('') };
  }

  /** Where `marker` shows up in the output at or after `from` */
  waitFor(marker, from = 0, timeout) {
    let pos = from;
    return until(
      () => {
        const { offset, text } = this.tail(pos);
        const index = text.indexOf(marker, pos - offset);
        if (index >= 0) return { index: offset + index, end: offset + index + marker.length };
        pos = Math.max(from, this.length - marker.length);
        return null;
      },
      JSON.stringify(marker),
      timeout,
    );
  }
}

async function setup(t, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panelwarp-output-'));
  const server = await startServer({ bundleDir: __dirname, token: 'f'.repeat(64), shell: SHELL, log: () => {}, ...options });
  const pages = [];
  t.after(() => {
    for (const page of pages) page.ws.terminate();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const open = async (query) => {
    const page = new Page(`${server.ptyBaseUrl}&shell=zsh&num_cols=120&num_rows=40${query ?? ''}`);
    pages.push(page);
    await new Promise((resolve, reject) => {
      page.ws.once('open', resolve);
      page.ws.once('error', reject);
    });
    return page;
  };
  const file = (name) => path.join(dir, name);
  /** A file of `n` numbered lines, which `cat` writes in large chunks like a flood of output */
  const linesFile = (n) => {
    fs.writeFileSync(file(`lines-${n}`), numberedLines(n));
    return file(`lines-${n}`);
  };
  return { server, dir, open, file, linesFile };
}

/** Pauses the page's reads and waits for the host to have stopped reading the PTY */
async function stopReading(page, server) {
  page.ws.pause();
  await until(() => server.stats().heldBytes > 512 * KiB, 'the host to queue output');
  // Long enough for a host without backpressure to queue tens of MB
  for (let i = 0; i < 20; i++) {
    assert.ok(server.stats().heldBytes <= HELD_LIMIT, `host holds ${server.stats().heldBytes} B`);
    await delay(50);
  }
}

test('a burst arrives byte-exact in a few large frames', { timeout: 120000 }, async (t) => {
  const { open, linesFile } = await setup(t);
  const page = await open();
  const lines = 300000;
  page.type(exactOutput(`echo ST''ART; cat ${linesFile(lines)}; echo EN''D`));
  const start = (await page.waitFor('START\n')).end;
  const end = (await page.waitFor('END\n', start, 60000)).index;

  const expected = numberedLines(lines);
  assertSameOutput(page.text.slice(start, end), expected);
  const burst = page.frames.filter((f) => f.at + f.bytes > start && f.at < end);
  assert.ok(burst.every((f) => f.bytes <= 64 * KiB), 'no frame over 64 KiB');
  // PTY reads are 1 KB on macOS and 4 KB on Linux, so the frames should be far bigger on average
  assert.ok(
    burst.length < expected.length / (16 * KiB),
    `${burst.length} frames for ${expected.length} B (${Math.round(expected.length / burst.length)} B on average)`,
  );
});

test('a lone key echo is sent right away', { timeout: 60000 }, async (t) => {
  const { open } = await setup(t);
  const page = await open();
  page.type("echo RE''ADY\r");
  await page.waitFor('READY\r\n');
  await delay(300);

  const waits = [];
  for (const key of 'abcdefghij') {
    const from = page.text.length;
    const sent = performance.now();
    page.type(key);
    const { index } = await page.waitFor(key, from);
    waits.push(page.frames.find((f) => f.at + f.bytes > index).time - sent);
    await delay(50);
  }
  waits.sort((a, b) => a - b);
  // A key's round trip through the shell takes under a millisecond. A batching timer that held
  // small writes back would show up here
  assert.ok(waits[5] < 10, `median echo ${waits[5].toFixed(1)} ms`);
});

test('a page that stops reading pauses the program until it reads again', { timeout: 120000 }, async (t) => {
  const { server, open, file, linesFile } = await setup(t);
  const page = await open();
  // 21 MB, well past what the host and both ends' socket buffers (4 MB each on macOS) hold
  const lines = 3000000;
  page.type(exactOutput(`echo ST''ART; cat ${linesFile(lines)}; touch ${file('done')}; echo EN''D`));
  const start = (await page.waitFor('START\n')).end;

  await stopReading(page, server);
  assert.ok(!fs.existsSync(file('done')), 'the program is blocked');

  page.ws.resume();
  const end = (await page.waitFor('END\n', start, 90000)).index;
  assert.ok(fs.existsSync(file('done')));
  assertSameOutput(page.text.slice(start, end), numberedLines(lines));
});

test('ctrl-c reaches the program while its output is paused', { timeout: 60000 }, async (t) => {
  const { server, open, file } = await setup(t);
  const page = await open();
  page.type(`sh -c 'trap "touch ${file('stopped')}; exit 130" INT; yes'\r`);
  await page.waitFor('y\r\ny\r\n');

  await stopReading(page, server);
  page.type('\x03');
  await until(() => fs.existsSync(file('stopped')), 'the program to get SIGINT');

  page.ws.resume();
  const from = page.text.length;
  page.type("echo EN''D\r");
  await page.waitFor('END\r\n', from);
});

test('a page that leaves while output is paused leaves the shell running for a reattach', { timeout: 120000 }, async (t) => {
  const { server, open, file, linesFile } = await setup(t);
  const page = await open();
  const id = await until(() => page.control('session'), 'the session id');
  const lines = 3000000;
  page.type(exactOutput(`echo ST''ART; cat ${linesFile(lines)}; touch ${file('done')}`));
  await page.waitFor('START\n');
  await stopReading(page, server);

  server.dropConnections();
  page.ws.terminate();
  // Detached, the host keeps only the newest output, so the program finishes
  await until(() => fs.existsSync(file('done')), 'the program to finish', 90000);
  assert.ok(server.stats().heldBytes <= HELD_LIMIT);

  const again = await open(`&session=${id}`);
  await again.waitFor(`\n${lines - 1}\n${lines}\n`);
  // The output kept while detached is far more than one frame
  assert.ok(again.length > 256 * KiB);
  assert.ok(again.frames.every((f) => f.bytes <= 64 * KiB), 'no frame over 64 KiB');
  const from = again.text.length;
  again.type("echo EN''D\r");
  await again.waitFor('END\r\n', from);
});

test('a new page takes over a shell that was paused when its page left', { timeout: 120000 }, async (t) => {
  const { server, open, file, linesFile } = await setup(t);
  const pane = 'ab12';
  const page = await open(`&pane=${pane}`);
  const id = await until(() => page.control('session'), 'the session id');
  // The hooks a bootstrapped Warp shell prints, which make it adoptable
  const hook = (name) => Buffer.from(JSON.stringify({ hook: name, value: { session_id: 7 } })).toString('hex');
  page.type(`printf '\\033P$d%s\\033\\\\' ${hook('InitShell')} ${hook('Bootstrapped')}\r`);
  const lines = 3000000;
  page.type(exactOutput(`echo ST''ART; cat ${linesFile(lines)}; touch ${file('done')}`));
  await page.waitFor('START\n');
  await stopReading(page, server);

  page.ws.terminate();
  await until(() => fs.existsSync(file('done')), 'the program to finish', 90000);

  const next = await open(`&pane=${pane}`);
  await until(() => next.messages.some((m) => m.control === 'adopted'), 'the handover');
  assert.equal(next.messages[0].control.adopt.session, id);
  // The replay keeps the newest output
  assert.ok(next.text.includes(`\n${lines - 1}\n${lines}\n`));
  assert.ok(next.frames.every((f) => f.bytes <= 64 * KiB), 'no frame over 64 KiB');
  const from = next.text.length;
  next.type("echo EN''D\r");
  await next.waitFor('END\r\n', from);
});

test('exited comes after the last output', { timeout: 60000 }, async (t) => {
  const { open, linesFile } = await setup(t);
  const page = await open();
  const lines = 300000;
  page.type(exactOutput(`cat ${linesFile(lines)}; exit 3`));
  assert.equal(await page.closed, 1000);

  const last = page.messages.at(-1);
  assert.deepEqual(last.control, { exited: 3 });
  assert.ok(page.text.endsWith(`\n${lines}\n`));
  assert.ok(page.text.includes(numberedLines(lines)));
  assert.equal(last.at, page.text.length);
  assert.ok(page.messages.slice(0, -1).every((m) => m.binary || m.control.session));
});

test('a shell that exits while its output is paused still delivers its last output', { timeout: 120000 }, async (t) => {
  const { server, open, file, linesFile } = await setup(t);
  const pane = 'cd34';
  const page = await open(`&pane=${pane}`);
  await until(() => page.control('session'), 'the session id');
  // An adoptable shell with a replay of several MB: output before its bootstrap ends is kept
  // whole, and so is the newest output after it
  const hook = (name) => Buffer.from(JSON.stringify({ hook: name, value: { session_id: 7 } })).toString('hex');
  page.type(exactOutput(`cat ${linesFile(1000000)}`));
  page.type(`printf '\\033P$d%s\\033\\\\' ${hook('InitShell')} ${hook('Bootstrapped')}\r`);
  page.type(exactOutput(`cat ${linesFile(3000000)}; touch ${file('done')}`));
  await until(() => fs.existsSync(file('done')), 'the program to finish', 90000);
  await delay(500);
  // The shell becomes a program that waits for a line, prints a little and exits
  page.type(`stty -echo; exec sh -c 'read x; echo LA""ST; exit 3'\r`);
  await delay(1000);
  page.ws.terminate();
  await until(() => server.stats().attached === 0, 'the page to be gone');

  // A new page takes the shell over but does not read the replay, so the PTY reads are paused
  // with nothing unread on the host's side
  const next = new Page(`${server.ptyBaseUrl}&shell=zsh&num_cols=120&num_rows=40&pane=${pane}`);
  t.after(() => next.ws.terminate());
  await new Promise((resolve, reject) => {
    next.ws.once('open', () => {
      next.ws.pause();
      resolve();
    });
    next.ws.once('error', reject);
  });
  await until(() => server.stats().heldBytes > 1024 * KiB, 'the replay to be queued');

  next.type('\r');
  // node-pty drops what it has not read 200 ms after the exit
  await until(() => server.stats().sessions === 0, 'the shell to exit');
  await delay(300);

  next.ws.resume();
  assert.equal(await next.closed, 1000);
  assert.deepEqual(next.messages.at(-1).control, { exited: 3 });
  assert.ok(next.text.endsWith('LAST\n') || next.text.endsWith('LAST\r\n'), `ends with ${JSON.stringify(next.text.slice(-40))}`);
});

test('a page that replaces one that stopped reading gets the output in order', { timeout: 120000 }, async (t) => {
  const { server, open, file, linesFile } = await setup(t);
  const page = await open();
  const id = await until(() => page.control('session'), 'the session id');
  const lines = 3000000;
  page.type(exactOutput(`echo ST''ART; cat ${linesFile(lines)}; touch ${file('done')}; echo EN''D`));
  await page.waitFor('START\n');
  await stopReading(page, server);

  // The old page still holds the socket when the new one asks for the session
  const again = await open(`&session=${id}`);
  const end = (await again.waitFor('END\n', 0, 90000)).index;
  page.ws.resume();
  assert.equal(await page.closed, 4000);
  assert.ok(fs.existsSync(file('done')));

  // What the old page's socket still held is gone with it. From its first whole line on, the
  // new page has every line once and in order
  const numbers = again.text.slice(again.text.indexOf('\n') + 1, end).split('\n').filter(Boolean).map(Number);
  assert.ok(numbers.length > 1000);
  assert.equal(numbers.at(-1), lines);
  assert.ok(
    numbers.every((n, i) => i === 0 || n === numbers[i - 1] + 1),
    'lines are consecutive',
  );
});

test('steady output across a dropped connection and a reattach loses nothing', { timeout: 120000 }, async (t) => {
  const { server, open } = await setup(t);
  const page = await open();
  const id = await until(() => page.control('session'), 'the session id');
  const lines = 6000;
  page.type(
    exactOutput(`echo ST''ART; i=0; while (( i < ${lines} )); do echo $((++i)); (( i % 20 )) || sleep 0.002; done; echo EN''D`),
  );
  const start = (await page.waitFor('START\n')).end;
  await page.waitFor('\n1500\n');

  server.dropConnections();
  await page.closed;
  await delay(200);
  const again = await open(`&session=${id}`);
  const end = (await again.waitFor('END\n', 0, 60000)).index;

  // What the first page got plus what the second got is the whole output, once
  assertSameOutput(page.text.slice(start) + again.text.slice(0, end), numberedLines(lines));
});

test("output passed through to the previous build's host pauses with the page and arrives whole", { timeout: 180000 }, async (t) => {
  const previous = await setup(t);
  const pane = 'ef56';
  const first = await previous.open(`&pane=${pane}`);
  await until(() => first.control('session'), 'the session id');
  const hook = (name) => Buffer.from(JSON.stringify({ hook: name, value: { session_id: 7 } })).toString('hex');
  first.type(`printf '\\033P$d%s\\033\\\\' ${hook('InitShell')} ${hook('Bootstrapped')}; echo RE''ADY\r`);
  await first.waitFor('READY\r\n');
  first.ws.terminate();
  await until(() => previous.server.stats().attached === 0, 'the page to be gone');

  const { server, open } = await setup(t, {
    previousHosts: [{ pid: process.pid, ptyBaseUrl: previous.server.ptyBaseUrl }],
  });
  const page = await open(`&pane=${pane}`);
  await until(() => page.messages.some((m) => m.control === 'adopted'), 'the handover');
  assert.equal(server.stats().sessions, 1);
  // 47 MB, past what both hosts and the four socket buffers between the program and the page hold
  const lines = 6000000;
  const { file, linesFile } = previous;
  page.type(exactOutput(`echo ST''ART; cat ${linesFile(lines)}; touch ${file('done')}; echo EN''D`));
  const start = (await page.waitFor('START\n')).end;

  await stopReading(page, server);
  // The previous host has flow control too, so the pause reaches the program
  assert.ok(previous.server.stats().heldBytes <= HELD_LIMIT, `previous host holds ${previous.server.stats().heldBytes} B`);
  assert.ok(!fs.existsSync(file('done')), 'the program is blocked');

  page.ws.resume();
  const end = (await page.waitFor('END\n', start, 120000)).index;
  assertSameOutput(page.text.slice(start, end), numberedLines(lines));
  assert.ok(page.frames.every((f) => f.bytes <= 64 * KiB), 'no frame over 64 KiB');
});

test('a previous host without flow control is read only as fast as the page reads, up to its exit', { timeout: 120000 }, async (t) => {
  // A build before flow control sends every PTY read as its own message, whatever the page does
  const output = Buffer.from(numberedLines(5000000));
  const previous = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let previousSide;
  previous.on('connection', (ws) => {
    previousSide = ws;
    ws.send(JSON.stringify({ adopt: { session: 'abc', session_ids: ['42'], running: false } }));
    ws.send(JSON.stringify('adopted'));
    for (let i = 0; i < output.length; i += KiB) ws.send(output.subarray(i, i + KiB), { binary: true });
    ws.send(JSON.stringify({ exited: 3 }));
    ws.close(1000, 'shell exited');
  });
  t.after(() => {
    for (const client of previous.clients) client.terminate();
    previous.close();
  });
  await once(previous, 'listening');
  const { server } = await setup(t, {
    previousHosts: [{ pid: process.pid, ptyBaseUrl: `ws://127.0.0.1:${previous.address().port}/create` }],
  });

  const page = new Page(`${server.ptyBaseUrl}&shell=zsh&pane=abc123`);
  t.after(() => page.ws.terminate());
  await once(page.ws, 'open');
  page.ws.pause();
  await until(() => server.stats().heldBytes > 512 * KiB, 'the host to queue output');
  for (let i = 0; i < 20; i++) {
    assert.ok(server.stats().heldBytes <= HELD_LIMIT, `host holds ${server.stats().heldBytes} B`);
    await delay(50);
  }
  // What the host doesn't read stays with the previous host, which has already sent the exit
  assert.ok(previousSide.bufferedAmount > 0, 'the previous host holds the rest');

  page.ws.resume();
  assert.equal(await page.closed, 1000);
  assert.ok(page.messages[0].control.adopt);
  assert.equal(page.messages[1].control, 'adopted');
  assert.deepEqual(page.messages.at(-1), { control: { exited: 3 }, at: output.length });
  assert.ok(page.messages.slice(2, -1).every((m) => m.binary));
  assertSameOutput(page.text, output.toString('latin1'));
  // The 1 KiB messages are joined into frames of up to 64 KiB
  assert.ok(page.frames.every((f) => f.bytes <= 64 * KiB), 'no frame over 64 KiB');
  assert.ok(page.frames.length < output.length / (16 * KiB), `${page.frames.length} frames for ${output.length} B`);
});
