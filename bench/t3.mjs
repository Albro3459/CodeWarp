// Shared pieces for the scripts that drive Warp inside the T3 Code dev server: its origin, a
// browser session in the bench Chrome, and the T3 server's process
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { REPO, openBackgroundPage, waitPrompt } from './lib.mjs';
import { canonical, inside, safeStateDir, stage2BenchRun } from './stage2-isolation.mjs';

const PROBE = fs.readFileSync(path.join(REPO, 'bench/probe.js'), 'utf8');

/** The dev page's origin, the Vite port from the `[dev-runner]` line */
export const T3_ORIGIN = new URL(process.env.BENCH_T3_ORIGIN || 'http://localhost:5733').origin;
/** The dev server's state folder. A linked worktree keeps it in `<worktree>/.t3/userdata`. Never
 * the live install's userdata */
export const T3_STATE_DIR = canonical(process.env.BENCH_T3_STATE_DIR || path.join(os.homedir(), '.t3/dev'));
// Legacy scenarios keep their dev default. Stage 2 requires the runner's explicit identity
if (!stage2BenchRun() && process.env.BENCH_T3_STATE_DIR && T3_STATE_DIR !== canonical(path.join(os.homedir(), '.t3/dev'))) safeStateDir(T3_STATE_DIR);

/** panelwarp's copy of `ws`, so the bench needs no install of its own */
export const WebSocket = createRequire(path.join(REPO, 'panelwarp/package.json'))('ws');

/** The T3 server's pid, from the runtime file it writes at startup. `node --watch` restarts it
 * under a new pid, so read it again after a restart */
export function t3ServerPid() {
  const run = stage2BenchRun();
  if (run) return run.serverPid;
  return JSON.parse(fs.readFileSync(path.join(T3_STATE_DIR, 'server-runtime.json'), 'utf8')).pid;
}

/** The PTY daemon's pid. Its state file also holds the daemon token, which is never read here */
export function daemonPid() {
  const run = stage2BenchRun();
  const file = canonical(path.join(T3_STATE_DIR, 'warp/daemon/pty-host.json'));
  if (run && !inside(canonical(run.sandbox), file)) throw new Error('daemon state escaped runner sandbox');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (run && !run.daemons.some((daemon) => daemon.pid === state.pid && daemon.nonce === state.nonce)) {
    throw new Error('daemon was not captured by the Stage 2 runner');
  }
  return state.pid;
}

/** Cookie header for the dev server, from the bench Chrome's session. The first run pairs the
 * bench Chrome with BENCH_T3_PAIRING_URL: a pairing link from the dev page's Settings, which
 * carries standard scopes, or the startup pairing URL the dev server prints, which carries admin
 * ones. Neither is ever printed or saved */
export async function t3Cookie(chrome) {
  const run = stage2BenchRun();
  if (run && process.env.BENCH_T3_PAIRING_URL && new URL(process.env.BENCH_T3_PAIRING_URL).origin !== run.proxyOrigin) {
    throw new Error('Stage 2 pairing must use the runner proxy origin');
  }
  const context = chrome.browser.contexts()[0];
  // T3's page also sets locale cookies, which are no session
  const sessionCookies = async () => (await context.cookies(T3_ORIGIN)).filter((cookie) => cookie.name.startsWith('t3_'));
  let cookies = await sessionCookies();
  if (!cookies.length && process.env.BENCH_T3_PAIRING_URL) {
    const page = await openBackgroundPage(chrome, context);
    await page.goto(process.env.BENCH_T3_PAIRING_URL);
    await page.waitForURL((url) => !url.pathname.startsWith('/pair'), { timeout: 30000 });
    await page.close();
    cookies = await sessionCookies();
  }
  if (!cookies.length) throw new Error(`no T3 session in the bench Chrome for ${T3_ORIGIN}. Set BENCH_T3_PAIRING_URL once`);
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

/** Fails fast, with what to do, when the bench Chrome has no session the dev server accepts or
 * the dev server has no Warp bundle. Otherwise each page would wait two minutes for a shell */
export async function checkT3(chrome) {
  const response = await fetch(`${T3_ORIGIN}/api/warp/`, { method: 'HEAD', headers: { cookie: await t3Cookie(chrome) } });
  if (response.status === 401 || response.status === 403) {
    throw new Error(`the dev server refused the bench session (${response.status}). Pair again with BENCH_T3_PAIRING_URL`);
  }
  if (response.status === 503) throw new Error('the dev server has no Warp bundle. Set T3CODE_WARP_BUNDLE_DIR and T3CODE_PANELWARP_DIR');
  if (!response.ok) throw new Error(`HEAD /api/warp/ answered ${response.status}`);
}

/** Opens a blank page in a browser context of its own, which stands in for another browser: its
 * own localStorage, with the bench Chrome's T3 cookie copied in. Playwright files the page under
 * the default context. Close it with closeOtherBrowser */
export async function openOtherBrowser(chrome) {
  const { browserContextId } = await chrome.system.send('Target.createBrowserContext', { disposeOnDetach: true });
  const cookies = (await chrome.browser.contexts()[0].cookies(T3_ORIGIN)).map(
    ({ name, value, domain, path, expires, httpOnly, secure, sameSite }) => ({ name, value, domain, path, expires, httpOnly, secure, sameSite }),
  );
  await chrome.system.send('Storage.setCookies', { cookies, browserContextId });
  const opened = chrome.browser.contexts()[0].waitForEvent('page');
  await chrome.system.send('Target.createTarget', { url: 'about:blank', newWindow: true, background: true, browserContextId });
  return { page: await opened, browserContextId };
}

export async function closeOtherBrowser(chrome, { page, browserContextId }) {
  await page.close().catch(() => {});
  await chrome.system.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
}

/** Saves Warp settings (bare keys to values, null to reset) in T3's server copy, which every host
 * page starts from, so a scenario's settings can't be replaced by it. Resolves once saved */
export async function setT3Settings(chrome, values) {
  const url = new URL('/api/warp/settings', T3_ORIGIN.replace(/^http/, 'ws'));
  const ws = new WebSocket(url, { headers: { cookie: await t3Cookie(chrome), origin: T3_ORIGIN } });
  const changes = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [`warp:${key}`, value === null ? null : JSON.stringify(JSON.stringify(value))]),
  );
  try {
    await new Promise((resolve, reject) => {
      ws.on('error', reject);
      ws.on('close', (code) => reject(new Error(`settings socket closed with ${code}`)));
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'snapshot') {
          if (!msg.canWrite) reject(new Error('the bench session cannot save settings'));
          ws.send(JSON.stringify({ type: 'save', changes }));
        } else if (msg.type === 'saved') {
          resolve();
        }
      });
    });
  } finally {
    ws.close();
  }
}

/** Sends one request over T3's `/ws` RPC socket, as T3's client does, and resolves to its value.
 * Effect RPC's JSON protocol: a `Request` goes out and an `Exit` comes back */
export async function t3Rpc(chrome, tag, payload) {
  const url = new URL('/ws', T3_ORIGIN.replace(/^http/, 'ws'));
  url.searchParams.set('orchestrationProtocol', '2');
  const ws = new WebSocket(url, { headers: { cookie: await t3Cookie(chrome), origin: T3_ORIGIN } });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${tag} got no answer in 30 s`)), 30000);
      ws.on('error', reject);
      ws.on('unexpected-response', (_, response) => reject(new Error(`/ws answered ${response.statusCode}`)));
      ws.on('close', (code) => reject(new Error(`/ws closed with ${code} before ${tag} answered`)));
      ws.on('open', () => ws.send(JSON.stringify({ _tag: 'Request', id: '1', tag, payload, headers: [] })));
      ws.on('message', (data) => {
        const message = JSON.parse(data.toString());
        if (message._tag === 'Ping') ws.send(JSON.stringify({ _tag: 'Pong' }));
        if (message._tag !== 'Exit' || String(message.requestId) !== '1') return;
        clearTimeout(timer);
        if (message.exit._tag === 'Success') resolve(message.exit.value);
        else reject(new Error(`${tag} failed: ${JSON.stringify(message.exit).slice(0, 500)}`));
      });
    });
  } finally {
    ws.close();
  }
}

/** Sends an orchestration command the way T3's client does (`thread.create`, `thread.archive`,
 * `thread.unarchive`, `thread.delete`), with a fresh command id */
export const t3Dispatch = (chrome, command) =>
  t3Rpc(chrome, 'orchestration.dispatchCommand', { commandId: crypto.randomUUID(), ...command });

/** URL of the Warp PTY route on the dev origin, as the host page builds it */
export function ptyUrl(params) {
  const url = new URL('/api/warp/pty', T3_ORIGIN.replace(/^http/, 'ws'));
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value));
  return url.toString();
}

/** Opens the dev page at `route` in a background window of its own, or in `page`, with the
 * extra init script `init` if given. The probe
 * runs only in Warp's frame (and in a frame's first, empty document, see probe.js), so T3's own
 * sockets and frames stay out of its records */
export async function openT3(chrome, route = '/', { page: given, init } = {}) {
  const context = chrome.browser.contexts()[0];
  const page = given ?? (await openBackgroundPage(chrome, context));
  if (init) await page.addInitScript(init);
  const cdp = await context.newCDPSession(page);
  await page.addInitScript({
    content: `if (location.pathname.startsWith('/api/warp/') || (window.parent !== window && location.href === 'about:blank')) {${PROBE}\n}`,
  });
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const { windowId } = await chrome.system.send('Browser.getWindowForTarget', {
    targetId: (await cdp.send('Target.getTargetInfo')).targetInfo.targetId,
  });
  await chrome.system.send('Browser.setWindowBounds', { windowId, bounds: { width: 1440, height: 900 } });
  const rendererCpu = async () => {
    const { processInfo } = await chrome.system.send('SystemInfo.getProcessInfo');
    return new Map(processInfo.filter((p) => p.type === 'renderer').map((p) => [p.id, p.cpuTime]));
  };
  const cpuBefore = await rendererCpu();
  await page.goto(new URL(route, T3_ORIGIN).toString(), { waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid=composer-editor], [data-testid=sidebar-row-card]').first().waitFor({ timeout: 60000 });
  // The page's renderer is the one that did the work of loading it, as in openWarp
  const cpuAfter = await rendererCpu();
  const worked = (pid) => cpuAfter.get(pid) - (cpuBefore.get(pid) ?? 0);
  const rendererPid = [...cpuAfter.keys()].sort((a, b) => worked(b) - worked(a))[0];
  return { page, cdp, chrome, rendererPid };
}

/** Waits for Warp's iframe in a T3 page (the first frame under `url`) and, unless `prompt` is
 * false, its first usable prompt. Returns an object shaped like openWarp's, so lib.mjs's helpers drive the frame: they
 * evaluate in the frame and type with the page's keyboard, which goes to whatever has focus */
export async function attachWarpFrame(t3, { timeout = 60000, url = `${T3_ORIGIN}/api/warp/`, prompt = true } = {}) {
  const started = Date.now();
  let frame = null;
  while (!frame) {
    frame = t3.page.frames().find((f) => f.url().startsWith(url));
    if (!frame && Date.now() - started > timeout) throw new Error('no Warp frame');
    if (!frame) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await frame.waitForFunction(() => window.__bench, null, { timeout });
  const facade = {
    evaluate: (fn, arg) => frame.evaluate(fn, arg),
    keyboard: t3.page.keyboard,
    mouse: t3.page.mouse,
    screenshot: (options) => t3.page.screenshot(options),
    close: () => t3.page.close(),
  };
  const warp = { page: facade, frame, cdp: t3.cdp, chrome: t3.chrome, rendererPid: t3.rendererPid, sockets: 0 };
  // A restored Warp takes over running shells, whose prompts came long before
  if (prompt) warp.prompt = await waitPrompt(warp);
  return warp;
}
