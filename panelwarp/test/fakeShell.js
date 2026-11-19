const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');
const { startServer } = require('../server');

// Polls `check` until it holds or `ms` pass
async function until(check, what, ms = 5000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Stands in for a shell Warp bootstrapped, printing the hooks shellRecorder.js reads. Named `bash`
// so shellLaunch runs it. `run <name> <file>` prints `DONE-<NAME>` after 300 ms, then a prompt,
// then writes <file>. The output differs from the command, whose echo is replayed too.
// `exit <code> <ms>` exits after <ms>. `hup bye` makes SIGHUP print BYE and exit 100 ms later, and
// `hup ignore` makes it ignore SIGHUP
const FAKE_SHELL = `#!/usr/bin/env node
const fs = require('fs');
const hook = (name, value = {}) =>
  '\\x1bP$d' + Buffer.from(JSON.stringify({ hook: name, value: { session_id: 42, ...value } })).toString('hex') + '\\x1b\\\\';
const prompt = () => process.stdout.write(hook('Precmd', { pwd: '/' }) + 'fake % ');
process.stdout.write('bootstrap\\r\\n' + hook('InitShell') + hook('Bootstrapped'));
prompt();
process.stdin.on('data', (data) => {
  const [command, name, file] = data.toString().trim().split(' ');
  if (command === 'exit') setTimeout(() => process.exit(Number(name)), Number(file));
  if (command === 'hup') {
    process.on('SIGHUP', () => {
      if (name === 'ignore') return;
      process.stdout.write('BYE\\r\\n');
      setTimeout(() => process.exit(1), 100);
    });
    process.stdout.write('hup set\\r\\n');
  }
  if (command !== 'run') return;
  process.stdout.write(hook('Preexec', { command: 'run' }) + 'started\\r\\n');
  setTimeout(() => {
    process.stdout.write('DONE-' + name.toUpperCase() + '\\r\\n' + hook('CommandFinished', { exit_code: 0 }));
    prompt();
    fs.writeFileSync(file, '');
  }, 300);
});
`;

async function fakeShellSetup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panelwarp-shell-'));
  const shell = path.join(dir, 'bash');
  fs.writeFileSync(shell, FAKE_SHELL, { mode: 0o755 });
  const server = await startServer({ bundleDir: __dirname, token: 'f'.repeat(64), shell, log: () => {}, ...options });
  const sockets = [];
  t.after(() => {
    for (const socket of sockets) socket.terminate();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // A page's control messages, everything the shell sent it, both in order, and how its socket
  // closed
  const open = async (params) => {
    const page = new WebSocket(`${server.ptyBaseUrl}&shell=bash&${params}`);
    sockets.push(page);
    page.got = { control: [], output: '', frames: [], closeCode: null };
    page.on('message', (data, isBinary) => {
      const frame = isBinary ? data.toString('latin1') : JSON.parse(data.toString());
      page.got.frames.push(frame);
      if (isBinary) page.got.output += frame;
      else page.got.control.push(frame);
    });
    page.on('close', (code) => (page.got.closeCode = code));
    await once(page, 'open');
    return page;
  };
  const leave = async (page) => {
    const attached = server.stats().attached;
    page.close();
    await until(() => server.stats().attached === attached - 1, 'the page to leave');
  };
  // Opens a pane, waits for its prompt and leaves it detached
  const detached = async (params) => {
    const page = await open(params);
    await until(() => page.got.output.includes('fake % '), 'the prompt');
    await leave(page);
    return page;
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
  const adopt = async (params) => {
    const page = await open(params);
    await until(() => page.got.control.includes('adopted'), 'the adoption');
    return page;
  };
  // Sends T3's control message and returns the daemon's answer
  const control = async (message) => {
    const socket = new WebSocket(server.ptyBaseUrl.replace('/create?', '/control?'));
    sockets.push(socket);
    await once(socket, 'open');
    socket.send(JSON.stringify(message));
    const [answer] = await once(socket, 'message');
    socket.close();
    return JSON.parse(answer.toString());
  };
  return { server, open, leave, detached, runWhileAway, adopt, control };
}

module.exports = { fakeShellSetup, until };
