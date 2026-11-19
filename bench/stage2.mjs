import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire, findPackageJSON } from 'node:module';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { canonical, inside, localOrigin, readRun, safeStateDir } from './stage2-isolation.mjs';
import { startProxy } from './stage2-proxy.mjs';
import { functionalChecks, mintPairing, pair } from './stage2-checks.mjs';

const REPO = path.resolve(import.meta.dirname, '..');
const T3 = path.join(REPO, 't3code');
const runFileName = 'run.json';
const exec = promisify(execFile);
const writeJson = (file, value) => {
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
};

export function preflight(bundleDir) {
  const node = fs.readFileSync(path.join(REPO, '.nvmrc'), 'utf8').trim();
  if (process.versions.node !== node) throw new Error(`use fnm exec --using ${node} node`);
  const bundle = canonical(bundleDir);
  for (const file of [
    path.join(T3, 'scripts/warp-cli.ts'),
    path.join(T3, 'apps/web/dist/index.html'),
    path.join(REPO, 'panelwarp/daemon.js'),
    path.join(bundle, 'assets/client/wasm/warp.js'),
    path.join(bundle, 'assets/client/wasm/warp_bg.wasm'),
    path.join(bundle, 'assets/client/wasm/warp_bg.wasm.br'),
  ]) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw new Error(`build prerequisite missing or empty: ${file}`);
  }
  const require = createRequire(path.join(REPO, 'panelwarp/package.json'));
  require.resolve('ws');
  require('node-pty');
  const native = Object.keys(require.cache).find((file) => file.endsWith('/pty.node'));
  if (!native) throw new Error('node-pty native addon did not load');
  const helper = path.join(path.dirname(native), 'spawn-helper');
  if (!fs.existsSync(helper)) throw new Error(`node-pty helper missing: ${helper}`);
  if (!(fs.statSync(helper).mode & 0o111)) throw new Error(`node-pty helper is not executable. After inspecting this exact file, repair only its execute bit: chmod u+x '${helper.replaceAll("'", "'\\''")}'`);
  const serverPackage = pathToFileURL(path.join(T3, 'apps/server/package.json'));
  for (const dependency of ['effect', '@effect/platform-node', '@t3tools/contracts', '@t3tools/shared']) {
    const packageFile = findPackageJSON(dependency, serverPackage);
    if (!packageFile || !fs.existsSync(packageFile)) throw new Error(`server dependency missing: ${dependency}`);
  }
  return { bundleDir: bundle, webClientDir: path.join(T3, 'apps/web/dist'), nodePtyHelper: helper };
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  localOrigin(`http://127.0.0.1:${port}`);
  return port;
}

async function processIdentity(pid) {
  const { stdout } = await exec('ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'command=']);
  return stdout.trim();
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}

export async function serve({ bundleDir, outDir = os.tmpdir(), timeoutMinutes = 30 }) {
  const prerequisites = preflight(bundleDir);
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 60) throw new Error('timeout-minutes must be 1..60');
  const parent = canonical(outDir);
  for (let ancestor = parent; ; ancestor = path.dirname(ancestor)) {
    if (fs.existsSync(path.join(ancestor, '.git'))) throw new Error('results must stay outside git');
    if (ancestor === path.dirname(ancestor)) break;
  }
  safeStateDir(path.join(parent, 'warp-stage2'));
  fs.mkdirSync(parent, { recursive: true });
  const sandbox = fs.mkdtempSync(path.join(parent, 'warp-stage2-'));
  fs.chmodSync(sandbox, 0o700);
  const baseDir = path.join(sandbox, 't3');
  const stateDir = path.join(baseDir, 'userdata');
  const home = path.join(sandbox, 'home');
  const fixtureDir = path.join(sandbox, 'fixture-project');
  for (const dir of [stateDir, home, fixtureDir, path.join(sandbox, 'tmp'), path.join(home, '.config')]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, '.zshrc'), '');
  fs.writeFileSync(path.join(fixtureDir, 'README.md'), '# Stage 2 synthetic project\n');
  const port = await freePort();
  const proxy = await startProxy(`http://127.0.0.1:${port}`);
  localOrigin(proxy.origin);
  const runFile = path.join(sandbox, runFileName);
  const run = {
    version: 1, kind: 'warp-stage2', sandbox, baseDir, stateDir, fixtureDir,
    runnerPid: process.pid, serverPid: null, startedAt: null,
    serverOrigin: `http://127.0.0.1:${port}`, proxyOrigin: proxy.origin,
    controlSocket: path.join(sandbox, 'control.sock'),
    ...prerequisites,
    daemons: [], restarts: 0,
    deadline: new Date(Date.now() + timeoutMinutes * 60000).toISOString(),
    machine: { cpu: os.cpus()[0].model, memoryGB: Math.round(os.totalmem() / 1024 ** 3), os: `${os.platform()} ${os.release()} ${os.arch()}`, node: process.version, browser: 'record browser/version with the manual pass' },
  };
  const publish = () => writeJson(runFile, run);
  const capturedDaemons = new Map();
  const pendingCaptures = new Set();
  let child;
  let cookie;
  let closing = false;
  let busy = false;
  const control = net.createServer();
  const controlSockets = new Set();
  const childEnv = {
    PATH: `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    TMPDIR: path.join(sandbox, 'tmp'), SHELL: '/bin/zsh', ZDOTDIR: home,
    LANG: 'en_US.UTF-8', TERM: 'xterm-256color',
    T3CODE_HOME: baseDir, T3CODE_HOST: '127.0.0.1', T3CODE_PORT: String(port),
    T3CODE_NO_BROWSER: 'true', T3CODE_TAILSCALE_SERVE: 'false',
    T3CODE_TELEMETRY_ENABLED: 'false', OTEL_SDK_DISABLED: 'true',
    T3CODE_WARP_BUNDLE_DIR: prerequisites.bundleDir, T3CODE_PANELWARP_DIR: path.join(REPO, 'panelwarp'),
    BENCH_STAGE2_SANDBOX: sandbox, BENCH_STAGE2_REPO_ROOT: T3,
    BENCH_STAGE2_DAEMON_SCRIPT: path.join(REPO, 'panelwarp/daemon.js'),
  };

  async function start() {
    const log = fs.openSync(path.join(sandbox, 'server.log'), 'a', 0o600);
    let output = '';
    let failed;
    child = spawn(process.execPath, ['--require', path.join(REPO, 'bench/stage2-capture.cjs'), path.join(T3, 'scripts/warp-cli.ts'), 'serve', '--base-dir', baseDir, '--host', '127.0.0.1', '--port', String(port), '--no-browser'], {
      cwd: fixtureDir, env: childEnv, stdio: ['ignore', 'pipe', log, 'ipc'],
    });
    fs.closeSync(log);
    const spawned = child;
    const logStream = fs.createWriteStream(path.join(sandbox, 'server.log'), { flags: 'a', mode: 0o600 });
    child.stdout.pipe(logStream);
    child.stdout.on('data', (data) => { output = (output + data.toString()).slice(-128 * 1024); });
    child.on('error', (error) => { failed = error; });
    child.on('exit', (code, signal) => { failed = new Error(`captured server exited (${code ?? signal})`); });
    child.on('message', (message) => {
      if (message?.type === 'stage2-daemon-exit') {
        capturedDaemons.delete(message.pid);
      } else if (message?.type === 'stage2-daemon' && message.pid > 0 && canonical(message.stateFile) === path.join(stateDir, 'warp/daemon/pty-host.json')) {
        const capture = processIdentity(message.pid).then((identity) => {
          if (!identity.includes(path.join(REPO, 'panelwarp/daemon.js'))) return;
          capturedDaemons.set(message.pid, { pid: message.pid, nonce: message.nonce, stateFile: message.stateFile, identity });
          run.daemons = [...capturedDaemons.values()];
          publish();
        }).catch(() => {});
        pendingCaptures.add(capture);
        void capture.finally(() => pendingCaptures.delete(capture));
        return;
      } else return;
      run.daemons = [...capturedDaemons.values()];
      publish();
    });
    run.serverPid = child.pid;
    run.startedAt = null;
    publish();
    const deadline = Date.now() + 120000;
    let credential;
    while (Date.now() < deadline) {
      if (failed) throw failed;
      try {
        const runtime = JSON.parse(fs.readFileSync(path.join(stateDir, 'server-runtime.json'), 'utf8'));
        if (runtime.pid === spawned.pid && runtime.origin === run.serverOrigin && runtime.port === port) {
          credential = /pairing\s*url:\s*(https?:\/\/\S+)/i.exec(output)?.[1];
          if (credential) {
            run.startedAt = runtime.startedAt;
            publish();
            readRun(runFile);
            break;
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!run.startedAt) throw new Error(`server readiness deadline, inspect ${path.join(sandbox, 'server.log')}`);
    if (!cookie) {
      run.lazyBeforeUse = !fs.existsSync(path.join(stateDir, 'warp/daemon/pty-host.json'));
      publish();
      const token = new URLSearchParams(new URL(credential).hash.slice(1)).get('token');
      if (!token) throw new Error('startup pairing URL has no token');
      ({ cookie } = await pair(run.proxyOrigin, token));
    }
    const browserPairing = await mintPairing(run.proxyOrigin, cookie);
    const url = new URL('/pair', run.proxyOrigin);
    url.hash = new URLSearchParams({ token: browserPairing.credential }).toString();
    writeJson(path.join(sandbox, 'pairing.private.json'), { pairingUrl: url.toString(), expiresAt: browserPairing.expiresAt });
    writeJson(path.join(sandbox, 'bench-env.private.json'), {
      BENCH_STAGE2_RUN_FILE: runFile, BENCH_T3_STATE_DIR: stateDir, BENCH_T3_ORIGIN: run.proxyOrigin,
      BENCH_OUT_DIR: path.join(sandbox, 'results'), BENCH_PROFILE_DIR: path.join(sandbox, 'browser-profile'),
    });
  }

  async function restart() {
    readRun(runFile);
    if (run.restarts >= 3) throw new Error('runner restart budget exhausted (3)');
    run.restarts++;
    await stopChild(child);
    await start();
    return { serverPid: run.serverPid, restarts: run.restarts };
  }

  async function close() {
    if (closing) return;
    closing = true;
    clearTimeout(deadlineTimer);
    await proxy.close();
    await stopChild(child);
    await Promise.all(pendingCaptures);
    for (const daemon of capturedDaemons.values()) {
      try {
        // Captured spawn and start identity own cleanup, even before the daemon writes state
        if (!inside(canonical(sandbox), canonical(daemon.stateFile))) continue;
        if (await processIdentity(daemon.pid) !== daemon.identity) continue;
        process.kill(daemon.pid, 'SIGTERM');
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          try { if (await processIdentity(daemon.pid) !== daemon.identity) break; }
          catch { break; }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        try { if (await processIdentity(daemon.pid) === daemon.identity) process.kill(daemon.pid, 'SIGKILL'); }
        catch {}
      } catch {}
    }
    run.stoppedAt = new Date().toISOString();
    publish();
    for (const socket of controlSockets) socket.destroy();
    control.close();
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    resolveStopped();
  }
  let resolveStopped;
  const stopped = new Promise((resolve) => { resolveStopped = resolve; });
  const onSignal = () => { void close(); };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  const deadlineTimer = setTimeout(() => { void close(); }, timeoutMinutes * 60000);
  try {
    await start();
    control.on('connection', (socket) => {
      controlSockets.add(socket);
      socket.once('close', () => controlSockets.delete(socket));
      socket.setTimeout(900000, () => socket.destroy());
      socket.setEncoding('utf8');
      socket.on('error', () => {});
      let input = '';
      socket.on('data', async (data) => {
        input += data;
        if (input.length > 8192) return socket.destroy();
        if (!input.includes('\n')) return;
        socket.removeAllListeners('data');
        if (busy) return socket.end(`${JSON.stringify({ ok: false, error: 'runner control is busy' })}\n`);
        busy = true;
        try {
          const args = JSON.parse(input);
          let result;
          if (args.command === 'status') result = { ...run, proxyCounters: proxy.counters };
          else if (args.command === 'restart') result = await restart();
          else if (args.command === 'disconnect') { proxy.disconnect(Boolean(args.ptyOnly)); result = 'disconnected'; }
          else if (args.command === 'slow') { proxy.slow(args.bytesPerSecond, args.durationMs); result = 'PTY downstream throttle updated'; }
          else if (args.command === 'pair') {
            const pairing = await mintPairing(run.proxyOrigin, cookie);
            const url = new URL('/pair', run.proxyOrigin);
            url.hash = new URLSearchParams({ token: pairing.credential }).toString();
            writeJson(path.join(sandbox, 'pairing.private.json'), { pairingUrl: url.toString(), expiresAt: pairing.expiresAt });
            result = { pairingFile: path.join(sandbox, 'pairing.private.json') };
          } else if (args.command === 'check') {
            readRun(runFile);
            const resultFile = path.join(sandbox, 'functional-results.json');
            try {
              const checks = await functionalChecks({ run, cookie, proxy, restart, idleMs: args.idleTenMinutes ? 600000 : 0 });
              writeJson(resultFile, { machine: run.machine, lazyBeforeUse: run.lazyBeforeUse, checks, browserChecks: 'pending manual integration' });
              result = { resultFile, passed: checks.length };
            } catch (error) {
              writeJson(resultFile, { machine: run.machine, error: error.message, checks: error.checks, browserChecks: 'pending manual integration' });
              throw error;
            }
          } else if (args.command === 'stop') result = 'stopping';
          else throw new Error('unknown runner command');
          socket.end(`${JSON.stringify({ ok: true, result })}\n`);
          if (args.command === 'stop') setImmediate(() => { void close(); });
        } catch (error) { socket.end(`${JSON.stringify({ ok: false, error: error.message })}\n`); }
        finally { busy = false; }
      });
    });
    await new Promise((resolve, reject) => { control.once('error', reject); control.listen(run.controlSocket, resolve); });
    fs.chmodSync(run.controlSocket, 0o600);
    console.log(JSON.stringify({ runFile, proxyOrigin: run.proxyOrigin, fixtureDir, pairingFile: path.join(sandbox, 'pairing.private.json'), deadline: run.deadline }));
    await stopped;
  } finally { await close(); }
}

export async function sendControl(runFile, command) {
  const run = readRun(runFile, { runtime: false });
  return new Promise((resolve, reject) => {
    const socket = net.connect(run.controlSocket);
    let output = '';
    socket.setEncoding('utf8');
    socket.setTimeout(command.idleTenMinutes ? 850000 : 180000, () => socket.destroy(new Error('control deadline')));
    socket.on('connect', () => socket.write(`${JSON.stringify(command)}\n`));
    socket.on('data', (data) => { output += data; });
    socket.on('error', reject);
    socket.on('end', () => {
      try {
        const response = JSON.parse(output);
        if (!response.ok) throw new Error(response.error);
        resolve(response.result);
      } catch (error) { reject(error); }
    });
  });
}

async function main() {
  const [mode, ...argv] = process.argv.slice(2);
  const { values } = (await import('node:util')).parseArgs({ args: argv, options: {
    bundle: { type: 'string' }, 'out-dir': { type: 'string' }, 'timeout-minutes': { type: 'string' },
    'run-file': { type: 'string' }, command: { type: 'string' }, 'bytes-per-second': { type: 'string' }, 'duration-ms': { type: 'string' },
    'pty-only': { type: 'boolean' }, 'idle-ten-minutes': { type: 'boolean' },
  } });
  if (mode === 'serve' && values.bundle) return serve({ bundleDir: values.bundle, outDir: values['out-dir'], timeoutMinutes: Number(values['timeout-minutes'] ?? 30) });
  if (mode === 'prepare' && values.bundle) return console.log(JSON.stringify(preflight(values.bundle)));
  if (mode === 'control' && values['run-file'] && values.command) return console.log(JSON.stringify(await sendControl(values['run-file'], {
    command: values.command, ptyOnly: values['pty-only'], idleTenMinutes: values['idle-ten-minutes'],
    bytesPerSecond: Number(values['bytes-per-second'] ?? 0), durationMs: Number(values['duration-ms'] ?? 0),
  })));
  throw new Error('usage: node bench/stage2.mjs prepare|serve --bundle DIR, or control --run-file FILE --command status|pair|check|restart|disconnect|slow|stop');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
