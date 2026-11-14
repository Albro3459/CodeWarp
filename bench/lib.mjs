// Shared pieces for the measurement scenarios in run.mjs: starts the PTY host, attaches to a
// Chrome that is not throttled in the background, drives Warp with real key events and reads
// memory for the processes involved
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.dirname(HERE);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const MB = 1024 * 1024;

const CHROME = process.env.BENCH_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CHROME_PORT = Number(process.env.BENCH_CHROME_PORT || 9241);
const PROFILE_DIR = process.env.BENCH_PROFILE_DIR || path.join(os.homedir(), '.br0wser/profiles/warpbench');
/** Where runs write their raw results and scratch files, kept out of the repo */
export const OUT_DIR = process.env.BENCH_OUT_DIR || path.join(os.tmpdir(), 'warp-bench');

/** Playwright from this repo if installed, else the copy br0wser ships with */
function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const globalModules = path.resolve(path.dirname(process.execPath), '../lib/node_modules');
  for (const id of [
    'playwright-core',
    path.join(globalModules, '@albro3459/br0wser/node_modules/playwright-core'),
    path.join(globalModules, 'playwright-core'),
  ]) {
    try {
      return require(id);
    } catch {}
  }
  throw new Error('playwright-core not found. Install it or set NODE_PATH');
}

/** Starts panelwarp's PTY host on fixed ports, so the page origin and its cached wasm stay the
 * same between runs. Shells start from an empty zsh config unless `userShell` is set, which
 * keeps prompt times comparable and bench commands out of the real shell history */
export async function startServer(bundle, { userShell = false } = {}) {
  const zdotdir = path.join(OUT_DIR, 'zdotdir');
  fs.mkdirSync(zdotdir, { recursive: true });
  fs.writeFileSync(path.join(zdotdir, '.zshrc'), '');
  const child = spawn(process.execPath, [process.env.BENCH_SERVER || path.join(REPO, 'panelwarp/server.js'), bundle], {
    env: {
      ...process.env,
      WARP_PANEL_TOKEN: crypto.randomBytes(16).toString('hex'),
      PTY_PORT: process.env.BENCH_PTY_PORT || '3041',
      STATIC_PORT: process.env.BENCH_STATIC_PORT || '8091',
      ...(userShell ? {} : { ZDOTDIR: zdotdir }),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const pageUrl = await new Promise((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (data) => {
      output += data;
      const match = /^open (\S+)$/m.exec(output);
      if (match) resolve(match[1]);
    });
    child.on('exit', (code) => reject(new Error(`PTY host exited with ${code}`)));
  });
  if (!pageUrl.includes(`:${process.env.BENCH_STATIC_PORT || '8091'}/`)) {
    child.kill();
    throw new Error('the static port was taken, so the cached wasm would not match');
  }
  return { pid: child.pid, pageUrl, stop: () => child.kill() };
}

async function reachable(endpoint) {
  try {
    return (await fetch(`${endpoint}/json/version`)).ok;
  } catch {
    return false;
  }
}

/** Attaches to the bench Chrome, starting it first if it is not running. It stays open between
 * runs. The flags stop Chrome from throttling frames and timers when its window is covered.
 * On macOS it starts through `open -g`, which leaves the app the user is in at the front */
export async function connectChrome() {
  const endpoint = `http://127.0.0.1:${CHROME_PORT}`;
  if (!(await reachable(endpoint))) {
    const flags = [
      `--remote-debugging-port=${CHROME_PORT}`,
      `--user-data-dir=${PROFILE_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      '--window-size=1440,900',
      '--no-startup-window',
    ];
    const app = /^(.*\.app)\/Contents\/MacOS\//.exec(CHROME)?.[1];
    const [command, args] = app ? ['open', ['-g', '-n', '-a', app, '--args', ...flags]] : [CHROME, flags];
    spawn(command, args, { detached: true, stdio: 'ignore' }).unref();
    for (let i = 0; i < 100 && !(await reachable(endpoint)); i++) await sleep(200);
  }
  const { chromium } = loadPlaywright();
  const browser = await chromium.connectOverCDP(endpoint);
  return { browser, system: await browser.newBrowserCDPSession(), version: browser.version() };
}

/** Opens a blank page in a window of its own, behind the app the user is in. A tab in a shared
 * window would be hidden, and a hidden tab stops drawing frames */
export async function openBackgroundPage(chrome, context) {
  const opened = context.waitForEvent('page');
  await chrome.system.send('Target.createTarget', { url: 'about:blank', newWindow: true, background: true });
  return opened;
}

/** Opens the Warp page with the probe installed. `cold` drops the HTTP cache, the compiled code
 * cache and the wasm copy the page host keeps in Cache Storage */
export async function openWarp(chrome, pageUrl, { cold = false, settings = {} } = {}) {
  const context = chrome.browser.contexts()[0];
  const rendererCpu = async () => {
    const { processInfo } = await chrome.system.send('SystemInfo.getProcessInfo');
    return new Map(processInfo.filter((p) => p.type === 'renderer').map((p) => [p.id, p.cpuTime]));
  };
  const cpuBefore = await rendererCpu();
  const page = await openBackgroundPage(chrome, context);
  const cdp = await context.newCDPSession(page);
  await page.addInitScript({ path: path.join(HERE, 'probe.js') });
  // T3's host page keeps Warp's keys under a prefix, next to T3's own state and session
  const isT3 = new URL(pageUrl).pathname.startsWith('/api/warp/');
  const prefix = isT3 ? 'warp:' : '';
  // Warp on the web keeps each setting in localStorage: its JSON value, stored as a JSON
  // string. The ones a scenario sets are removed first, so a run never starts with what an
  // earlier one left. A cold run on T3 drops all of Warp's keys, as clearing the standalone
  // origin does
  // On T3 the server's copy replaces Warp's keys before Warp reads them, so the history limits
  // go there too: the scenario's, or none
  if (isT3) {
    const { setT3Settings } = await import('./t3.mjs');
    await setT3Settings(chrome, { MaximumHistoryMemoryMb: null, MaximumTotalHistoryMemoryMb: null, ...settings });
  }
  await page.addInitScript(
    ([entries, prefix, dropAll]) => {
      const keys = dropAll ? Object.keys(localStorage).filter((key) => key.startsWith(prefix)) : [];
      for (const key of [...keys, ...['MaximumHistoryMemoryMb', 'MaximumTotalHistoryMemoryMb'].map((key) => prefix + key)]) {
        localStorage.removeItem(key);
      }
      for (const [key, value] of Object.entries(entries)) localStorage.setItem(prefix + key, JSON.stringify(JSON.stringify(value)));
    },
    [settings, prefix, cold && isT3],
  );
  if (cold) {
    await cdp.send('Network.clearBrowserCache');
    // On T3's origin only the wasm copy goes, so the session cookie and T3's state stay
    await cdp.send('Storage.clearDataForOrigin', {
      origin: new URL(pageUrl).origin,
      storageTypes: isT3 ? 'cache_storage' : 'all',
    });
  }
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const { windowId } = await chrome.system.send('Browser.getWindowForTarget', {
    targetId: (await cdp.send('Target.getTargetInfo')).targetInfo.targetId,
  });
  await chrome.system.send('Browser.setWindowBounds', { windowId, bounds: { width: 1440, height: 900 } });
  await page.goto(pageUrl, { waitUntil: 'commit' });
  const warp = { page, cdp, chrome, sockets: 0 };
  warp.prompt = await waitPrompt(warp);
  // The page's renderer is the one that did the work of loading it. Chrome can reuse an older
  // page's process, and it starts a spare one, so neither age nor size identifies it
  const cpuAfter = await rendererCpu();
  const worked = (pid) => cpuAfter.get(pid) - (cpuBefore.get(pid) ?? 0);
  warp.rendererPid = [...cpuAfter.keys()].sort((a, b) => worked(b) - worked(a))[0];
  return warp;
}

/** Waits for the first usable prompt of the next shell the page opens. The shell prints one
 * prompt before Warp's bootstrap has run, so the one that counts comes after Bootstrapped */
export async function waitPrompt(warp, after = 0) {
  const index = warp.sockets++;
  return warp.page.evaluate(async ([i, t]) => {
    const bootstrapped = await window.__bench.waitHook(i, 'Bootstrapped', t);
    return window.__bench.waitHook(i, 'Precmd', bootstrapped.t);
  }, [index, after]);
}

export const pageNow = (warp) => warp.page.evaluate(() => performance.now());
export const snapshot = (warp, since = 0) => warp.page.evaluate((t) => window.__bench.snapshot(t), since);

/** Types a command into the active pane and waits for its block to finish. Warp can miss an
 * Enter that lands while it is still reacting to the typing, so Enter is pressed again until
 * the command starts. `guard` runs before the typing and before each Enter, and throws to stop:
 * in T3 Code a key that lands in T3's composer instead could start an agent turn */
export async function runCommand(warp, socket, command, { timeout = 300000, afterStart, guard = async () => {} } = {}) {
  const typed = await pageNow(warp);
  await guard();
  await warp.page.keyboard.type(command);
  let started = null;
  for (let attempt = 0; attempt < 5 && !started; attempt++) {
    await sleep(300);
    await guard();
    await warp.page.keyboard.press('Enter');
    started = await warp.page
      .evaluate(([i, t]) => window.__bench.waitHook(i, 'Preexec', t, 3000), [socket, typed])
      .catch(() => null);
  }
  if (!started) throw new Error(`Warp did not run: ${command}`);
  const finished = warp.page.evaluate(
    ([i, t, max]) => window.__bench.waitHook(i, 'Precmd', t, max),
    [socket, started.t, timeout],
  );
  if (afterStart) await afterStart();
  return { typed, started, finished: await finished };
}

/** Opens a tab or split with a Warp shortcut and waits for its shell's prompt. Reports where
 * the time went, in ms since the key press */
export async function newPane(warp, keys = 'Meta+t') {
  const pressed = await pageNow(warp);
  await warp.page.keyboard.press(keys);
  const prompt = await waitPrompt(warp, pressed);
  const socket = warp.sockets - 1;
  const page = await snapshot(warp, pressed);
  const record = page.sockets[socket];
  const hook = (name) => record.hooks.find((h) => h.name === name)?.t - pressed;
  return {
    socket,
    ms: prompt.frame - pressed,
    socketCreated: record.created - pressed,
    socketOpen: record.open - pressed,
    initShell: hook('InitShell'),
    bootstrapped: hook('Bootstrapped'),
    longTaskMs: page.longTasks.total,
  };
}

/** Memory and CPU time by pid, from footprint.py */
export async function usage(pids) {
  if (!pids.length) return {};
  const { stdout } = await run('python3', [path.join(HERE, 'footprint.py'), ...pids.map(String)]);
  return JSON.parse(stdout);
}

/** Memory and CPU time for the page's renderer, Chrome's GPU process, the PTY host and its
 * shells */
export async function processes(warp, serverPid) {
  const { processInfo } = await warp.chrome.system.send('SystemInfo.getProcessInfo');
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=']);
  const shells = stdout
    .trim()
    .split('\n')
    .map((row) => row.trim().split(/\s+/).map(Number))
    .filter(([, parent]) => parent === serverPid)
    .map(([pid]) => pid);
  const all = await usage([...processInfo.map((p) => p.id), serverPid, ...shells]);
  const chrome = processInfo.map((p) => ({ type: p.type, pid: p.id, ...all[p.id] })).filter((p) => p.footprint);
  const renderer = chrome.find((p) => p.pid === warp.rendererPid);
  const shellUsage = shells.map((pid) => all[pid]).filter(Boolean);
  const total = (list, key) => list.reduce((sum, item) => sum + item[key], 0);
  return {
    renderer,
    gpu: chrome.find((p) => p.type === 'GPU'),
    chromeTotal: { footprint: total(chrome, 'footprint'), cpu: total(chrome, 'cpu') },
    server: all[serverPid],
    shells: { count: shellUsage.length, footprint: total(shellUsage, 'footprint'), cpu: total(shellUsage, 'cpu') },
  };
}

/** One row of the numbers most scenarios report */
export async function sample(warp, serverPid, label) {
  const [page, procs] = await Promise.all([snapshot(warp), processes(warp, serverPid)]);
  // Without the memory, every growth would read as 0 and pass
  if (page.wasmBytes == null) throw new Error('the probe did not see the wasm memory');
  return {
    label,
    t: page.now,
    wasmMB: page.wasmBytes / MB,
    jsHeapMB: page.jsHeap ? page.jsHeap.used / MB : null,
    rendererMB: procs.renderer.footprint / MB,
    rendererPeakMB: procs.renderer.peak / MB,
    rendererCpu: procs.renderer.cpu,
    gpuMB: procs.gpu.footprint / MB,
    gpuCpu: procs.gpu.cpu,
    serverMB: procs.server.footprint / MB,
    serverCpu: procs.server.cpu,
    shells: procs.shells.count,
    shellsMB: procs.shells.footprint / MB,
    shellsCpu: procs.shells.cpu,
    openSockets: page.sockets.filter((socket) => socket.open && !socket.closed).length,
  };
}

/** CPU use of each process over `ms`, as a percentage of one core */
export async function cpuOver(warp, serverPid, ms) {
  const before = await processes(warp, serverPid);
  const started = Date.now();
  await sleep(ms);
  const after = await processes(warp, serverPid);
  const seconds = (Date.now() - started) / 1000;
  const pct = (key) => ((after[key].cpu - before[key].cpu) / seconds) * 100;
  return { rendererPct: pct('renderer'), gpuPct: pct('gpu'), serverPct: pct('server'), shellsPct: pct('shells') };
}

/** Samples process memory until stopped and keeps the highest values */
export function watchPeaks(warp, serverPid, everyMs = 300) {
  const peaks = { rendererMB: 0, gpuMB: 0, serverMB: 0 };
  let running = true;
  const loop = (async () => {
    while (running) {
      const procs = await processes(warp, serverPid).catch(() => null);
      if (procs) {
        peaks.rendererMB = Math.max(peaks.rendererMB, procs.renderer.footprint / MB);
        peaks.gpuMB = Math.max(peaks.gpuMB, procs.gpu.footprint / MB);
        peaks.serverMB = Math.max(peaks.serverMB, procs.server.footprint / MB);
      }
      await sleep(everyMs);
    }
  })();
  return async () => {
    running = false;
    await loop;
    return peaks;
  };
}

export function round(value, digits = 1) {
  if (typeof value !== 'number') return value;
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

export function table(rows) {
  console.table(rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, round(v)]))));
}

export function save(name, data) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  console.log(`saved ${file}`);
}
