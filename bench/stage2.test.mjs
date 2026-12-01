import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { canonical, localOrigin, readRun, safeStateDir, stage2BenchRun } from './stage2-isolation.mjs';
import { startProxy } from './stage2-proxy.mjs';
import { preflight } from './stage2.mjs';

const require = createRequire(new URL('../panelwarp/package.json', import.meta.url));
const { WebSocket, WebSocketServer } = require('ws');
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-stage2-fixture-'));
  fs.chmodSync(dir, 0o700);
  return fs.realpathSync(dir);
};
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

function fixtureRun() {
  const sandbox = scratch();
  const baseDir = path.join(sandbox, 't3');
  const stateDir = path.join(baseDir, 'userdata');
  fs.mkdirSync(stateDir, { recursive: true });
  const runFile = path.join(sandbox, 'run.json');
  const run = { version: 1, kind: 'warp-stage2', sandbox, baseDir, stateDir, runnerPid: process.pid, serverPid: process.pid, serverOrigin: 'http://127.0.0.1:60123', proxyOrigin: 'http://127.0.0.1:60124', controlSocket: path.join(sandbox, 'control.sock'), startedAt: '2026-11-16T00:00:00Z' };
  write(runFile, run);
  write(path.join(stateDir, 'server-runtime.json'), { pid: process.pid, origin: run.serverOrigin, port: 60123, startedAt: run.startedAt });
  return { run, runFile };
}

test('isolated userdata requires canonical sandbox, captured PID and explicit proxy origin', () => {
  const { run, runFile } = fixtureRun();
  const env = { BENCH_STAGE2_RUN_FILE: runFile, BENCH_T3_STATE_DIR: run.stateDir, BENCH_T3_ORIGIN: run.proxyOrigin };
  assert.equal(stage2BenchRun(env).serverPid, process.pid);
  assert.throws(() => stage2BenchRun({ ...env, BENCH_T3_ORIGIN: run.serverOrigin }), /do not match/);
  assert.throws(() => stage2BenchRun({ ...env, BENCH_T3_STATE_DIR: undefined }), /explicit/);
  assert.throws(() => safeStateDir(path.join(os.homedir(), '.t3/userdata')), /real T3 home/);
  assert.throws(() => localOrigin('http://127.0.0.1:3773'), /high-port/);
  assert.throws(() => localOrigin('http://localhost:60124'), /127.0.0.1/);
  const runtimeFile = path.join(run.stateDir, 'server-runtime.json');
  const runtime = JSON.parse(fs.readFileSync(runtimeFile));
  write(runtimeFile, { ...runtime, pid: process.pid + 1 });
  assert.throws(() => readRun(runFile), /captured identity/);
  write(runtimeFile, { ...runtime, startedAt: 'wrong-start' });
  assert.throws(() => readRun(runFile), /captured identity/);
});

test('symlinked state and runtime paths cannot escape the sandbox', () => {
  const { run, runFile } = fixtureRun();
  const outside = scratch();
  const link = path.join(run.sandbox, 'outside');
  fs.symlinkSync(outside, link);
  assert.equal(canonical(path.join(link, 'missing/leaf')), path.join(outside, 'missing/leaf'));
  assert.throws(() => safeStateDir(path.join(link, 'userdata'), run.sandbox), /escaped/);
  fs.renameSync(path.join(run.stateDir, 'server-runtime.json'), path.join(outside, 'server-runtime.json'));
  fs.symlinkSync(path.join(outside, 'server-runtime.json'), path.join(run.stateDir, 'server-runtime.json'));
  assert.throws(() => readRun(runFile), /runtime file escaped/);
});

test('reused T3 helper accepts runner userdata and refuses a different proxy origin', async () => {
  const { run, runFile } = fixtureRun();
  const home = path.join(run.sandbox, 'home');
  const env = { HOME: home, BENCH_STAGE2_RUN_FILE: runFile, BENCH_T3_STATE_DIR: run.stateDir, BENCH_T3_ORIGIN: run.proxyOrigin };
  const source = `const t3 = await import(${JSON.stringify(new URL('./t3.mjs', import.meta.url).href)}); console.log(t3.t3ServerPid())`;
  const exec = promisify(execFile);
  assert.equal((await exec(process.execPath, ['--input-type=module', '-e', source], { env })).stdout.trim(), String(process.pid));
  await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', source], { env: { ...env, BENCH_T3_ORIGIN: run.serverOrigin } }), /do not match the runner/);
  const legacySource = `const t3 = await import(${JSON.stringify(new URL('./t3.mjs', import.meta.url).href)}); console.log(t3.T3_STATE_DIR)`;
  const legacyDev = canonical(path.join(home, '.t3/dev'));
  await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', legacySource], { env: { HOME: home, BENCH_STAGE2_SANDBOX: run.sandbox } }), /requires its runner manifest/);
  assert.equal((await exec(process.execPath, ['--input-type=module', '-e', legacySource], { env: { HOME: home, BENCH_T3_STATE_DIR: legacyDev } })).stdout.trim(), legacyDev);
  await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', legacySource], { env: { HOME: home, BENCH_T3_STATE_DIR: path.join(home, '.t3/userdata') } }), /real T3 home/);
});

async function fixtureProxy(t) {
  const upgrades = new Set();
  const received = [];
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ host: request.headers.host, origin: request.headers.origin, forwardedProto: request.headers['x-forwarded-proto'], forwardedHost: request.headers['x-forwarded-host'], url: request.url }));
  });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    if (request.url === '/denied') return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    wss.handleUpgrade(request, socket, head, (ws) => {
      upgrades.add(ws);
      ws.on('close', () => upgrades.delete(ws));
      ws.send(JSON.stringify({ path: request.url, host: request.headers.host, origin: request.headers.origin }));
      ws.on('message', (data) => {
        const text = data.toString();
        received.push({ path: request.url, text });
        if (text === 'flood') ws.send(Buffer.alloc(65536, 'x'));
        else ws.send(text);
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const proxy = await startProxy(`http://127.0.0.1:${server.address().port}`);
  t.after(async () => {
    await proxy.close();
    for (const ws of upgrades) ws.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  return { proxy, received, upgrades };
}

async function open(origin, route) {
  const ws = new WebSocket(`${origin.replace('http:', 'ws:')}${route}`, { headers: { origin }, handshakeTimeout: 3000 });
  const greeting = once(ws, 'message');
  await once(ws, 'open');
  return { ws, greeting: JSON.parse((await greeting)[0].toString()) };
}

test('HTTP and upgrade proxy preserve Host, Origin and forwarded HTTPS headers', async (t) => {
  const { proxy } = await fixtureProxy(t);
  const response = await fetch(`${proxy.origin}/fixture?query=1`, { headers: { origin: proxy.origin, 'x-forwarded-proto': 'https', 'x-forwarded-host': 'code.example.com' } });
  assert.deepEqual(await response.json(), { host: new URL(proxy.origin).host, origin: proxy.origin, forwardedProto: 'https', forwardedHost: 'code.example.com', url: '/fixture?query=1' });
  const { ws, greeting } = await open(proxy.origin, '/ws');
  assert.deepEqual(greeting, { path: '/ws', host: new URL(proxy.origin).host, origin: proxy.origin });
  const echoed = once(ws, 'message');
  ws.send('T3 input');
  assert.equal((await echoed)[0].toString(), 'T3 input');
  const denied = new WebSocket(`${proxy.origin.replace('http:', 'ws:')}/denied`);
  denied.on('error', () => {});
  const [, reply] = await once(denied, 'unexpected-response');
  assert.equal(reply.statusCode, 401);
  reply.resume();
  denied.terminate();
  ws.terminate();
});

test('T3 request URL honors forwarded HTTPS without replacing the public Host', async () => {
  const requireServer = createRequire(new URL('../t3code/apps/server/package.json', import.meta.url));
  const { fromWeb } = requireServer('effect/http/HttpServerRequest');
  const { requestUrl } = await import('../t3code/apps/server/src/requestUrl.ts');
  for (const [forwardedProto, expected] of [['https', 'https:'], ['http', 'http:']]) {
    const request = fromWeb(new Request('http://code.example.com/api/auth/session', { headers: { host: 'code.example.com', 'x-forwarded-proto': forwardedProto } }));
    const result = requestUrl(request);
    assert.equal(result._tag, 'Some');
    assert.equal(result.value.protocol, expected);
    assert.equal(result.value.host, 'code.example.com');
  }
});

test('slow PTY downstream keeps upstream input, T3 and settings streams independent', async (t) => {
  const { proxy, received, upgrades } = await fixtureProxy(t);
  const pty = await open(proxy.origin, '/api/warp/pty');
  const t3 = await open(proxy.origin, '/ws');
  const settings = await open(proxy.origin, '/api/warp/settings');
  proxy.slow(1024, 120000);
  const firstPtyBytes = once(pty.ws._socket, 'data');
  pty.ws.send('flood');
  await firstPtyBytes;
  pty.ws.send('ctrl-c');
  const responsive = once(t3.ws, 'message');
  t3.ws.send('responsive');
  assert.equal((await responsive)[0].toString(), 'responsive');
  assert.ok(received.some((message) => message.text === 'ctrl-c'), 'PTY input reached upstream during slow output');
  assert.ok(proxy.counters.ptyDownstreamBytes < 65536, 'PTY downstream remains queued');
  const changed = once(settings.ws, 'message');
  settings.ws.send('settings');
  assert.equal((await changed)[0].toString(), 'settings');
  const closed = once(pty.ws, 'close');
  proxy.disconnect(true);
  await closed;
  assert.equal(t3.ws.readyState, WebSocket.OPEN);
  assert.equal(settings.ws.readyState, WebSocket.OPEN);
  proxy.slow(0, 0);
  const reconnected = await open(proxy.origin, '/api/warp/pty');
  assert.equal(reconnected.greeting.path, '/api/warp/pty');
  assert.throws(() => proxy.slow(100, 120001), /120000/);
  for (const ws of [t3.ws, settings.ws, reconnected.ws, ...upgrades]) ws.terminate();
});

test('source preload ignores fixture env files and captures only owned daemon spawns', async () => {
  const sandbox = scratch();
  const stateDir = path.join(sandbox, 't3/userdata/warp/daemon');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(sandbox, '.env'), 'DO_NOT_READ=real-config');
  const daemonScript = path.join(sandbox, 'dummy-daemon.cjs');
  fs.writeFileSync(daemonScript, 'process.exit(0)');
  const source = path.join(sandbox, 'capture-fixture.cjs');
  fs.writeFileSync(source, `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    if (fs.readFileSync(${JSON.stringify(path.join(sandbox, '.env'))}, 'utf8') !== '') throw Error('env was read');
    const child = spawn(process.execPath, [${JSON.stringify(daemonScript)}], { env: { WARP_PANEL_STATE: ${JSON.stringify(path.join(stateDir, 'pty-host.json'))}, WARP_PANEL_NONCE: 'fixture-nonce' } });
    child.on('exit', () => process.disconnect());
  `);
  const child = spawn(process.execPath, ['--require', path.join(import.meta.dirname, 'stage2-capture.cjs'), source], {
    env: { BENCH_STAGE2_REPO_ROOT: sandbox, BENCH_STAGE2_SANDBOX: sandbox, BENCH_STAGE2_DAEMON_SCRIPT: daemonScript },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const messages = [];
  child.on('message', (message) => messages.push(message));
  assert.equal((await once(child, 'exit'))[0], 0);
  assert.equal(messages[0].type, 'stage2-daemon');
  assert.ok(messages[0].pid > 0);
  assert.equal(messages[0].nonce, 'fixture-nonce');
});

test('Node 26 node-pty helper starts a shell with a synthetic home', async () => {
  const home = scratch();
  const pty = require('node-pty');
  const term = pty.spawn('/bin/zsh', ['-f', '-c', "printf 'stage2-%s' pty-ok"], { cwd: home, env: { HOME: home, ZDOTDIR: home, PATH: '/usr/bin:/bin', TERM: 'xterm-256color' }, cols: 80, rows: 24 });
  const result = await new Promise((resolve, reject) => {
    let output = '';
    const deadline = setTimeout(() => { term.kill(); reject(new Error('fixture PTY deadline')); }, 10000);
    term.onData((data) => { output += data; });
    term.onExit(({ exitCode }) => { clearTimeout(deadline); resolve({ output, exitCode }); });
  });
  assert.deepEqual(result, { output: 'stage2-pty-ok', exitCode: 0 });
});

test('preflight refuses a missing production bundle without launching a runtime', () => {
  assert.throws(() => preflight(path.join(scratch(), 'missing-bundle')), /prerequisite missing/);
});
