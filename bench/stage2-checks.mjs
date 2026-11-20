import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const WebSocket = createRequire(new URL('../panelwarp/package.json', import.meta.url))('ws');
const timeout = (ms) => AbortSignal.timeout(ms);
const execute = promisify(execFile);
const serverRssKiB = async (pid) => {
  const { stdout } = await execute('ps', ['-p', String(pid), '-o', 'rss='], { timeout: 5000 });
  return Number(stdout.trim());
};

export async function request(origin, route, { cookie, body, method = body ? 'POST' : 'GET', headers = {} } = {}) {
  return fetch(new URL(route, origin), {
    method,
    redirect: 'error',
    signal: timeout(15000),
    headers: { origin, ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

export async function pair(origin, credential) {
  const response = await request(origin, '/api/auth/browser-session', { body: { credential } });
  assert.equal(response.status, 200, 'pairing exchange');
  const cookie = response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  assert.ok(cookie, 'pairing sets a session cookie');
  return { cookie, session: await response.json() };
}

export async function mintPairing(origin, cookie, scopes) {
  const response = await request(origin, '/api/auth/pairing-token', { cookie, body: { ...(scopes ? { scopes } : {}), label: 'Stage 2 fixture' } });
  assert.equal(response.status, 200, 'mint isolated pairing link');
  return response.json();
}

function socketUrl(origin, route) {
  const url = new URL(route, origin);
  url.protocol = 'ws:';
  return url;
}

export function openSocket(origin, route, cookie, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(socketUrl(origin, route), { headers: { origin, ...(cookie ? { cookie } : {}), ...headers }, handshakeTimeout: 10000 });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_request, response) => {
      response.resume();
      reject(new Error(`HTTP ${response.statusCode}`));
      ws.terminate();
    });
    ws.on('error', reject);
  });
}

async function openT3Socket(origin, cookie) {
  const response = await request(origin, '/.well-known/t3/environment');
  assert.equal(response.status, 200);
  const descriptor = await response.json();
  assert.ok(Number.isInteger(descriptor.orchestrationProtocolVersion));
  return openSocket(origin, `/ws?orchestrationProtocol=${descriptor.orchestrationProtocolVersion}`, cookie);
}

async function accessSnapshot(origin, cookie) {
  const ws = await openT3Socket(origin, cookie);
  try {
    return await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('auth access snapshot deadline')), 10000);
      ws.on('error', reject);
      ws.on('message', (data) => {
        try {
          const decoded = JSON.parse(data.toString());
          for (const message of Array.isArray(decoded) ? decoded : [decoded]) {
            if (message._tag === 'Chunk') {
              const snapshot = message.values.find((value) => value.type === 'snapshot');
              if (snapshot) { clearTimeout(deadline); resolve(snapshot.payload); }
            } else if (message._tag === 'Exit') {
              clearTimeout(deadline);
              reject(new Error('auth access subscription failed'));
            }
          }
        } catch (error) { clearTimeout(deadline); reject(error); }
      });
      ws.send(JSON.stringify({ _tag: 'Request', id: 'stage2-access', tag: 'subscribeAuthAccess', payload: {}, headers: [] }));
    });
  } finally { ws.terminate(); }
}

export async function openPane(origin, cookie, params = {}) {
  const query = new URLSearchParams({ shell: 'zsh', shell_path: '/bin/zsh', num_rows: '24', num_cols: '100', ...params });
  // Install listeners before open, since the session control can arrive in the same packet
  const ws = new WebSocket(socketUrl(origin, `/api/warp/pty?${query}`), { headers: { origin, cookie }, handshakeTimeout: 10000 });
  const pane = { ws, session: params.session, output: Buffer.alloc(0), received: 0, closed: false };
  ws.on('message', (data, binary) => {
    if (binary) {
      pane.received += data.length;
      pane.output = Buffer.concat([pane.output, data]).subarray(-64 * 1024);
    } else {
      const message = JSON.parse(data.toString());
      if (message.session) pane.session = message.session;
    }
  });
  ws.on('close', () => { pane.closed = true; });
  ws.on('error', () => {});
  try { await waitPane(pane, () => params.session ? ws.readyState === WebSocket.OPEN : Boolean(pane.session), 'PTY session'); }
  catch (error) { ws.terminate(); throw error; }
  return pane;
}

export function waitPane(pane, predicate, label, ms = 15000) {
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer);
      pane.ws.off('message', check);
      pane.ws.off('open', check);
      pane.ws.off('close', check);
      pane.ws.off('error', failed);
      error ? reject(error) : resolve();
    };
    const check = () => {
      if (predicate()) finish();
      else if (pane.closed) finish(new Error(`closed while waiting for ${label}`));
    };
    const failed = (error) => finish(error);
    const timer = setTimeout(() => finish(new Error(`deadline waiting for ${label}`)), ms);
    pane.ws.on('message', check);
    pane.ws.on('open', check);
    pane.ws.on('close', check);
    pane.ws.on('error', failed);
    check();
  });
}

export async function shellMarker(pane) {
  const marker = randomUUID();
  pane.output = Buffer.alloc(0);
  const started = performance.now();
  pane.ws.send(Buffer.from(`printf '\\n%s%s:%s\\n' '${marker.slice(0, 18)}' '${marker.slice(18)}' "$$"\r`));
  await waitPane(pane, () => new RegExp(`${marker}:\\d+`).test(pane.output.toString()), 'shell marker');
  return { pid: Number(new RegExp(`${marker}:(\\d+)`).exec(pane.output.toString())[1]), ms: performance.now() - started };
}

function rawRequest(origin, route, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(new URL(route, origin), { headers, timeout: 15000 }, (response) => {
      let bytes = 0;
      response.on('data', (data) => { bytes += data.length; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, bytes }));
      response.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('asset deadline')));
    req.on('error', reject);
  });
}

export async function functionalChecks({ run, cookie, proxy, restart, idleMs = 0 }) {
  const checks = [];
  const check = async (name, work) => {
    try {
      const detail = await work();
      checks.push({ name, ok: true, detail });
    } catch (error) {
      checks.push({ name, ok: false, detail: error.message });
      error.checks = checks;
      throw error;
    }
  };
  const origin = run.proxyOrigin;
  const blockPane = randomUUID().replaceAll('-', '');
  // Every Warp HTTP route and socket. All of them need terminal:operate
  const warpRoutes = [
    { route: '/api/warp/' },
    { route: '/api/warp/bundle/assets/client/wasm/warp.js' },
    { route: '/api/warp/layout/' },
    { route: '/api/warp/layout/stage2-origin', method: 'PUT', body: {} },
    { route: '/api/warp/layout/stage2-origin/restore', method: 'POST' },
    { route: `/api/warp/blocks?panes=${blockPane}` },
    { route: `/api/warp/blocks/${blockPane}`, body: {} },
    { route: `/api/warp/drafts/${randomUUID()}/close`, body: { page: 'stage2-origin' } },
    { route: '/api/warp/resolve-paths', body: { cwd: run.fixtureDir, candidates: ['a'] } },
    { route: '/api/warp/settings/file', method: 'PUT', body: { name: 'settings.toml', path: '/nonexistent', expected: '', contents: '' } },
  ];
  const warpSockets = ['/api/warp/pty', '/api/warp/lease', '/api/warp/settings'];
  const expectWarpStatus = async (status, routeCookie, headers) => {
    for (const { route, method, body } of warpRoutes) {
      const response = await request(origin, route, { cookie: routeCookie, method, body, headers });
      assert.equal(response.status, status, `${method ?? (body ? 'POST' : 'GET')} ${route}`);
      await response.body?.cancel();
    }
    for (const route of warpSockets) await assert.rejects(openSocket(origin, route, routeCookie, headers), new RegExp(`HTTP ${status}`), route);
  };
  await check('anonymous Warp routes require pairing', () => expectWarpStatus(401));
  await check('custom web and Warp assets are served through proxy', async () => {
    const page = await request(origin, '/');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.equal(html, fs.readFileSync(path.join(run.webClientDir, 'index.html'), 'utf8'), 'serves this checkout’s built web client');
    assert.ok(html.includes('<html'), 'built web HTML');
    assert.doesNotMatch(html, /https?:\/\/(localhost|app\.t3\.codes)/);
    const host = await request(origin, '/api/warp/', { cookie });
    assert.equal(host.status, 200);
    await host.body.cancel();
    const js = await rawRequest(origin, '/api/warp/bundle/assets/client/wasm/warp.js', { cookie });
    assert.equal(js.status, 200);
    assert.match(js.headers['content-type'], /javascript/);
    const route = '/api/warp/bundle/assets/client/wasm/warp_bg.wasm';
    const wasm = await rawRequest(origin, route, { cookie, 'accept-encoding': 'br' });
    assert.equal(wasm.status, 200);
    assert.equal(wasm.headers['content-type'], 'application/wasm');
    assert.equal(wasm.headers['content-encoding'], 'br');
    assert.equal(wasm.bytes, fs.statSync(path.join(run.bundleDir, 'assets/client/wasm/warp_bg.wasm.br')).size);
    assert.equal(wasm.headers['x-decoded-length'], String(fs.statSync(path.join(run.bundleDir, 'assets/client/wasm/warp_bg.wasm')).size));
    assert.ok(wasm.headers.etag, 'asset ETag');
    assert.equal((await rawRequest(origin, route, { cookie, 'accept-encoding': 'br', 'if-none-match': wasm.headers.etag })).status, 304);
    return { wasmTransferBytes: wasm.bytes, decodedLength: wasm.headers['x-decoded-length'] };
  });
  await check('read-only pairing cannot operate Warp', async () => {
    const pairing = await mintPairing(origin, cookie, ['orchestration:read']);
    const reader = await pair(origin, pairing.credential);
    await expectWarpStatus(403, reader.cookie);
  });
  await check('another origin cannot use the session cookie', async () => {
    const own = await request(origin, '/api/warp/layout/', { cookie });
    assert.equal(own.status, 200, 'the cookie works from the app\'s own origin');
    await own.body?.cancel();
    // Same-site pages the browser would attach the cookie for: another host name, another port, an opaque origin
    const { port } = new URL(origin);
    const foreign = [`http://localhost:${port}`, `http://127.0.0.1:${Number(port) === 1 ? 2 : 1}`, 'null'];
    for (const page of foreign) await expectWarpStatus(401, cookie, { origin: page, 'sec-fetch-site': 'same-site' });
    return { origins: foreign.length, routes: warpRoutes.length, sockets: warpSockets.length };
  });
  await check('revocation closes live PTY and settings sockets', async () => {
    const pairing = await mintPairing(origin, cookie);
    const victim = await pair(origin, pairing.credential);
    const snapshot = await accessSnapshot(origin, victim.cookie);
    const sessionId = snapshot.clientSessions.find((session) => session.current)?.sessionId;
    assert.ok(sessionId, 'dedicated fixture session ID');
    const pane = await openPane(origin, victim.cookie, { cwd: run.fixtureDir });
    const settings = await openSocket(origin, '/api/warp/settings', victim.cookie);
    try {
      const ptyClosed = waitPane(pane, () => pane.closed, 'revoked PTY close');
      const settingsClosed = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('revoked settings close deadline')), 15000);
        settings.once('close', () => { clearTimeout(timer); resolve(); });
      });
      const revoked = request(origin, '/api/auth/clients/revoke', { cookie, body: { sessionId } }).then(async (response) => {
        assert.equal(response.status, 200);
        assert.equal((await response.json()).revoked, true);
      });
      await Promise.all([revoked, ptyClosed, settingsClosed]);
      await assert.rejects(openSocket(origin, '/api/warp/pty', victim.cookie), /HTTP 401/);
    } finally { pane.ws.terminate(); settings.terminate(); }
  });
  const pane = await openPane(origin, cookie, { cwd: run.fixtureDir });
  try {
    await check('PTY typing, compression and proxy reconnect', async () => {
      assert.equal(pane.ws.extensions, '');
      const before = await shellMarker(pane);
      const closed = waitPane(pane, () => pane.closed, 'controlled disconnect');
      proxy.disconnect(true);
      await closed;
      const resumed = await openPane(origin, cookie, { session: pane.session });
      try { assert.equal((await shellMarker(resumed)).pid, before.pid); }
      finally { resumed.ws.close(); }
      return before;
    });
  } finally { pane.ws.terminate(); }
  const active = await openPane(origin, cookie, { cwd: run.fixtureDir });
  try {
    const initial = await shellMarker(active);
    await check('slow PTY output leaves input and T3 traffic responsive', async () => {
      const rssBeforeKiB = await serverRssKiB(run.serverPid);
      proxy.slow(32768, 5000);
      active.ws.send(Buffer.from("for ((i=0;i<100000;i++)); do printf '%080d\\n' $i; done\r"));
      await waitPane(active, () => active.received > 4096, 'bounded flood output');
      const rssDuringKiB = await serverRssKiB(run.serverPid);
      const rpcStarted = performance.now();
      await accessSnapshot(origin, cookie);
      const t3RpcMs = performance.now() - rpcStarted;
      const response = await request(origin, '/api/auth/session', { cookie });
      assert.equal(response.status, 200);
      await response.body.cancel();
      active.ws.send(Buffer.from('\x03'));
      const ctrlCAndDrainMs = (await shellMarker(active)).ms;
      return { ctrlCAndDrainMs, t3RpcMs, receivedBytes: active.received, rssBeforeKiB, rssDuringKiB, rssAfterKiB: await serverRssKiB(run.serverPid) };
    });
    await check('captured test server restart preserves shell', async () => {
      const closed = waitPane(active, () => active.closed, 'server shutdown', 150000);
      await Promise.all([restart(), closed]);
      const resumed = await openPane(origin, cookie, { session: active.session });
      try { assert.equal((await shellMarker(resumed)).pid, initial.pid); }
      finally { resumed.ws.send(JSON.stringify({ close: true })); resumed.ws.close(); }
    });
  } finally { active.ws.terminate(); proxy.slow(0, 0); }
  if (idleMs) {
    const idle = await openPane(origin, cookie, { cwd: run.fixtureDir });
    try {
      const initial = await shellMarker(idle);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, idleMs);
        idle.ws.once('close', () => { clearTimeout(timer); reject(new Error('attached idle pane closed')); });
      });
      assert.equal((await shellMarker(idle)).pid, initial.pid);
      checks.push({ name: 'attached idle pane survives ten minutes', ok: true, detail: { idleMs } });
    } finally { idle.ws.send(JSON.stringify({ close: true })); idle.ws.close(); }
  }
  return checks;
}
