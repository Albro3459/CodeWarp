// Functional checks for the Warp surface in the T3 dev server (docs/warp-surface-plan.md, stage 1).
// Each prints PASS or FAIL lines and exits non-zero if one fails. Usage:
//   node bench/surface.mjs <check>
// The dev server must run with T3CODE_WARP_BUNDLE_DIR and T3CODE_PANELWARP_DIR set, and the bench
// Chrome must hold a session on BENCH_T3_ORIGIN (see t3.mjs)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  MB,
  OUT_DIR,
  REPO,
  connectChrome,
  openBackgroundPage,
  pageNow,
  round,
  runCommand,
  save,
  sleep,
  snapshot,
  table,
  usage,
  waitPrompt,
} from './lib.mjs';
import {
  T3_ORIGIN,
  T3_STATE_DIR,
  WebSocket,
  attachWarpFrame,
  checkT3,
  closeOtherBrowser,
  openOtherBrowser,
  openT3,
  ptyUrl,
  t3Cookie,
  t3ServerPid,
} from './t3.mjs';

const FLOOD = path.join(REPO, 'bench/flood.py');
// `node --watch` restarts T3's server when this changes
const SERVER_ENTRY = path.join(REPO, 't3code/apps/server/src/bin.ts');
// What the dev server set T3CODE_WARP_DETACH_TIMEOUT_MS to, for the lease scenario
const DETACH_TIMEOUT_MS = Number(process.env.BENCH_DETACH_TIMEOUT_MS || 60000);

const checks = [];
function expect(name, ok, detail) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`);
}

/** Keys and values of the origin's localStorage, read from a page on the origin */
const storage = (page) => page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));

const isSameOrigin = (url) =>
  url.startsWith(`${T3_ORIGIN}/`) || url.startsWith(`${T3_ORIGIN.replace(/^http/, 'ws')}/`) || /^(data|blob):/.test(url);

/** Records every localStorage key the page writes or removes, before any page script runs */
const recordStorageKeys = () => {
  const keys = new Set();
  window.__storageKeys = keys;
  const { setItem, removeItem, clear } = Storage.prototype;
  Storage.prototype.clear = function () {
    if (this === localStorage) keys.add('(clear)');
    return clear.call(this);
  };
  Storage.prototype.setItem = function (key, value) {
    if (this === localStorage) keys.add(String(key));
    return setItem.call(this, key, value);
  };
  Storage.prototype.removeItem = function (key) {
    if (this === localStorage) keys.add(String(key));
    return removeItem.call(this, key);
  };
};

/** A file the shell in Warp wrote into the bench's output folder */
const shellOutput = (name) => fs.readFileSync(path.join(OUT_DIR, name), 'utf8').trim();
const real = (dir) => (dir && fs.existsSync(dir) ? fs.realpathSync(dir) : dir);

const frameLocator = (t3) => t3.page.locator('[data-testid=warp-frame]');

/** What the Warp iframe looks like from T3's page, and whether the page inside is the same one */
const frameState = (t3) =>
  t3.page.evaluate(() => {
    const frame = document.querySelector('[data-testid=warp-frame]');
    if (!frame) return null;
    const style = getComputedStyle(frame);
    const rect = frame.getBoundingClientRect();
    let doc = null;
    try {
      doc = frame.contentWindow.__benchDoc ?? null;
    } catch {}
    return {
      marked: frame.__benchMark === true,
      doc,
      shown: style.visibility === 'visible' && rect.left > -1000,
      focused: document.activeElement === frame,
      zIndex: Number(style.zIndex),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    };
  });

/** Never type a command unless Warp has the focus: an Enter in T3's composer would start an agent
 * turn */
async function assertWarpFocused(t3) {
  const state = await frameState(t3);
  if (!state?.focused) throw new Error('Warp does not have the focus');
}

/** Folder new Warp panes start in, from the PTY URL in the host page's hash */
const frameCwd = (warp) =>
  warp.frame.evaluate(() => new URL(location.hash.slice('#pty_url='.length)).searchParams.get('default_cwd'));

async function gotoThread(t3, index) {
  const before = t3.page.url();
  await t3.page.locator('[data-testid=sidebar-row-card]').nth(index).click();
  await t3.page.waitForURL((url) => url.toString() !== before, { timeout: 10000 }).catch(() => {});
  await sleep(800);
}

async function panelOpen(t3) {
  return (await t3.page.locator('[data-right-panel-toggle]').getAttribute('aria-pressed')) === 'true';
}

async function setPanelOpen(t3, open) {
  if ((await panelOpen(t3)) !== open) await t3.page.locator('[data-right-panel-toggle]').click();
  await sleep(700);
}

const warpTab = (t3) => t3.page.locator('[data-right-panel-tab-list]').getByText('Warp', { exact: true });

/** Shows Warp in the right panel: its tab, the launcher's W, or the "+" menu, in that order.
 * Returns which */
async function showWarp(t3) {
  await setPanelOpen(t3, true);
  if (await t3.page.locator('[data-testid=warp-slot]').isVisible()) return 'shown';
  if (await warpTab(t3).isVisible()) {
    await warpTab(t3).click();
    return 'tab';
  }
  const launcher = t3.page.locator('[aria-label="Open a surface"]');
  let via = 'menu';
  if ((await launcher.isVisible()) && (await launcher.getAttribute('data-surface-launcher-keys')).includes('W')) {
    await t3.page.keyboard.press('w');
    via = 'launcher';
  } else {
    await t3.page.locator('[aria-label="Add panel surface"]').click();
    await t3.page.getByRole('menuitem', { name: /Warp/ }).click();
  }
  await t3.page.locator('[data-testid=warp-slot]').waitFor({ state: 'visible', timeout: 10000 });
  return via;
}

/** Opens a Warp tab with Cmd+T, or a split with `keys`, and waits for its prompt. Returns its
 * socket's index in the probe's records and the time from the press */
async function openWarpTab(t3, warp, keys = 'Meta+t') {
  const from = (await snapshot(warp)).sockets.length;
  await assertWarpFocused(t3);
  const pressed = await pageNow(warp);
  await t3.page.keyboard.press(keys);
  return warp.frame.evaluate(
    async ([from, pressed]) => {
      for (;;) {
        const socket = window.__bench.sockets.findIndex(
          (s, i) => i >= from && s.hooks.some((h) => h.name === 'Precmd' && !h.inBand),
        );
        if (socket >= 0) {
          const prompt = window.__bench.sockets[socket].hooks.find((h) => h.name === 'Precmd' && !h.inBand);
          return { socket, ms: prompt.t - pressed };
        }
        if (performance.now() - pressed > 60000) throw new Error('no prompt in a new Warp tab');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    [from, pressed],
  );
}

/** Sets T3's panel animation duration (0 by default, which turns them off) in the bench Chrome's
 * client settings, from a static page on the origin so no T3 page writes them meanwhile. Returns
 * the old settings text, for restoreClientSettings */
async function setPanelAnimations(chrome, durationMs) {
  const page = await openBackgroundPage(chrome, chrome.browser.contexts()[0]);
  await page.goto(`${T3_ORIGIN}/api/warp/bundle/assets/client/wasm/warp.js`);
  const old = await page.evaluate((durationMs) => {
    const key = 't3code:client-settings:v1';
    const old = localStorage.getItem(key);
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(old ?? '{}'), panelAnimationDurationMs: durationMs }));
    return old;
  }, durationMs);
  await page.close();
  return old;
}

async function restoreClientSettings(chrome, old) {
  const page = await openBackgroundPage(chrome, chrome.browser.contexts()[0]);
  await page.goto(`${T3_ORIGIN}/api/warp/bundle/assets/client/wasm/warp.js`);
  await page.evaluate((old) => {
    if (old === null) localStorage.removeItem('t3code:client-settings:v1');
    else localStorage.setItem('t3code:client-settings:v1', old);
  }, old);
  await page.close();
}

/** Right-clicks the Warp tab and picks a menu item, by its id */
async function warpTabMenu(t3, id) {
  await warpTab(t3).click({ button: 'right' });
  await t3.page.locator(`[data-testid=context-menu-item-${id}]`).click();
  await sleep(600);
}

/** Waits for `check` to hold, up to `ms`, and returns the time it took or null */
async function within(ms, check) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await check()) return Date.now() - started;
    await sleep(25);
  }
  return null;
}

/** Types a command into whichever Warp pane has the focus and returns once it runs, with the
 * socket it runs on */
async function startInFocusedPane(t3, warp, command) {
  await assertWarpFocused(t3);
  const typed = await pageNow(warp);
  await t3.page.keyboard.type(command);
  for (let attempt = 0; attempt < 5; attempt++) {
    await sleep(300);
    await assertWarpFocused(t3);
    await t3.page.keyboard.press('Enter');
    const socket = await warp.frame.evaluate(async (typed) => {
      const started = performance.now();
      while (performance.now() - started < 3000) {
        const i = window.__bench.sockets.findIndex((s) => s.hooks.some((h) => h.name === 'Preexec' && !h.inBand && h.t > typed));
        if (i >= 0) return i;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return -1;
    }, typed);
    if (socket >= 0) return { socket, typed };
  }
  throw new Error(`Warp did not run: ${command}`);
}

/** Types a command into whichever Warp pane has the focus and waits for its block to finish.
 * Returns the socket the command ran on */
async function runInFocusedPane(t3, warp, command) {
  const { socket, typed } = await startInFocusedPane(t3, warp, command);
  await warp.frame.evaluate(([i, t]) => window.__bench.waitHook(i, 'Precmd', t, 60000), [socket, typed]);
  return socket;
}

/** The pid of the shell in the focused Warp pane */
async function focusedShellPid(t3, warp, name) {
  await runInFocusedPane(t3, warp, `echo $$ > ${OUT_DIR}/${name}`);
  return Number(shellOutput(name));
}

const tabIdOf = (warp) => warp.frame.evaluate(() => sessionStorage.getItem('warp:tab-id'));

/** Waits until `count` of the frame's PTY sockets were handed a running shell (the daemon's
 * `adopt`), and returns how many were */
async function waitAdopted(warp, count, ms = 30000) {
  return warp.frame.evaluate(
    async ([count, ms]) => {
      const adopted = () => window.__bench.sockets.filter((s) => s.control.some((c) => c.kind.startsWith('adopt'))).length;
      const started = performance.now();
      while (adopted() < count && performance.now() - started < ms) await new Promise((resolve) => setTimeout(resolve, 100));
      return adopted();
    },
    [count, ms],
  );
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Opens Warp on the first thread of a fresh T3 page (or of `page`) and waits for its prompt */
async function openWarpPage(chrome, { page, init } = {}) {
  const t3 = await openT3(chrome, '/', { page, init });
  await gotoThread(t3, 0);
  await showWarp(t3);
  const warp = await attachWarpFrame(t3);
  await frameLocator(t3).focus();
  return { t3, warp };
}

/** Counts the times Warp's frame re-reads its settings (warpPanelReloadSettings) */
const countReloads = (warp) =>
  warp.frame.evaluate(() => {
    const reload = window.warpPanelReloadSettings;
    window.__reloads = 0;
    window.warpPanelReloadSettings = (...args) => {
      window.__reloads++;
      return reload?.(...args);
    };
  });
const reloadsOf = (warp) => warp.frame.evaluate(() => window.__reloads);
const storedIn = (warp, key) => warp.frame.evaluate((key) => localStorage.getItem(key), key);
/** A stored setting's value: localStorage holds the JSON text of its JSON value */
const settingValue = (raw) => {
  try {
    return JSON.parse(JSON.parse(raw));
  } catch {
    return null;
  }
};

/** Records, every frame of T3's page, any part of the visible iframe outside the right panel: Warp
 * drawn over the chat */
const watchFlashes = (t3) =>
  t3.page.evaluate(() => {
    const record = { frames: 0, flashes: [] };
    window.__warpFlashes = record;
    const tick = () => {
      record.frames++;
      const frame = document.querySelector('[data-testid=warp-frame]');
      if (frame && getComputedStyle(frame).visibility === 'visible') {
        const rect = frame.getBoundingClientRect();
        const inset = /inset\(([\d.]+)px ([\d.]+)px ([\d.]+)px ([\d.]+)px\)/.exec(frame.style.clipPath);
        const [top, right, bottom, left] = inset ? inset.slice(1).map(Number) : [0, 0, 0, 0];
        const shown = { left: rect.left + left, top: rect.top + top, right: rect.right - right, bottom: rect.bottom - bottom };
        const shell = document.querySelector('[data-preview-panel-mode]')?.getBoundingClientRect();
        const outside = shell
          ? Math.max(shell.left - shown.left, shown.right - shell.right, shell.top - shown.top, shown.bottom - shell.bottom)
          : Infinity;
        if (shown.right > shown.left && shown.bottom > shown.top && outside > 2) {
          record.flashes.push({ t: Math.round(performance.now()), outside: Math.round(outside) });
        }
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

const openPtySockets = async (warp) =>
  (await snapshot(warp)).sockets.filter((s) => s.path === '/api/warp/pty' && s.open && !s.closed).length;

const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  return { median: at(0.5), p95: at(0.95), max: sorted.at(-1) };
};

/** Records thread switches: in T3's page when the last click landed, and in Warp's frame each
 * warp-thread message from T3, as epoch ms, and each warp-visibility message. Its listener comes
 * before the host page's, so it runs just before Warp is told. Like the probe, it also runs in the
 * frame's first, empty document */
const recordThreadSwitches = () => {
  const epoch = () => performance.timeOrigin + performance.now();
  if (window.parent === window) {
    document.addEventListener('click', () => (window.__benchClick = epoch()), true);
    return;
  }
  if (window.__threadMessages || (!location.pathname.startsWith('/api/warp/') && location.href !== 'about:blank')) return;
  window.__threadMessages = [];
  window.__visibility = [];
  window.addEventListener('message', (e) => {
    if (e.data?.type === 'warp-visibility') window.__visibility.push({ hidden: e.data.hidden === true, t: performance.now() });
    if (e.data?.type !== 'warp-thread') return;
    window.__threadMessages.push({ key: e.data.key ?? null, cwd: e.data.cwd ?? null, t: performance.now(), epoch: epoch() });
  });
};
const threadMessages = (warp) => warp.frame.evaluate(() => window.__threadMessages.length);

/** Records in Warp's frame each call to Warp's show-thread hook, when the host page hides and
 * shows Warp while a new thread waits, and each pointerdown. Setting the hook makes the host page
 * show the current thread again, which Warp skips */
const recordHookCalls = (warp) =>
  warp.frame.evaluate(() => {
    const hook = window.warpPanelShowThread;
    if (typeof hook !== 'function') throw new Error('this Warp bundle has no warpPanelShowThread');
    window.__hookCalls = [];
    // Blocks come with an unloaded thread's key
    window.warpPanelShowThread = (key, blocks) => {
      window.__hookCalls.push({ key, t: performance.now(), blocks: blocks ?? null });
      return hook(key, blocks);
    };
    window.__waiting = [];
    const root = document.documentElement;
    new MutationObserver(() => {
      const on = root.classList.contains('thread-waiting');
      if (on !== (window.__waiting.at(-1)?.on ?? false)) window.__waiting.push({ on, t: performance.now() });
    }).observe(root, { attributes: true, attributeFilter: ['class'] });
    window.__pointerTimes = [];
    window.addEventListener('pointerdown', () => window.__pointerTimes.push(performance.now()), true);
  });

/** With the display asleep the page gets no animation frames, so nothing draws and no switch can
 * be timed */
async function assertFrames(page) {
  const frames = await page.evaluate(
    () =>
      new Promise((resolve) => {
        let count = 0;
        const tick = () => (++count < 3 ? requestAnimationFrame(tick) : resolve(count));
        requestAnimationFrame(tick);
        setTimeout(() => resolve(count), 2000);
      }),
  );
  if (frames < 3) throw new Error('the page gets no animation frames. Wake the display and run again');
}

/** The layout Warp last saved for a browser tab, or null */
async function savedLayout(chrome, tabId) {
  const response = await fetch(`${T3_ORIGIN}/api/warp/layout/${tabId}`, { headers: { cookie: await t3Cookie(chrome) } });
  return response.ok ? response.json() : null;
}

/** Pane ids in a saved window's tabs */
function windowPanes(window) {
  const panes = [];
  const walk = (node) => {
    if (node.terminal) panes.push(node.terminal.uuid);
    for (const child of node.branch?.children ?? []) walk(child.node);
  };
  for (const tab of window?.tabs ?? []) walk(tab.root);
  return panes;
}

/** Pane ids in the layout Warp last saved for the browser tab, which holds the shown thread's
 * tabs. Warp saves within 2 s of a change */
async function shownPanes(chrome, warp) {
  return windowPanes((await savedLayout(chrome, await tabIdOf(warp)))?.windows[0]);
}
const samePanes = (a, b) => a.join() === b.join();

/** Sidebar rows that open a thread: cards, and the slim and folder rows of settled threads */
const THREAD_ROW = ':is([data-testid=sidebar-row-card], [data-testid=sidebar-row-slim], [data-testid=sidebar-row-folder])';

/** Opens the sidebar's Settled shelf so its threads get rows too. Returns whether it was closed */
async function openSettledShelf(page) {
  const toggle = page.locator('[data-testid=sidebar-settled-shelf-toggle]');
  if (!(await toggle.isVisible()) || (await toggle.getAttribute('aria-expanded')) === 'true') return false;
  await toggle.click();
  await sleep(500);
  return true;
}

/** Opens a sidebar row's thread by its row id, which stays put when the sidebar reorders */
async function gotoRow(t3, row) {
  const before = t3.page.url();
  await t3.page.locator(`${THREAD_ROW}[data-sidebar-row="${row}"]`).click();
  await t3.page.waitForURL((url) => url.toString() !== before, { timeout: 10000 }).catch(() => {});
  await sleep(800);
}

/** Visits threads in sidebar order with Warp shown until `enough(threads)` holds, and returns them
 * with their row, key and folder, and Warp's frame. Each one Warp runs on gets its own tab */
async function visitWarpThreads(t3, enough) {
  const rows = await t3.page.locator(THREAD_ROW).evaluateAll((cards) => cards.map((card) => card.dataset.sidebarRow));
  const threads = [];
  let warp = null;
  for (const row of rows.slice(0, 20)) {
    if (enough(threads)) break;
    const from = warp ? await threadMessages(warp) : 0;
    await gotoRow(t3, row);
    await showWarp(t3);
    // A thread on another environment shows the disabled row
    if (await t3.page.locator('[data-testid=warp-slot]').getByText('Warp unavailable').isVisible()) continue;
    if (!warp) {
      warp = await attachWarpFrame(t3);
      await recordHookCalls(warp);
    }
    if ((await within(5000, async () => (await threadMessages(warp)) > from)) === null) continue;
    const { key, cwd } = await warp.frame.evaluate(() => window.__threadMessages.at(-1));
    await within(10000, async () => (await openPtySockets(warp)) > threads.length);
    threads.push({ row, key, cwd });
  }
  return { threads, warp };
}

/** Clicks a thread's sidebar row from inside T3's page, so nothing waits on Playwright */
const clickRow = (t3, row) =>
  t3.page.evaluate(([selector, row]) => document.querySelector(`${selector}[data-sidebar-row="${row}"]`).click(), [THREAD_ROW, row]);

/** Opens a thread with Warp shown and focused, and returns the panes it shows once Warp has saved
 * the change, or after 8 s if the layout stays the same */
async function showThreadTabs(chrome, t3, warp, row) {
  const before = await shownPanes(chrome, warp);
  await gotoRow(t3, row);
  await showWarp(t3);
  await frameLocator(t3).focus();
  await within(8000, async () => !samePanes(await shownPanes(chrome, warp), before));
  return shownPanes(chrome, warp);
}

/** The focused pane's shell pid and the socket it runs on */
async function focusedShell(t3, warp, name) {
  const socket = await runInFocusedPane(t3, warp, `echo $$ > ${OUT_DIR}/${name}`);
  return { pid: Number(shellOutput(name)), socket };
}

/** Share of T3's main thread spent in tasks over `ms`, which Warp's frame shares, and the
 * renderer's CPU as a percentage of one core */
async function mainThreadLoad(t3, ms) {
  const taskSeconds = async () =>
    (await t3.cdp.send('Performance.getMetrics')).metrics.find((metric) => metric.name === 'TaskDuration').value;
  await t3.cdp.send('Performance.enable');
  const [tasksBefore, before] = await Promise.all([taskSeconds(), usage([t3.rendererPid])]);
  const started = Date.now();
  await sleep(ms);
  const [tasksAfter, after] = await Promise.all([taskSeconds(), usage([t3.rendererPid])]);
  const seconds = (Date.now() - started) / 1000;
  return {
    mainBusyPct: ((tasksAfter - tasksBefore) / seconds) * 100,
    rendererPct: ((after[t3.rendererPid].cpu - before[t3.rendererPid].cpu) / seconds) * 100,
  };
}

const scenarios = {
  /** Step 2: the host page alone at /api/warp/ reaches a prompt, writes only `warp:` keys, and
   * sends nothing off the dev origin, including after 65 s, past Warp's 30 s telemetry flush and
   * 60 s usage report */
  async page({ chrome }) {
    const context = chrome.browser.contexts()[0];
    const page = await openBackgroundPage(chrome, context);
    const requests = [];
    const failures = [];
    page.on('request', (request) => requests.push(request.url()));
    page.on('websocket', (socket) => requests.push(socket.url()));
    page.on('response', (response) => {
      // A tab with no saved layout yet gets a 404 for it
      const noLayout = response.status() === 404 && response.url().startsWith(`${T3_ORIGIN}/api/warp/layout/`);
      if (response.status() >= 400 && !noLayout) failures.push(`${response.status()} ${response.url()}`);
    });
    // A static file on the origin, so the storage is read before any page script runs. Warp's
    // keys go first, so Warp writes its startup keys again where the check sees them
    await page.goto(`${T3_ORIGIN}/api/warp/bundle/assets/client/wasm/warp.js`);
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) if (key.startsWith('warp:')) localStorage.removeItem(key);
    });
    const before = await storage(page);
    requests.length = 0;
    await page.addInitScript(recordStorageKeys);
    await page.addInitScript({ path: new URL('./probe.js', import.meta.url).pathname });
    await page.goto(`${T3_ORIGIN}/api/warp/`, { waitUntil: 'commit' });
    const warp = { page, chrome, sockets: 0 };
    warp.prompt = await waitPrompt(warp);
    await runCommand(warp, 0, 'echo surface-page-check');
    await sleep(65000);
    const after = await storage(page);
    const { marks } = await snapshot(warp);
    const written = await page.evaluate(() => [...window.__storageKeys]);
    const changedT3 = Object.keys(before).filter((key) => !key.startsWith('warp:') && before[key] !== after[key]);
    const offOrigin = [...new Set(requests.filter((url) => !isSameOrigin(url)))];
    expect('reaches a usable prompt', warp.prompt.frame > 0, `${round(warp.prompt.frame)} ms after navigation`);
    expect(
      'writes only warp: keys',
      written.length > 0 && written.every((key) => key.startsWith('warp:')),
      `${written.length} written: ${written.filter((key) => !key.startsWith('warp:')).join(', ') || 'all warp:'}`,
    );
    expect("leaves T3's own keys alone", changedT3.length === 0, changedT3.join(', ') || 'none changed');
    expect('sends nothing off the dev origin', offOrigin.length === 0, offOrigin.join(', ') || `${requests.length} requests, all same-origin`);
    // A wrong asset base or a missing font shows up as a 404 on the dev origin
    expect('every request succeeds', failures.length === 0, failures.join(', ') || 'none failed');
    await page.close();
    return { prompt: warp.prompt, marks, requests: requests.length, written };
  },

  /** Step 4: done-when items 1 and 3 to 6, on the real surface in the dev T3 page. Needs two
   * threads in the sidebar, ideally in different folders, with the first showing the launcher */
  async surface({ chrome }) {
    // With panel animations on, the panel clips Warp while it opens, closes and slides in, which
    // is when Warp could show over the chat
    const oldSettings = await setPanelAnimations(chrome, 250);
    try {
      return await surfaceChecks(chrome);
    } finally {
      await restoreClientSettings(chrome, oldSettings);
    }
  },

  /** Step 5: items 7 and 9 (Reload Warp and a page reload bring back the tabs with their shells),
   * two browser tabs keep separate layouts, a duplicated tab starts fresh, and "Restore Warp tabs"
   * brings back a closed tab's shells */
  async layout({ chrome }) {
    const { t3, warp } = await openWarpPage(chrome);
    const { page } = t3;
    // Two Warp tabs, each with its shell's pid
    const first = await focusedShellPid(t3, warp, 'layout-1.txt');
    await openWarpTab(t3, warp);
    const second = await focusedShellPid(t3, warp, 'layout-2.txt');
    const tabId = await tabIdOf(warp);
    // Warp saves its layout every 2 s when it changes
    await sleep(3000);
    const cookie = await t3Cookie(chrome);
    const saved = await fetch(`${T3_ORIGIN}/api/warp/layout/${tabId}`, { headers: { cookie } });
    const savedTabs = saved.ok ? (await saved.json()).windows.reduce((n, w) => n + w.tabs.length, 0) : 0;
    expect('the layout is saved under the browser tab\'s id', savedTabs === 2, `${saved.status}, ${savedTabs} tabs saved for ${tabId}`);

    // 9. A page reload brings back the tabs with their shells still running. The second tab is
    // the active one
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('[data-testid=warp-slot]').waitFor({ timeout: 30000 }).catch(() => {});
    let restored = await attachWarpFrame(t3, { prompt: false });
    await frameLocator(t3).focus();
    let adopted = await waitAdopted(restored, 2);
    let now = await focusedShellPid(t3, restored, 'layout-3.txt');
    expect('a page reload brings back the tabs with their shells', adopted === 2 && now === second && (await tabIdOf(restored)) === tabId,
      `${adopted} of 2 shells taken over, focused pane's shell ${now} (was ${first} and ${second})`);

    // 7. "Reload Warp" brings Warp back with its shells
    const beforeReload = restored.frame;
    await warpTabMenu(t3, 'reload-warp');
    await within(10000, () => beforeReload.isDetached());
    restored = await attachWarpFrame(t3, { prompt: false });
    adopted = await waitAdopted(restored, 2);
    now = await focusedShellPid(t3, restored, 'layout-4.txt');
    expect('Reload Warp brings Warp back with its shells', adopted === 2 && now === second,
      `${adopted} of 2 shells taken over, focused pane's shell ${now}`);

    // Another browser tab gets its own layout and a fresh Warp
    const other = await openWarpPage(chrome);
    const otherId = await tabIdOf(other.warp);
    const otherPid = await focusedShellPid(other.t3, other.warp, 'layout-5.txt');
    const otherAdopted = await waitAdopted(other.warp, 1, 2000);
    expect('two browser tabs keep separate layouts', otherId !== tabId && otherAdopted === 0 && ![first, second].includes(otherPid),
      `ids ${tabId} and ${otherId}, the second tab took over ${otherAdopted} shells`);

    // A duplicated tab copies sessionStorage, but the original holds its id's lock
    const [duplicate] = await Promise.all([
      chrome.browser.contexts()[0].waitForEvent('page'),
      page.evaluate(() => window.open(location.href)),
    ]);
    // It starts with the original's id, which its Warp then can't lock
    await duplicate.waitForLoadState('domcontentloaded');
    const copiedId = await duplicate.evaluate(() => sessionStorage.getItem('warp:tab-id'));
    const dup = { page: duplicate, cdp: await chrome.browser.contexts()[0].newCDPSession(duplicate), chrome, rendererPid: t3.rendererPid };
    await duplicate.locator('[data-testid=warp-slot]').waitFor({ timeout: 30000 }).catch(() => {});
    if (!(await duplicate.locator('[data-testid=warp-slot]').isVisible())) await showWarp(dup);
    let dupFrame = null;
    await within(30000, () => {
      dupFrame = duplicate.frames().find((f) => f.url().startsWith(`${T3_ORIGIN}/api/warp/`)) ?? null;
      return dupFrame !== null;
    });
    if (!dupFrame) throw new Error('no Warp frame in the duplicated tab');
    await dupFrame.waitForFunction(() => sessionStorage.getItem('warp:tab-id') && document.querySelector('canvas'), null, { timeout: 30000 });
    const dupId = await dupFrame.evaluate(() => sessionStorage.getItem('warp:tab-id'));
    expect('a duplicated tab starts fresh under its own id', copiedId === tabId && dupId !== tabId && dupId !== otherId,
      `copied ${copiedId === tabId ? 'the original\'s id' : copiedId}, original ${tabId}, duplicate now ${dupId}`);
    await duplicate.close();

    // "Restore Warp tabs" in the first tab brings back the closed tab's shell
    await sleep(3000);
    await other.t3.page.close();
    await sleep(1500);
    await warpTab(t3).click({ button: 'right' });
    const restoreItem = page.locator(`[data-testid="context-menu-item-restore-warp:${otherId}"]`);
    // The menu opens once the saved layouts are fetched
    const listed = await restoreItem.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
    const heldListed = await page.locator(`[data-testid="context-menu-item-restore-warp:${tabId}"]`).count();
    const beforeRestore = restored.frame;
    if (listed) await restoreItem.click();
    else await page.keyboard.press('Escape');
    let back = null;
    if (listed) {
      await within(10000, () => beforeRestore.isDetached());
      back = await attachWarpFrame(t3, { prompt: false });
      await waitAdopted(back, 1);
      now = await focusedShellPid(t3, back, 'layout-6.txt');
    }
    // The layout the tab left stays saved
    await sleep(1000);
    const savedIds = await (await fetch(`${T3_ORIGIN}/api/warp/layout/`, { headers: { cookie } })).json().then((list) => list.map((l) => l.tabId));
    expect('Restore Warp tabs brings back a closed tab\'s shell', listed && heldListed === 0 && now === otherPid && alive(otherPid) && savedIds.includes(tabId),
      listed
        ? `restored shell ${now}, the closed tab's was ${otherPid}; this tab's own layout ${heldListed ? 'was' : 'was not'} listed, and ${savedIds.includes(tabId) ? 'is still saved' : 'is gone'}`
        : 'the closed tab was not listed');
    await page.close();
    return { tabId, otherId, dupId, first, second, otherPid };
  },

  /** Step 6, item 10: a setting or keybinding changed in Warp lands in T3's settings files within a
   * second, another tab in the same browser and another browser pick it up without a reload, an
   * edit to settings.toml reaches running Warps, a fresh browser starts from the files, and the
   * host page writes only `warp:` keys. Moves the settings files aside for the run, which resets
   * every Warp open on that T3, and puts them back after. With none there before, the run's files
   * stay */
  async settings({ chrome }) {
    const dir = path.join(T3_STATE_DIR, 'warp/settings');
    // Moved aside for the run, so the first page seeds new files, and put back after. The store
    // watches only these names
    const files = ['settings.toml', 'keybindings.yaml', 'entries.json'].map((name) => path.join(dir, name));
    for (const file of files) if (fs.existsSync(file)) fs.renameSync(file, `${file}.bench-saved`);
    const opened = { pages: [], browsers: [] };
    try {
      return await settingsChecks(chrome, dir, opened);
    } finally {
      for (const page of opened.pages) await page.close().catch(() => {});
      for (const browser of opened.browsers) await closeOtherBrowser(chrome, browser);
      for (const file of files) if (fs.existsSync(`${file}.bench-saved`)) fs.renameSync(`${file}.bench-saved`, file);
    }
  },

  /** Warp tabs per thread, step 1 of docs/thread-tabs-plan.md: two threads in one folder each show
   * only their own tab and keep its shell, new panes carry their thread, and a thread in another
   * folder gets a tab there. Measures switch time between live threads, memory with 1 to 10 live
   * threads, and T3's main thread while a hidden thread floods. Needs two threads in one folder
   * and one in another in the sidebar, and 10 threads Warp runs on for the whole memory series.
   * Every thread it visits shows Warp from then on */
  async threads({ chrome }) {
    return threadsChecks(chrome);
  },

  /** New threads wait 300 ms, from docs/thread-tabs-plan.md, "Switching": clicking through new
   * threads starts a shell only for the last, a new thread gets its tab in its folder once the
   * wait ends, keys typed during the wait reach no shell, and a routed key still reaches T3. Needs
   * 9 threads Warp runs on in the sidebar. Every thread it visits shows Warp from then on */
  async waits({ chrome }) {
    return waitsChecks(chrome);
  },

  /** Step 2 of docs/thread-tabs-plan.md: reopen closed tab brings back only the shown thread's
   * tabs, a shell that exits in a hidden thread closes its tab there and leaves the shown thread's
   * tabs and focus alone, and so does a split pane's. Needs 3 threads Warp runs on in the
   * sidebar */
  async hidden({ chrome }) {
    return hiddenChecks(chrome);
  },

  /** A shell that prints while it starts takes the focus (VisibleBootstrapBlock), even in a hidden
   * thread. Passes through a new thread, waits out its 300 ms so it gets a shell, moves on before
   * the shell bootstraps, and types in the thread it lands on. Needs the PTY daemon started with a
   * ZDOTDIR whose .zshrc sleeps about 0.5 s and then prints, and 1 + BENCH_TRIES (10) threads
   * Warp runs on. Reports where each command ran */
  async bootfocus({ chrome }) {
    return bootFocusChecks(chrome);
  },

  /** Step 3 of docs/thread-tabs-plan.md: the layout keeps every thread's tabs, and the page's
   * lease keeps their shells. A reload brings back the shown thread right away and the others on
   * show, with the same shells, and threads not shown since keep theirs past the detach timeout. A
   * T3 restart with a thread that has no socket keeps its shell, closing the page ends them all
   * after the timeout, and a layout from before thread tabs gives its tabs to the thread T3 shows.
   * Needs the dev server started with T3CODE_WARP_DETACH_TIMEOUT_MS at BENCH_DETACH_TIMEOUT_MS
   * (60000), and 3 threads Warp runs on in the sidebar. Restarts T3's server by touching its
   * bin.ts */
  async lease({ chrome }) {
    return leaseChecks(chrome);
  },

  /** Step 3, what `lease` leaves out: a reload on A brings back 10 threads on show with their
   * shells and no new-thread wait, a thread with two tabs and a split comes back with its splits,
   * its active tab and its focused pane, and a page that starts on a thread its saved layout has no
   * group for gets no wait either and keeps the other groups. Reports the layout's size. Needs 10
   * threads Warp runs on in the sidebar */
  async restore({ chrome }) {
    return restoreChecks(chrome);
  },

  /** Step 4 of docs/thread-tabs-plan.md: a seventh live thread unloads the one shown longest ago.
   * Its sockets close, nothing reconnects, and the host page sees it unloaded and still leases its
   * panes. Coming back takes over the same shell with no 1.5 s wait. Three cycles through 10
   * threads keep every thread's shell, and report wasm memory as threads unload and come back.
   * Needs 10 threads Warp runs on in the sidebar. Takes about 5 minutes */
  async unload({ chrome }) {
    return unloadChecks(chrome);
  },

  /** Step 4, what `unload` leaves out: typing right after an unloaded thread comes back, its splits,
   * active tab and focused pane, reopen closed tab after an unload, a reload with threads unloaded,
   * and wasm memory over `BENCH_CYCLES` (6) cycles through 10 threads. Needs 10 threads Warp runs
   * on in the sidebar */
  async unloadstate({ chrome }) {
    return unloadStateChecks(chrome);
  },

  /** Step 5: earlier output comes back with an unloaded thread and after a reload, once, on the
   * same shell. While an unloaded thread's blocks load, typing reaches no shell, a routed key
   * still reaches T3 and no modifier sticks. Blocks that take over 3 s are skipped. Prints the
   * switch time to an unloaded thread with and without blocks. Needs 10 threads Warp runs on */
  async blocks({ chrome }) {
    return blocksChecks(chrome);
  },

  /** Step 5, what `blocks` leaves out: a reload with output in every thread brings each back once,
   * the current one at startup and the others on show, and a thread with no stored blocks restores
   * like the rest. Then the blocks GET answers 200 with an HTML page: Warp still starts with the
   * current thread's tabs, every other thread comes back on show with its shells, and the next
   * save lists every thread. Moves one thread's stored blocks into BENCH_OUT_DIR. Needs 10 threads
   * Warp runs on */
  async blockreload({ chrome }) {
    return blockReloadChecks(chrome);
  },

  /** Step 3, "A dead client's lease ends": a lease that stops answering T3's pings closes after
   * 60 s and its shells then get the detach timeout, while a lease that answers keeps its shell and
   * a closed one starts the timeout. A page paused in the debugger, standing in for a frozen tab,
   * keeps its threads' shells, since the browser answers pings. Needs the dev server started with
   * T3CODE_WARP_DETACH_TIMEOUT_MS at BENCH_DETACH_TIMEOUT_MS (60000), and 3 threads Warp runs on.
   * Takes about 5 minutes */
  async leaseclient({ chrome }) {
    return leaseClientChecks(chrome);
  },

  /** Step 4, item 8: a shell in the surface keeps running while T3's server restarts, and its pane
   * reconnects to it. Prints when to restart the server, then waits for it. Restart only the server
   * (`touch t3code/apps/server/src/bin.ts`, which node --watch picks up): a restart of all of
   * `vp run dev` restarts Vite too, whose client then reloads the page, which is item 9 */
  async restart({ chrome }) {
    const t3 = await openT3(chrome, '/');
    const { page } = t3;
    await gotoThread(t3, 0);
    await showWarp(t3);
    const warp = await attachWarpFrame(t3);
    await frameLocator(t3).focus();
    await assertWarpFocused(t3);
    // The pane's socket: the newest one, which a run before may have reconnected
    const paneSocket = async () => (await snapshot(warp)).sockets.length - 1;
    await runCommand(warp, await paneSocket(), `echo $$ > ${OUT_DIR}/surface-shell-1.txt`, { guard: () => assertWarpFocused(t3) });
    const pid = Number(shellOutput('surface-shell-1.txt'));
    const serverPid = t3ServerPid();
    const socketsBefore = (await snapshot(warp)).sockets.length;
    console.log(`shell ${pid}, T3 server ${serverPid}. Restart T3's server now`);
    // The server removes its runtime file while it is down
    const currentServerPid = () => {
      try {
        return t3ServerPid();
      } catch {
        return null;
      }
    };
    while ([serverPid, null].includes(currentServerPid())) await sleep(500);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect('the shell keeps running while T3 restarts', alive, `shell ${pid} ${alive ? 'alive' : 'gone'} after the server moved to ${t3ServerPid()}`);
    const cookie = await t3Cookie(chrome);
    for (;;) {
      const response = await fetch(`${T3_ORIGIN}/api/warp/`, { method: 'HEAD', headers: { cookie } }).catch(() => null);
      if (response?.ok) break;
      await sleep(500);
    }
    const reconnected = await warp.frame.evaluate(async (from) => {
      const started = performance.now();
      while (performance.now() - started < 60000) {
        const socket = window.__bench.sockets.findIndex((s, i) => i >= from && s.open);
        if (socket >= 0) return socket;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return -1;
    }, socketsBefore);
    expect('the pane reconnects', reconnected >= 0, reconnected >= 0 ? `socket ${reconnected} open` : 'no new socket in 60 s');
    if (reconnected < 0) return { pid };
    await sleep(1000);
    await frameLocator(t3).focus();
    await assertWarpFocused(t3);
    await runCommand(warp, reconnected, `echo $$ > ${OUT_DIR}/surface-shell-2.txt`, { guard: () => assertWarpFocused(t3) });
    const after = Number(shellOutput('surface-shell-2.txt'));
    expect('the pane gets the same shell back', after === pid, `shell ${after}, before ${pid}`);
    await page.close();
    return { pid, after };
  },
};

/** The settings scenario's checks. Pages and browsers it opens go in `opened`, for cleanup */
async function settingsChecks(chrome, dir, opened) {
  const settingsFile = path.join(dir, 'settings.toml');
  const keybindingsFile = path.join(dir, 'keybindings.yaml');
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  // Every localStorage key Warp's frame writes, from its first document on
  const recordKeys = () => {
    if (window.parent === window) return;
    const keys = new Set();
    window.__storageKeys = keys;
    const { setItem, removeItem, clear } = Storage.prototype;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage) keys.add(String(key));
      return setItem.call(this, key, value);
    };
    Storage.prototype.removeItem = function (key) {
      if (this === localStorage) keys.add(String(key));
      return removeItem.call(this, key);
    };
    Storage.prototype.clear = function () {
      if (this === localStorage) keys.add('(clear)');
      return clear.call(this);
    };
  };
  const a = await openWarpPage(chrome, { init: recordKeys });
  opened.pages.push(a.t3.page);
  // The first browser seeds the files when there are none
  const seeded = await within(5000, () => fs.existsSync(settingsFile) && fs.existsSync(path.join(dir, 'entries.json')));
  expect('the first browser seeds the settings files', seeded !== null, seeded === null ? 'no files' : `in ${dir} after ${seeded} ms`);

  const b = await openWarpPage(chrome);
  opened.pages.push(b.t3.page);
  const otherBrowser = await openOtherBrowser(chrome);
  opened.browsers.push(otherBrowser);
  const c = await openWarpPage(chrome, { page: otherBrowser.page });
  await sleep(1500);
  for (const page of [a, b, c]) await countReloads(page.warp);

  // A setting changed in Warp: zoom in with Cmd+=
  const zoomBefore = await storedIn(a.warp, 'warp:ZoomLevel');
  await frameLocator(a.t3).focus();
  await assertWarpFocused(a.t3);
  await a.t3.page.keyboard.press('Meta+Equal');
  const zoomed = await within(3000, async () => (await storedIn(a.warp, 'warp:ZoomLevel')) !== zoomBefore);
  const zoom = await storedIn(a.warp, 'warp:ZoomLevel');
  const zoomValue = settingValue(zoom);
  const inFile = await within(3000, () => read(settingsFile).includes(`zoom_level = ${zoomValue}`));
  expect('a setting changed in Warp lands in settings.toml within a second', zoomed !== null && inFile !== null && inFile < 1000,
    `zoom ${zoomBefore} -> ${zoom}, in settings.toml after ${inFile} ms`);
  const sameBrowser = await within(3000, async () => (await reloadsOf(b.warp)) > 0);
  const otherPicked = await within(3000, async () => (await storedIn(c.warp, 'warp:ZoomLevel')) === zoom && (await reloadsOf(c.warp)) > 0);
  expect('another tab in the same browser picks it up without a reload', sameBrowser !== null, sameBrowser === null ? 'never re-read' : `re-read after ${sameBrowser} ms`);
  expect('another browser picks it up without a reload', otherPicked !== null, otherPicked === null ? `its zoom is ${await storedIn(c.warp, 'warp:ZoomLevel')}` : `stored and re-read after ${otherPicked} ms`);
  const zoomReloadsInA = await reloadsOf(a.warp);
  expect('Warp\'s own change does not come back to it', zoomReloadsInA === 0, `${zoomReloadsInA} re-reads in the tab that made it`);

  // A keybinding written the way Warp writes it: keybindings.yaml's text as a JSON string
  const binding = '"workspace:toggle_command_palette": cmd-shift-p\n';
  const otherReloads = await reloadsOf(c.warp);
  await a.warp.frame.evaluate((text) => localStorage.setItem('warp:CustomKeybindings', JSON.stringify(text)), binding);
  const bindingInFile = await within(3000, () => read(keybindingsFile).includes(binding.trim()));
  const bindingInOther = await within(
    3000,
    async () => (await storedIn(c.warp, 'warp:CustomKeybindings')) === JSON.stringify(binding) && (await reloadsOf(c.warp)) > otherReloads,
  );
  expect('a keybinding change lands in keybindings.yaml and reaches another browser', bindingInFile !== null && bindingInOther !== null,
    `in keybindings.yaml after ${bindingInFile} ms, in the other browser after ${bindingInOther} ms`);

  // An edit to settings.toml on disk reaches every running Warp
  const reloadsBefore = await reloadsOf(a.warp);
  const edited = zoomValue === 150 ? 140 : 150;
  fs.writeFileSync(settingsFile, read(settingsFile).replace(/^zoom_level = .*$/m, `zoom_level = ${edited}`));
  const fromDisk = await within(3000, async () => {
    const value = await storedIn(a.warp, 'warp:ZoomLevel');
    return settingValue(value) === edited && (await reloadsOf(a.warp)) > reloadsBefore;
  });
  const fromDiskOther = await within(3000, async () => {
    const value = await storedIn(c.warp, 'warp:ZoomLevel');
    return settingValue(value) === edited;
  });
  expect('an edit to settings.toml reaches running Warps', fromDisk !== null && fromDiskOther !== null,
    `this tab after ${fromDisk} ms, the other browser after ${fromDiskOther} ms`);

  // A fresh browser starts from the files: they are in its storage, and the server's copy came
  // before Warp started
  const freshBrowser = await openOtherBrowser(chrome);
  opened.browsers.push(freshBrowser);
  const recordLoaded = () => {
    if (window.parent !== window) return;
    window.addEventListener('message', (e) => {
      if (e.data?.type === 'warp-loaded') window.__warpLoaded = e.data;
    });
  };
  const fresh = await openWarpPage(chrome, { page: freshBrowser.page, init: recordLoaded });
  const freshZoom = await storedIn(fresh.warp, 'warp:ZoomLevel');
  const freshBinding = await storedIn(fresh.warp, 'warp:CustomKeybindings');
  await within(10000, () => fresh.t3.page.evaluate(() => Boolean(window.__warpLoaded)));
  const timing = await fresh.t3.page.evaluate(() => window.__warpLoaded?.timing ?? {});
  const started = timing.starting ?? null;
  const fromFiles = timing.settingsLoaded !== undefined && started !== null && timing.settingsLoaded <= started;
  expect('a fresh browser starts from the files',
    settingValue(freshZoom) === edited && freshBinding === JSON.stringify(binding) && fromFiles,
    `zoom ${freshZoom}, keybindings ${freshBinding === JSON.stringify(binding) ? 'from the file' : freshBinding}, the server's copy at ${timing.settingsLoaded} ms, Warp started at ${started} ms`);

  const written = await a.warp.frame.evaluate(() => [...(window.__storageKeys ?? [])]);
  const foreign = written.filter((key) => !key.startsWith('warp:'));
  expect('the host page writes only warp: keys', written.length > 0 && foreign.length === 0, foreign.join(', ') || `${written.length} keys, all warp:`);

  // Put the zoom and keybindings back through Warp's own pages, so the files follow
  await a.warp.frame.evaluate(([zoom]) => {
    if (zoom === null) localStorage.removeItem('warp:ZoomLevel');
    else localStorage.setItem('warp:ZoomLevel', zoom);
    localStorage.removeItem('warp:CustomKeybindings');
  }, [zoomBefore]);
  await sleep(1000);
  return { zoomBefore, zoom, edited, inFile, sameBrowser, otherPicked, started };
}

/** The surface scenario's checks, which run with panel animations on */
async function surfaceChecks(chrome) {
  const t3 = await openT3(chrome, '/');
  const { page } = t3;
  // The bench Chrome may prefer reduced motion, which turns the panel's animations off
  await t3.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  if ((await page.locator('[data-testid=sidebar-row-card]').count()) < 2) throw new Error('need two threads in the sidebar');
  await gotoThread(t3, 0);

  // 1. W opens Warp in the thread's folder, typing works, Ctrl-C stops `yes` at once. A run before
  // left tabs in the panel, which hide the launcher
  await setPanelOpen(t3, true);
  if (await warpTab(t3).isVisible()) await warpTabMenu(t3, 'close-all');
  const via = await showWarp(t3);
  const warp = await attachWarpFrame(t3);
  await sleep(500);
  await page.evaluate(() => {
    document.querySelector('[data-testid=warp-frame]').__benchMark = true;
  });
  await warp.frame.evaluate(() => {
    window.__benchDoc = Math.random();
  });
  const doc = await warp.frame.evaluate(() => window.__benchDoc);
  const cwd1 = await frameCwd(warp);
  await assertWarpFocused(t3);
  await runCommand(warp, 0, `pwd > ${OUT_DIR}/surface-pwd-1.txt`, { guard: () => assertWarpFocused(t3) });
  expect('W opens Warp in the thread\'s folder', via === 'launcher' && real(shellOutput('surface-pwd-1.txt')) === real(cwd1),
    `opened with ${via}, shell in ${shellOutput('surface-pwd-1.txt')}, thread folder ${cwd1}`);
  let stopAt = 0;
  const yes = await runCommand(warp, 0, 'yes', {
    guard: () => assertWarpFocused(t3),
    afterStart: async () => {
      await sleep(1500);
      stopAt = await pageNow(warp);
      await page.keyboard.press('Control+c');
    },
  });
  const ctrlC = yes.finished.t - stopAt;
  expect('Ctrl-C stops yes at once', ctrlC < 1000, `${round(ctrlC)} ms to the next prompt`);

  // 6. Routed chords reach T3, Warp keeps its own, Cmd+[ in Warp does not navigate T3
  // Cmd+Alt+B, T3's right panel toggle. Cmd+B (T3's sidebar) stays with Warp, which bookmarks a
  // block with it
  await assertWarpFocused(t3);
  await page.keyboard.press('Meta+Alt+b');
  await sleep(800);
  const routedClosed = !(await panelOpen(t3)) && !(await frameState(t3)).shown;
  await setPanelOpen(t3, true);
  if (!(await page.locator('[data-testid=warp-slot]').isVisible())) await warpTab(t3).click();
  await frameLocator(t3).focus();
  await sleep(300);
  expect('a routed chord reaches T3 (Cmd+Alt+B closes the panel)', routedClosed, routedClosed ? 'panel closed and Warp hidden' : 'panel stayed open');
  const urlBefore = page.url();
  const tab = await openWarpTab(t3, warp);
  expect('Warp keeps its own chords (Cmd+T opens a Warp tab)', page.url() === urlBefore,
    `new tab's prompt in ${round(tab.ms)} ms, T3 stayed on its page`);
  await assertWarpFocused(t3);
  await page.keyboard.press('Meta+w');
  await sleep(1000);
  // Control: with T3's own page focused, Cmd+[ goes back. If it doesn't, keys sent over CDP never
  // reach Chrome's shortcut and the check below proves nothing
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('Meta+BracketLeft');
  await sleep(800);
  const controlWentBack = page.url() !== urlBefore;
  if (controlWentBack) {
    await page.goForward();
    await page.waitForURL(urlBefore, { timeout: 10000 }).catch(() => {});
    await sleep(800);
  }
  await showWarp(t3);
  await frameLocator(t3).focus();
  await assertWarpFocused(t3);
  await page.keyboard.press('Meta+BracketLeft');
  await sleep(800);
  const stayed = page.url() === urlBefore;
  expect('Cmd+[ in Warp does not navigate T3', stayed && controlWentBack,
    `${stayed ? 'stayed on the thread' : `moved to ${page.url()}`}; with T3 focused it ${controlWentBack ? 'went back' : 'did not go back either, so check by hand'}`);

  // 5. Popups draw above Warp, clicking into Warp closes an open T3 menu, Settings and Usage hide it
  await page.locator('[aria-label="Add panel surface"]').click();
  const menu = page.locator('[data-slot="menu-popup"][data-open]');
  await menu.waitFor({ timeout: 5000 });
  const menuBox = await menu.boundingBox();
  const frameBox = await frameLocator(t3).boundingBox();
  const onTop = await page.evaluate(([x, y]) => {
    const el = document.elementFromPoint(x, y);
    return !!el?.closest('[data-slot="menu-popup"]');
  }, [menuBox.x + menuBox.width / 2, menuBox.y + menuBox.height / 2]);
  expect('a T3 menu draws above Warp', onTop, `menu at ${round(menuBox.x)},${round(menuBox.y)}, frame from x ${round(frameBox.x)}`);
  await page.mouse.click(frameBox.x + frameBox.width / 2, frameBox.y + frameBox.height - 60);
  await sleep(800);
  expect('clicking into Warp closes an open T3 menu', (await menu.count()) === 0, (await menu.count()) === 0 ? 'closed' : 'still open');
  for (const label of ['Settings', 'Usage']) {
    const back = page.url();
    await page.locator(`[aria-label="${label}"]`).first().click();
    await sleep(1200);
    const hidden = await frameState(t3);
    await page.goBack();
    await page.waitForURL(back, { timeout: 10000 }).catch(() => {});
    await sleep(1200);
    const shownAgain = await frameState(t3);
    expect(`${label} hides Warp`, !hidden.shown && shownAgain.shown && shownAgain.doc === doc,
      `hidden ${!hidden.shown} at ${page.url() === back ? 'back on the thread' : page.url()}, shown again ${shownAgain.shown}`);
  }

  // 3. Switching surfaces, closing and reopening the panel, maximize, the narrow-window sheet and
  // drag resize never reload Warp or show it over the chat
  await watchFlashes(t3);
  const animations = await page.locator('[data-panel-animations]').first().getAttribute('data-panel-animations');
  await page.locator('[aria-label="Add panel surface"]').click();
  await page.getByRole('menuitem', { name: /^Files/ }).click();
  await sleep(800);
  const onFiles = await frameState(t3);
  await warpTab(t3).click();
  await sleep(800);
  const backOnWarp = await frameState(t3);
  expect('switching surfaces hides and shows Warp', !onFiles.shown && backOnWarp.shown && backOnWarp.focused,
    `on Files shown=${onFiles.shown}, back shown=${backOnWarp.shown} focused=${backOnWarp.focused}`);
  await warpTabMenu(t3, 'close-others');
  await setPanelOpen(t3, false);
  const closed = await frameState(t3);
  await setPanelOpen(t3, true);
  if (!(await page.locator('[data-testid=warp-slot]').isVisible())) await warpTab(t3).click();
  await sleep(500);
  expect('closing the panel hides Warp, reopening shows it', !closed.shown && (await frameState(t3)).shown, `closed shown=${closed.shown}`);
  await page.locator('[aria-label="Maximize panel"]').click();
  await sleep(800);
  const maximized = await frameState(t3);
  await page.locator('[aria-label="Restore panel size"]').click();
  await sleep(800);
  const restored = await frameState(t3);
  expect('maximize and restore resize Warp', maximized.shown && maximized.rect.width > restored.rect.width,
    `${round(maximized.rect.width)} px maximized, ${round(restored.rect.width)} px restored`);
  const { windowId } = await chrome.system.send('Browser.getWindowForTarget', {
    targetId: (await t3.cdp.send('Target.getTargetInfo')).targetInfo.targetId,
  });
  await chrome.system.send('Browser.setWindowBounds', { windowId, bounds: { width: 820, height: 900 } });
  await sleep(1500);
  const mode = await page.locator('[data-preview-panel-mode]').getAttribute('data-preview-panel-mode').catch(() => null);
  const sheet = await frameState(t3);
  await chrome.system.send('Browser.setWindowBounds', { windowId, bounds: { width: 1440, height: 900 } });
  await sleep(1500);
  expect('the narrow-window sheet shows Warp above the sheet', mode === 'sheet' && sheet.shown && sheet.zIndex === 47,
    `mode ${mode}, shown ${sheet.shown}, z ${sheet.zIndex}`);
  if (!(await page.locator('[data-testid=warp-slot]').isVisible())) await showWarp(t3);
  await sleep(500);
  const handle = page.locator('[data-preview-panel-mode] > [role="separator"]');
  const handleBox = await handle.boundingBox();
  const before = await frameState(t3);
  const x = handleBox.x + handleBox.width / 2;
  const y = handleBox.y + handleBox.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) {
    await page.mouse.move(x - i * 10, y);
    await sleep(30);
  }
  const dragging = await frameState(t3);
  await page.mouse.up();
  await sleep(800);
  const dropped = await frameState(t3);
  expect('drag resize keeps Warp\'s size until the drop',
    Math.abs(dragging.rect.width - before.rect.width) < 2 && dropped.rect.width > before.rect.width + 60,
    `${round(before.rect.width)} px before, ${round(dragging.rect.width)} px while dragging, ${round(dropped.rect.width)} px after`);
  // Put the panel back where it was
  const back = await handle.boundingBox();
  await page.mouse.move(back.x + back.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(back.x + back.width / 2 + 120, y, { steps: 6 });
  await page.mouse.up();
  await sleep(800);
  const flashes = await page.evaluate(() => window.__warpFlashes);
  const after3 = await frameState(t3);
  expect('none of it reloads Warp', after3.marked && after3.doc === doc, after3.doc === doc ? 'same iframe and page' : 'Warp reloaded');
  expect('Warp never shows outside the panel', flashes.flashes.length === 0,
    `${flashes.flashes.length} of ${flashes.frames} frames, panel animations ${animations}${flashes.flashes.length ? `, worst ${Math.max(...flashes.flashes.map((f) => f.outside))} px` : ''}`);

  // 4. Switching threads keeps Warp's tabs, and a new tab starts in the new thread's folder
  const openSockets = async () => (await snapshot(warp)).sockets.filter((s) => s.path === '/api/warp/pty' && s.open && !s.closed).length;
  const tabsBefore = await openSockets();
  await gotoThread(t3, 1);
  await showWarp(t3);
  await sleep(800);
  await frameLocator(t3).focus();
  const onSecond = await frameState(t3);
  const cwd2 = await frameCwd(warp);
  expect('switching threads keeps Warp and its tabs', onSecond.marked && onSecond.doc === doc && (await openSockets()) === tabsBefore,
    `${tabsBefore} shells before, ${await openSockets()} after, same page ${onSecond.doc === doc}`);
  const second = await openWarpTab(t3, warp);
  await assertWarpFocused(t3);
  await runCommand(warp, second.socket, `pwd > ${OUT_DIR}/surface-pwd-2.txt`, { guard: () => assertWarpFocused(t3) });
  expect('a new Warp tab starts in the new thread\'s folder', real(shellOutput('surface-pwd-2.txt')) === real(cwd2) && cwd2 !== cwd1,
    `shell in ${shellOutput('surface-pwd-2.txt')}, thread folder ${cwd2}, first thread's ${cwd1}`);
  await assertWarpFocused(t3);
  await page.keyboard.press('Meta+w');
  await sleep(500);

  // "Reload Warp" replaces the frame with a new page, which takes over the shells, and focuses it
  const oldFrame = warp.frame;
  await warpTabMenu(t3, 'reload-warp');
  await within(10000, () => oldFrame.isDetached());
  const reloaded = await attachWarpFrame(t3, { prompt: false });
  const adopted = await waitAdopted(reloaded, 1);
  await sleep(500);
  const afterReload = await frameState(t3);
  expect('Reload Warp brings up a new Warp page with the focus', !afterReload.marked && afterReload.focused && adopted > 0,
    `new frame ${!afterReload.marked}, focused ${afterReload.focused}, ${adopted} shells taken over`);
  await page.close();
  return { via, ctrlC, flashes, animations };
}

/** The threads scenario's checks and measurements */
async function threadsChecks(chrome) {
  const t3 = await openT3(chrome, '/', { init: recordThreadSwitches });
  const { page } = t3;
  await assertFrames(page);
  const openedShelf = await openSettledShelf(page);

  // Two threads in one folder, one in another, and 10 in all
  const folders = (threads) => {
    const local = threads.filter((thread) => thread.cwd && fs.existsSync(thread.cwd));
    const pair = local.flatMap((a, i) => local.slice(i + 1).filter((b) => real(b.cwd) === real(a.cwd)).map((b) => [a, b]))[0];
    const other = pair && local.find((thread) => real(thread.cwd) !== real(pair[0].cwd));
    return other ? { pair, other } : null;
  };
  const { threads, warp } = await visitWarpThreads(t3, (threads) => threads.length >= 10 && folders(threads));
  if (!folders(threads)) throw new Error('need two threads in one folder and one in another in the sidebar');
  const { pair: [a, b], other } = folders(threads);

  // Two threads in one folder, a tab in each
  const panesA = await showThreadTabs(chrome, t3, warp, a.row);
  const shellA = await focusedShell(t3, warp, 'threads-a.txt');
  const panesB = await showThreadTabs(chrome, t3, warp, b.row);
  const shellB = await focusedShell(t3, warp, 'threads-b.txt');
  expect('two threads in one folder each show only their own tab',
    panesA.length === 1 && panesB.length === 1 && panesA[0] !== panesB[0] && shellA.pid !== shellB.pid,
    `in ${a.cwd}: tabs ${panesA.join(', ')} with shell ${shellA.pid}, then ${panesB.join(', ')} with shell ${shellB.pid}`);
  const panesBack = await showThreadTabs(chrome, t3, warp, a.row);
  const shellBack = await focusedShell(t3, warp, 'threads-a2.txt');
  expect('switching back finds the same shell', samePanes(panesBack, panesA) && shellBack.pid === shellA.pid,
    `tabs ${panesBack.join(', ')}, shell ${shellBack.pid}, was ${shellA.pid}`);
  const { sockets } = await snapshot(warp);
  expect('new panes carry their thread', sockets[shellA.socket].thread === a.key && sockets[shellB.socket].thread === b.key,
    `${sockets[shellA.socket].thread} and ${sockets[shellB.socket].thread} for ${a.key} and ${b.key}`);

  // A thread in another folder
  const panesC = await showThreadTabs(chrome, t3, warp, other.row);
  await runInFocusedPane(t3, warp, `pwd > ${OUT_DIR}/threads-pwd.txt`);
  const pwd = shellOutput('threads-pwd.txt');
  expect('a thread in another folder gets a new tab there',
    panesC.length === 1 && ![...panesA, ...panesB].includes(panesC[0]) && real(pwd) === real(other.cwd),
    `tabs ${panesC.join(', ')}, shell in ${pwd}, thread folder ${other.cwd}, the first two threads' ${a.cwd}`);

  // Switch time between two live threads, from the click on the sidebar row
  await showThreadTabs(chrome, t3, warp, b.row);
  await t3.cdp.send('Performance.enable');
  const taskSeconds = async () =>
    (await t3.cdp.send('Performance.getMetrics')).metrics.find((metric) => metric.name === 'TaskDuration').value;
  const tasksBefore = await taskSeconds();
  const switches = [];
  for (let i = 0; i < 12; i++) {
    const target = i % 2 ? b : a;
    const count = await threadMessages(warp);
    await page.locator(`${THREAD_ROW}[data-sidebar-row="${target.row}"]`).click();
    const arrived = await within(5000, async () => (await threadMessages(warp)) > count);
    await sleep(600);
    if (arrived === null) continue;
    const click = await page.evaluate(() => window.__benchClick);
    const message = await warp.frame.evaluate((count) => {
      const message = window.__threadMessages[count];
      // The second frame after the host page called Warp's hook, as for key to frame, so at most
      // one refresh interval too long
      const hook = window.__hookCalls.find((call) => call.t >= message.t && call.key === message.key);
      const frames = window.__bench.frameTimes.filter((t) => hook && t > hook.t);
      return { key: message.key, epoch: message.epoch, toFrame: frames.length > 1 ? frames[1] - message.t : null };
    }, count);
    switches.push({ key: message.key, wanted: target.key, clickToMessage: message.epoch - click, messageToFrame: message.toFrame });
  }
  const switchMainMs = ((await taskSeconds()) - tasksBefore) * 1000;
  expect('every switch reaches Warp with the thread', switches.length === 12 && switches.every((s) => s.key === s.wanted),
    `${switches.filter((s) => s.key === s.wanted).length} of 12`);
  const drawn = switches.filter((s) => s.messageToFrame !== null);
  const clickToFrame = stats(drawn.map((s) => s.clickToMessage + s.messageToFrame));
  const messageToFrame = stats(drawn.map((s) => s.messageToFrame));
  // Step 1 measured a 23-28 ms median and 30-36 ms p95, from the message to the second frame
  expect('switching between known threads is as fast as in step 1', drawn.length === switches.length && messageToFrame.median <= 35,
    `${drawn.length} of ${switches.length} switches called Warp's hook, ${round(messageToFrame.median)} ms median, ${round(messageToFrame.p95)} ms p95 to the second frame`);
  console.log('switch to a live thread, ms (median / p95 / max)');
  table([
    { from: 'sidebar click', ...clickToFrame },
    { from: 'warp-thread message', ...messageToFrame },
  ]);
  console.log(`main thread: ${round(switchMainMs / Math.max(1, switches.length))} ms per switch, with T3's own route change`);

  // T3's main thread while thread A's tab set is hidden and live, idle and then flooding
  const idle = await mainThreadLoad(t3, 5000);
  await showThreadTabs(chrome, t3, warp, a.row);
  const flood = await startInFocusedPane(t3, warp, `python3 ${FLOOD} --lines 50000000 --done ${OUT_DIR}/threads-flood-${process.pid}.json`);
  await showThreadTabs(chrome, t3, warp, b.row);
  await sleep(1000);
  const flooding = await mainThreadLoad(t3, 8000);
  const stillFlooding = await warp.frame.evaluate(
    ([i, t]) => !window.__bench.sockets[i].hooks.some((h) => h.name === 'Precmd' && !h.inBand && h.t > t),
    [flood.socket, flood.typed],
  );
  await showThreadTabs(chrome, t3, warp, a.row);
  await assertWarpFocused(t3);
  const pressed = await pageNow(warp);
  await page.keyboard.press('Control+c');
  await warp.frame.evaluate(([i, t]) => window.__bench.waitHook(i, 'Precmd', t, 60000), [flood.socket, pressed]);
  console.log(`main thread with a hidden thread live, B shown${stillFlooding ? '' : ' (the flood ended early)'}`);
  table([
    { state: 'idle', ...idle },
    { state: 'flooding', ...flooding },
  ]);
  await page.close();

  // Memory per live thread, on a fresh page: 1, 3, 6 and 10 threads with one tab each. The
  // renderer also holds T3's own state for each thread visited
  const fresh = await openT3(chrome, '/');
  await openSettledShelf(fresh.page);
  const counts = [1, 3, 6, 10].filter((count) => count <= threads.length);
  const memory = [];
  let freshWarp = null;
  for (let visited = 1; visited <= counts.at(-1); visited++) {
    await gotoRow(fresh, threads[visited - 1].row);
    await showWarp(fresh);
    freshWarp ??= await attachWarpFrame(fresh);
    await within(10000, async () => (await openPtySockets(freshWarp)) >= visited);
    if (!counts.includes(visited)) continue;
    await sleep(3000);
    await fresh.cdp.send('HeapProfiler.collectGarbage');
    await sleep(1000);
    const [{ wasmBytes }, procs] = await Promise.all([snapshot(freshWarp), usage([fresh.rendererPid])]);
    memory.push({
      threads: visited,
      shells: await openPtySockets(freshWarp),
      wasmMB: wasmBytes / MB,
      rendererMB: procs[fresh.rendererPid].footprint / MB,
    });
  }
  // Leaves the shelf as it was, since other scenarios pick threads by their place in the sidebar
  if (openedShelf) await fresh.page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  await fresh.page.close();
  // The renderer is still settling from the page load at the first sample, and at 1 thread it reads
  // 30 to 40 MB above 3, so the renderer's cost per thread starts from the second sample
  const [first, last] = [memory[0], memory.at(-1)];
  const base = memory.length > 2 ? memory[1] : first;
  const perThread = last.threads > 1
    ? { wasmMB: (last.wasmMB - first.wasmMB) / (last.threads - first.threads), rendererMB: (last.rendererMB - base.rendererMB) / (last.threads - base.threads) }
    : null;
  console.log('memory with live threads, one tab each');
  table(memory);
  if (perThread) console.log(`per live thread: ${round(perThread.wasmMB)} MB wasm, ${round(perThread.rendererMB)} MB renderer`);
  return {
    threads: threads.length,
    switches,
    clickToFrame,
    messageToFrame,
    switchMainMs,
    idle,
    flooding,
    stillFlooding,
    memory,
    perThread,
  };
}

/** The waits scenario's checks. Parts 1 and 2 each start a fresh page, where Warp knows only the
 * thread it started on, and parts 3 to 7 go on in part 2's page */
async function waitsChecks(chrome) {
  const setup = await openT3(chrome, '/', { init: recordThreadSwitches });
  await assertFrames(setup.page);
  const openedShelf = await openSettledShelf(setup.page);
  const { threads } = await visitWarpThreads(setup, (threads) => threads.length >= 9);
  if (threads.length < 9) throw new Error('need 9 threads Warp runs on in the sidebar');
  // A thread past those, which doesn't show Warp
  const rows = await setup.page.locator(THREAD_ROW).evaluateAll((cards) => cards.map((card) => card.dataset.sidebarRow));
  let bare = null;
  for (const row of rows.slice(rows.indexOf(threads.at(-1).row) + 1, rows.length)) {
    await gotoRow(setup, row);
    if (!(await frameState(setup))?.shown && !(await setup.page.locator('[data-testid=warp-slot]').isVisible())) {
      bare = row;
      break;
    }
  }
  await setup.page.close();
  if (!bare) throw new Error('need a thread without Warp in the sidebar, past the ones Warp runs on');

  /** A fresh page with Warp started on the first thread, and the threads it doesn't know yet */
  const freshPage = async () => {
    const t3 = await openT3(chrome, '/', { init: recordThreadSwitches });
    await openSettledShelf(t3.page);
    await gotoRow(t3, threads[0].row);
    await showWarp(t3);
    const warp = await attachWarpFrame(t3);
    await recordHookCalls(warp);
    const seen = await warp.frame.evaluate(() => window.__threadMessages.map((message) => message.key));
    return { t3, warp, unknown: threads.filter((thread) => !seen.includes(thread.key)) };
  };
  const messageFor = (warp, since, key) =>
    within(3000, () => warp.frame.evaluate(([since, key]) => window.__threadMessages.some((m) => m.t > since && m.key === key), [since, key]));

  // 1. Clicking through 7 new threads 30 ms apart, as a user scanning the sidebar
  const one = await freshPage();
  const clicked = one.unknown.slice(0, 7);
  const last = clicked.at(-1);
  const since = await pageNow(one.warp);
  await one.t3.page.evaluate(async ([selector, rows]) => {
    for (const row of rows) {
      document.querySelector(`${selector}[data-sidebar-row="${row}"]`).click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }, [THREAD_ROW, clicked.map((thread) => thread.row)]);
  await within(5000, async () => (await snapshot(one.warp)).sockets.some((s) => s.created > since && s.thread === last.key));
  // Time for a shell to start for any other
  await sleep(1500);
  const clickThrough = await one.warp.frame.evaluate((since) => ({
    messages: window.__threadMessages.filter((m) => m.t > since).map(({ key, t }) => ({ key, t })),
    hooks: window.__hookCalls.filter((call) => call.t > since).map((call) => call.key),
    shells: window.__bench.sockets.filter((s) => s.path === '/api/warp/pty' && s.created > since).map((s) => s.thread),
  }), since);
  const label = (key) => {
    const i = clicked.findIndex((thread) => thread.key === key);
    return i < 0 ? key : `#${i + 1}`;
  };
  const reached = new Set(clickThrough.messages.map((m) => m.key));
  const gaps = clickThrough.messages.slice(1).map((m, i) => m.t - clickThrough.messages[i].t);
  expect('clicking through 7 new threads starts a shell only for the last',
    clicked.length === 7 && reached.size >= 3 && clickThrough.shells.length === 1 && clickThrough.shells[0] === last.key,
    `${reached.size} of ${clicked.length} threads reached Warp, ${round(stats(gaps).median)} ms apart (median). New shells for ${clickThrough.shells.map(label).join(', ') || 'none'}, Warp shown ${clickThrough.hooks.map(label).join(', ') || 'nothing'}`);
  await one.t3.page.close();

  // 2. A new thread gets its tab in its folder once the wait ends, and Warp stays hidden until then
  const two = await freshPage();
  const { t3, warp } = two;
  const local = (thread) => thread.cwd && fs.existsSync(thread.cwd);
  // A thread in another folder, so a missing folder change shows
  const elsewhere = two.unknown.find((thread) => local(thread) && real(thread.cwd) !== real(threads[0].cwd));
  const target = elsewhere ?? two.unknown[0];
  const since2 = await pageNow(warp);
  await clickRow(t3, target.row);
  await within(5000, async () => (await snapshot(warp)).sockets.some((s) => s.created > since2 && s.thread === target.key));
  await sleep(500);
  const shown = await warp.frame.evaluate(([since, key]) => {
    const message = window.__threadMessages.find((m) => m.t > since && m.key === key)?.t;
    const hook = window.__hookCalls.find((call) => call.t > since && call.key === key)?.t;
    const hidden = window.__waiting.find((w) => w.t > since && w.on)?.t;
    const reshown = window.__waiting.find((w) => w.t > since && !w.on)?.t;
    const frames = window.__bench.frameTimes.filter((t) => t > hook && t <= reshown).length;
    return { message, hook, hidden, reshown, frames };
  }, [since2, target.key]);
  const delay = shown.hook - shown.message;
  await frameLocator(t3).focus();
  const pwdSocket = await runInFocusedPane(t3, warp, `pwd > ${OUT_DIR}/waits-pwd.txt`);
  const pwd = shellOutput('waits-pwd.txt');
  const tag = (await snapshot(warp)).sockets[pwdSocket].thread;
  expect('a new thread gets its tab in its folder about 300 ms later',
    delay >= 290 && delay <= 450 && tag === target.key && (!elsewhere || real(pwd) === real(target.cwd)),
    `Warp told ${round(delay)} ms after the message, shell in ${pwd} tagged ${tag === target.key ? 'with the thread' : tag}, thread folder ${target.cwd}${elsewhere ? '' : '. Folder check skipped: no new thread in a folder other than the first thread\'s'}`);
  expect('Warp stays hidden until the new thread\'s tabs draw',
    shown.hidden - shown.message <= 5 && shown.reshown > shown.hook && shown.frames >= 1,
    `hidden ${round(shown.hidden - shown.message)} ms after the message, shown again ${round(shown.reshown - shown.hook)} ms and ${shown.frames} frames after Warp was told`);

  // 3. Keys typed during the wait reach no shell, and typing works once it ends
  const typing = two.unknown.find((thread) => thread !== target);
  const since3 = await pageNow(warp);
  await clickRow(t3, typing.row);
  await messageFor(warp, since3, typing.key);
  await frameLocator(t3).focus();
  await assertWarpFocused(t3);
  await t3.page.keyboard.type('true');
  await assertWarpFocused(t3);
  await t3.page.keyboard.press('Enter');
  await sleep(1500);
  const typed = await warp.frame.evaluate(([since, key]) => {
    const hook = window.__hookCalls.find((call) => call.t > since && call.key === key)?.t;
    const keys = window.__bench.keyTimes.filter((t) => t > since);
    const ran = window.__bench.sockets.filter((s) => s.hooks.some((h) => h.name === 'Preexec' && !h.inBand && h.t > since));
    return { keys: keys.length, late: keys.filter((t) => !(t < hook)).length, ran: ran.length };
  }, [since3, typing.key]);
  const afterSocket = await runInFocusedPane(t3, warp, 'true');
  const afterTag = (await snapshot(warp)).sockets[afterSocket].thread;
  expect('keys typed during the wait reach no shell',
    typed.keys === 5 && typed.late === 0 && typed.ran === 0 && afterTag === typing.key,
    `${typed.keys} keydowns, ${typed.late} after the wait ended, ran in ${typed.ran} shells. Afterwards a command ran in ${afterTag === typing.key ? 'the thread\'s shell' : afterTag}`);

  // 4. A routed key still reaches T3 during the wait. T3 routes no chord that switches threads, so
  // this uses Cmd+Alt+B, T3's right panel toggle
  const routed = two.unknown.find((thread) => thread !== target && thread !== typing);
  const since4 = await pageNow(warp);
  await clickRow(t3, routed.row);
  await messageFor(warp, since4, routed.key);
  await frameLocator(t3).focus();
  await assertWarpFocused(t3);
  await t3.page.keyboard.press('Meta+Alt+b');
  const inWait = await warp.frame.evaluate(([since, key]) => !window.__hookCalls.some((call) => call.t > since && call.key === key), [since4, routed.key]);
  await sleep(800);
  const closed = !(await panelOpen(t3)) && !(await frameState(t3)).shown;
  await setPanelOpen(t3, true);
  if (!(await t3.page.locator('[data-testid=warp-slot]').isVisible())) await warpTab(t3).click();
  await sleep(800);
  const reopened = await warp.frame.evaluate(([since, key]) => ({
    told: window.__hookCalls.some((call) => call.t > since && call.key === key),
    hidden: document.documentElement.classList.contains('thread-waiting'),
  }), [since4, routed.key]);
  expect('a routed key reaches T3 during the wait (Cmd+Alt+B closes the panel)',
    inWait && closed && reopened.told && !reopened.hidden,
    `pressed ${inWait ? 'during' : 'after'} the wait, panel ${closed ? 'closed' : 'stayed open'}. Reopened, Warp ${reopened.told ? 'shows the thread' : 'was never told'}${reopened.hidden ? ' but stays hidden' : ''}`);

  // 5. Going back to a known thread during the wait switches right away and starts no shell
  const passed = two.unknown.find((thread) => ![target, typing, routed].includes(thread));
  const since5 = await pageNow(warp);
  await clickRow(t3, passed.row);
  await messageFor(warp, since5, passed.key);
  await sleep(100);
  await clickRow(t3, target.row);
  await messageFor(warp, since5, target.key);
  await sleep(1000);
  const back = await warp.frame.evaluate(([since, passedKey, targetKey]) => {
    const message = window.__threadMessages.find((m) => m.t > since && m.key === targetKey)?.t;
    const hook = window.__hookCalls.find((call) => call.t > since && call.key === targetKey)?.t;
    return {
      delay: hook - message,
      passedShown: window.__hookCalls.some((call) => call.t > since && call.key === passedKey),
      shells: window.__bench.sockets.filter((s) => s.path === '/api/warp/pty' && s.created > since).length,
      hidden: document.documentElement.classList.contains('thread-waiting'),
    };
  }, [since5, passed.key, target.key]);
  expect('going back to a known thread during the wait switches right away',
    back.delay < 20 && !back.passedShown && back.shells === 0 && !back.hidden,
    `Warp told ${round(back.delay)} ms after the message, the passed thread ${back.passedShown ? 'shown' : 'never shown'}, ${back.shells} new shells${back.hidden ? ', Warp still hidden' : ''}`);

  // 6. A mouse click into Warp during the wait keeps the keyboard there once Warp shows again
  const clickedIn = two.unknown.find((thread) => ![target, typing, routed, passed].includes(thread));
  await t3.page.evaluate(() => document.activeElement?.blur());
  const since6 = await pageNow(warp);
  await clickRow(t3, clickedIn.row);
  await messageFor(warp, since6, clickedIn.key);
  const box = await frameLocator(t3).boundingBox();
  await t3.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await sleep(800);
  const click = await warp.frame.evaluate(([since, key]) => {
    const hook = window.__hookCalls.find((call) => call.t > since && call.key === key)?.t;
    const pointer = window.__pointerTimes.find((t) => t > since);
    return { inWait: pointer < hook, focused: document.activeElement?.tagName ?? null };
  }, [since6, clickedIn.key]);
  // Typing that goes nowhere makes runInFocusedPane give up
  const clickSocket = await runInFocusedPane(t3, warp, 'true').catch(() => null);
  const clickTag = clickSocket === null ? null : (await snapshot(warp)).sockets[clickSocket].thread;
  expect('a click into Warp during the wait leaves typing working',
    click.inWait && clickTag === clickedIn.key,
    `clicked ${click.inWait ? 'during' : 'after'} the wait, focus on ${click.focused} once shown, then a command ${clickTag === null ? 'never ran' : `ran in ${clickTag === clickedIn.key ? 'the thread\'s shell' : clickTag}`}`);

  // 7. Passing through a new thread to one without Warp starts no shell for it, and coming back
  // shows it once a full wait has passed
  const passedToBare = two.unknown.find((thread) => ![target, typing, routed, passed, clickedIn].includes(thread));
  const since7 = await pageNow(warp);
  await clickRow(t3, passedToBare.row);
  await messageFor(warp, since7, passedToBare.key);
  await sleep(100);
  await clickRow(t3, bare);
  await sleep(1500);
  const away = await warp.frame.evaluate(([since, key]) => ({
    hidden: window.__visibility.some((v) => v.t > since && v.hidden),
    told: window.__hookCalls.some((call) => call.t > since && call.key === key),
    shells: window.__bench.sockets.filter((s) => s.path === '/api/warp/pty' && s.created > since).length,
  }), [since7, passedToBare.key]);
  const sinceBack = await pageNow(warp);
  await clickRow(t3, passedToBare.row);
  await within(5000, async () => (await snapshot(warp)).sockets.some((s) => s.created > sinceBack && s.thread === passedToBare.key));
  await sleep(500);
  const cameBack = await warp.frame.evaluate(([since, key]) => {
    const shown = window.__visibility.find((v) => v.t > since && !v.hidden)?.t;
    const hook = window.__hookCalls.find((call) => call.t > since && call.key === key)?.t;
    return {
      delay: hook - shown,
      shells: window.__bench.sockets.filter((s) => s.path === '/api/warp/pty' && s.created > since && s.thread === key).length,
    };
  }, [sinceBack, passedToBare.key]);
  expect('a new thread passed on the way to a thread without Warp gets no shell until shown',
    away.hidden && !away.told && away.shells === 0 && cameBack.delay >= 290 && cameBack.delay <= 450 && cameBack.shells === 1,
    `Warp ${away.hidden ? 'hidden' : 'never hidden'} on the thread without Warp, ${away.told ? 'told of the passed thread' : 'never told'}, ${away.shells} new shells. Back on it, Warp told ${round(cameBack.delay)} ms after it showed, ${cameBack.shells} new shells`);

  // Leaves the shelf as it was, since other scenarios pick threads by their place in the sidebar
  if (openedShelf) await t3.page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  await t3.page.close();
  return { gaps, clickThrough, shown, typed, inWait, closed, reopened, back, click, away, cameBack };
}

/** Where a command typed into the focused pane ran: its shell's pid and the thread its socket
 * carries. Null when it ran nowhere, so typing that goes astray or nowhere shows in a check */
async function whereTyped(t3, warp, name) {
  try {
    const { pid, socket } = await focusedShell(t3, warp, name);
    return { pid, socket, thread: (await snapshot(warp)).sockets[socket].thread };
  } catch {
    return null;
  }
}

/** Waits until the shown thread's saved panes pass `check`, up to `ms`, and returns them */
async function panesOnceSaved(chrome, warp, check, ms = 8000) {
  await within(ms, async () => check(await shownPanes(chrome, warp)));
  return shownPanes(chrome, warp);
}

/** Presses `keys` in Warp and returns the shown thread's panes once Warp has saved a change, or
 * after `ms` when nothing changes */
async function pressForPanes(chrome, t3, warp, keys, ms = 6000) {
  const before = await shownPanes(chrome, warp);
  await assertWarpFocused(t3);
  await t3.page.keyboard.press(keys);
  await within(ms, async () => !samePanes(await shownPanes(chrome, warp), before));
  return shownPanes(chrome, warp);
}

/** The hidden scenario's checks, in one page */
async function hiddenChecks(chrome) {
  const t3 = await openT3(chrome, '/', { init: recordThreadSwitches });
  const { page } = t3;
  await assertFrames(page);
  const openedShelf = await openSettledShelf(page);
  const { threads, warp } = await visitWarpThreads(t3, (threads) => threads.length >= 3);
  if (threads.length < 3) throw new Error('need 3 threads Warp runs on in the sidebar');
  const [a, b, c] = threads;
  const list = (panes) => `[${panes.map((pane) => pane.slice(0, 8)).join(', ')}]`;

  // 1. Reopen closed tab. A second tab in A, closed with Cmd+W
  const panesA = await showThreadTabs(chrome, t3, warp, a.row);
  await openWarpTab(t3, warp);
  const a2 = await focusedShell(t3, warp, 'hidden-a2.txt');
  const withA2 = await panesOnceSaved(chrome, warp, (panes) => panes.length === panesA.length + 1);
  const a2Pane = withA2.find((pane) => !panesA.includes(pane));
  const closedA = await pressForPanes(chrome, t3, warp, 'Meta+w');
  // In B, reopen closed tab brings back nothing from A
  const panesB = await showThreadTabs(chrome, t3, warp, b.row);
  const reopenInB = await pressForPanes(chrome, t3, warp, 'Meta+Shift+t');
  expect('reopen closed tab brings back nothing from another thread',
    a2Pane && samePanes(closedA, panesA) && samePanes(reopenInB, panesB),
    `A ${list(panesA)}, with its second tab ${list(withA2)}, closed ${list(closedA)}. B ${list(panesB)}, after reopen ${list(reopenInB)}`);

  // Close and reopen in B
  await openWarpTab(t3, warp);
  const b2 = await focusedShell(t3, warp, 'hidden-b2.txt');
  const withB2 = await panesOnceSaved(chrome, warp, (panes) => panes.length === reopenInB.length + 1);
  const b2Pane = withB2.find((pane) => !reopenInB.includes(pane));
  const closedB = await pressForPanes(chrome, t3, warp, 'Meta+w');
  const reopenedB = await pressForPanes(chrome, t3, warp, 'Meta+Shift+t');
  const b2Back = await whereTyped(t3, warp, 'hidden-b2-back.txt');
  expect('close and reopen in the shown thread works',
    b2Pane && samePanes(closedB, reopenInB) && reopenedB.includes(b2Pane) && b2Back?.pid === b2.pid,
    `B ${list(withB2)}, closed ${list(closedB)}, reopened ${list(reopenedB)}, then typing ran in shell ${b2Back?.pid ?? 'none'} (the closed tab's ${b2.pid})`);

  // Back in A, A's closed tab comes back with its shell
  const backA = await showThreadTabs(chrome, t3, warp, a.row);
  const reopenedA = await pressForPanes(chrome, t3, warp, 'Meta+Shift+t');
  const a2Back = await whereTyped(t3, warp, 'hidden-a2-back.txt');
  expect("back in A, A's closed tab reopens",
    samePanes(backA, closedA) && reopenedA.includes(a2Pane) && a2Back?.pid === a2.pid,
    `A ${list(backA)}, reopened ${list(reopenedA)}, then typing ran in shell ${a2Back?.pid ?? 'none'} (the closed tab's ${a2.pid})`);

  // 2. A shell exits in C, its only tab, while B is shown
  const panesC = await showThreadTabs(chrome, t3, warp, c.row);
  const c1 = await focusedShell(t3, warp, 'hidden-c1.txt');
  const panesB2 = await showThreadTabs(chrome, t3, warp, b.row);
  const bShell = await focusedShell(t3, warp, 'hidden-b3.txt');
  await showThreadTabs(chrome, t3, warp, c.row);
  await startInFocusedPane(t3, warp, 'sleep 3; exit');
  await showThreadTabs(chrome, t3, warp, b.row);
  const cExited = await within(15000, async () => !alive(c1.pid));
  await sleep(2500);
  const panesBAfterExit = await shownPanes(chrome, warp);
  const typedB = await whereTyped(t3, warp, 'hidden-b4.txt');
  expect('a shell exit in a hidden thread leaves the shown thread alone',
    cExited !== null && samePanes(panesBAfterExit, panesB2) && typedB?.thread === b.key && typedB.pid === bShell.pid,
    `C's shell ${c1.pid} ${cExited === null ? 'still running' : 'exited'} while B was shown. B ${list(panesB2)}, then ${list(panesBAfterExit)}. Typing in B ran ${typedB ? `in shell ${typedB.pid} of ${typedB.thread === b.key ? 'B' : typedB.thread}` : 'nowhere'}, B's is ${bShell.pid}`);
  const backC = await showThreadTabs(chrome, t3, warp, c.row);
  const cNew = await whereTyped(t3, warp, 'hidden-c2.txt');
  expect('the emptied thread opens a fresh tab when shown',
    backC.length === 1 && !panesC.includes(backC[0]) && cNew?.thread === c.key && cNew.pid !== c1.pid,
    `C was ${list(panesC)}, now ${list(backC)}, and typing ran ${cNew ? `in shell ${cNew.pid} of ${cNew.thread === c.key ? 'C' : cNew.thread}` : 'nowhere'}`);
  // Warp saves no tab whose only shell has exited, so the reopened tab shows in the layout once a
  // split in it has a live shell. The split goes in the active tab, the reopened one
  await t3.page.keyboard.press('Meta+Shift+t');
  await sleep(1500);
  await openWarpTab(t3, warp, 'Meta+d');
  const reopenedC = await panesOnceSaved(chrome, warp, (panes) => panes.length > backC.length + 1);
  expect('the exited tab can be reopened in its thread', reopenedC.includes(panesC[0]),
    `C ${list(backC)}, after reopen and a split ${list(reopenedC)}, the exited tab was ${list(panesC)}`);

  // 3. A split pane's shell exits in A while B is shown. Its neighbor takes the focus in A
  const panesA3 = await showThreadTabs(chrome, t3, warp, a.row);
  await openWarpTab(t3, warp, 'Meta+d');
  const split = await focusedShell(t3, warp, 'hidden-split.txt');
  const withSplit = await panesOnceSaved(chrome, warp, (panes) => panes.length === panesA3.length + 1);
  await startInFocusedPane(t3, warp, 'sleep 3; exit');
  await showThreadTabs(chrome, t3, warp, b.row);
  const splitExited = await within(15000, async () => !alive(split.pid));
  await sleep(2500);
  const panesBAfterSplit = await shownPanes(chrome, warp);
  const typedB2 = await whereTyped(t3, warp, 'hidden-b5.txt');
  expect('a split pane exiting in a hidden thread leaves focus in the shown thread',
    splitExited !== null && samePanes(panesBAfterSplit, panesB2) && typedB2?.thread === b.key && typedB2.pid === bShell.pid,
    `A's split shell ${split.pid} ${splitExited === null ? 'still running' : 'exited'} while B was shown. B ${list(panesBAfterSplit)}. Typing in B ran ${typedB2 ? `in shell ${typedB2.pid} of ${typedB2.thread === b.key ? 'B' : typedB2.thread === a.key ? 'A' : typedB2.thread}` : 'nowhere'}, B's is ${bShell.pid}`);
  const backA3 = await showThreadTabs(chrome, t3, warp, a.row);
  const typedA = await whereTyped(t3, warp, 'hidden-a3.txt');
  expect('the hidden thread loses only the split pane',
    withSplit.length === panesA3.length + 1 && samePanes(backA3, panesA3) && typedA?.thread === a.key,
    `A ${list(panesA3)}, split ${list(withSplit)}, now ${list(backA3)}, and typing ran ${typedA ? `in shell ${typedA.pid} of ${typedA.thread === a.key ? 'A' : typedA.thread}` : 'nowhere'}`);

  // 4. Warp's Settings opened in A and then in B opens in B, and A's Settings tab is gone. Warp
  // saves no Settings tab, so this goes by typing: with Settings focused, a command runs nowhere
  const openSettings = async () => {
    await frameLocator(t3).focus();
    await assertWarpFocused(t3);
    await t3.page.keyboard.press('Meta+Comma');
    await sleep(1500);
  };
  await openSettings();
  const inSettingsA = await whereTyped(t3, warp, 'hidden-settings-a.txt');
  await showThreadTabs(chrome, t3, warp, b.row);
  await openSettings();
  const inSettingsB = await whereTyped(t3, warp, 'hidden-settings-b.txt');
  await showThreadTabs(chrome, t3, warp, a.row);
  const backInA = await whereTyped(t3, warp, 'hidden-settings-a2.txt');
  await showThreadTabs(chrome, t3, warp, b.row);
  const backInB = await whereTyped(t3, warp, 'hidden-settings-b2.txt');
  // Closes B's Settings tab
  await assertWarpFocused(t3);
  await t3.page.keyboard.press('Meta+w');
  await sleep(1000);
  const closedInB = await whereTyped(t3, warp, 'hidden-settings-b3.txt');
  const ran = (where, name) => (where ? `in ${where.thread === a.key ? 'A' : where.thread === b.key ? 'B' : where.thread}'s shell` : 'nowhere') + ` ${name}`;
  expect('Settings opened in A and then in B opens in B and leaves A',
    !inSettingsA && !inSettingsB && backInA?.thread === a.key && !backInB && closedInB?.thread === b.key,
    `typing ran ${ran(inSettingsA, 'with Settings open in A')}, ${ran(inSettingsB, 'with Settings opened in B')}, ${ran(backInA, 'back in A')}, ${ran(backInB, 'back in B')} and ${ran(closedInB, 'once Cmd+W closed it')}`);

  // A title change in a hidden thread isn't checked: Warp's titles show only on its canvas, and
  // the frame's document title stays "Warp"

  // Leaves the shelf as it was, since other scenarios pick threads by their place in the sidebar
  if (openedShelf) await page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  await page.close();
  return { threads: [a, b, c].map(({ key }) => key) };
}

/** Counts in Warp's frame each time the host page holds Warp back for a new thread (the
 * `thread-waiting` class), from before its script runs, so a wait at startup counts too. For
 * addInitScript. Like the probe it also runs in the frame's first, empty document, whose window
 * the host page may keep, and then starts watching once the host page's document has loaded */
const recordWaits = () => {
  if (window.parent === window || window.__waits !== undefined) return;
  if (!location.pathname.startsWith('/api/warp/') && location.href !== 'about:blank') return;
  window.__waits = 0;
  let on = false;
  let watched = null;
  const watch = () => {
    if (watched === document || !location.pathname.startsWith('/api/warp/')) return;
    watched = document;
    new MutationObserver(() => {
      const now = document.documentElement?.classList.contains('thread-waiting') ?? false;
      if (now && !on) window.__waits++;
      on = now;
    }).observe(document, { attributes: true, subtree: true, attributeFilter: ['class'] });
  };
  watch();
  window.addEventListener('DOMContentLoaded', watch);
};
const waitText = (waits) => (waits === null ? 'waits not recorded' : waits ? `held back for a new thread ${waits} times` : 'no wait');
/** The waits recordWaits counted, or null when it isn't watching the host page */
const waitsOf = (warp) => warp.frame.evaluate(() => (typeof window.__waits === 'number' && location.pathname.startsWith('/api/warp/') ? window.__waits : null));

/** A saved pane tree as text: pane ids (their first 8 characters) and splits, with the focused
 * pane starred when `focus` */
const paneTree = (node, focus) =>
  node.terminal
    ? `${node.terminal.uuid.slice(0, 8)}${focus && node.terminal.isFocused ? '*' : ''}`
    : `${node.branch.vertical ? 'v' : 'h'}(${node.branch.children.map((child) => paneTree(child.node, focus)).join(' ')})`;
/** A saved window's tabs as text */
const tabTrees = (window, focus = false) => (window?.tabs ?? []).map((tab) => paneTree(tab.root, focus)).join(' | ');

/** Every pane id in a saved layout, in `windows` and every thread's group */
const layoutPanes = (layout) => [
  ...new Set([...(layout?.windows ?? []), ...Object.values(layout?.groups ?? {})].flatMap(windowPanes)),
];

/** The lists the frame's lease sockets sent, from socket `from` on, with whether the socket was
 * open */
const leaseLists = (warp, from = 0) => warp.frame.evaluate((from) => window.__bench.leases.slice(from), from);

/** The lease scenario's checks */
async function leaseChecks(chrome) {
  const t3 = await openT3(chrome, '/', { init: recordThreadSwitches });
  const { page } = t3;
  await assertFrames(page);
  const openedShelf = await openSettledShelf(page);
  const { threads, warp } = await visitWarpThreads(t3, (threads) => threads.length >= 3);
  if (threads.length < 3) throw new Error('need 3 threads Warp runs on in the sidebar');
  const [a, b, c] = threads;
  a.name = 'A';
  b.name = 'B';
  c.name = 'C';
  const list = (panes) => `[${panes.map((pane) => pane.slice(0, 8)).join(', ')}]`;

  // A shell in each thread, ending on A
  for (const thread of [c, b, a]) {
    thread.panes = await showThreadTabs(chrome, t3, warp, thread.row);
    thread.pid = (await focusedShell(t3, warp, `lease-${thread.name}.txt`)).pid;
  }
  const tabId = await tabIdOf(warp);
  const everyPane = [a, b, c].flatMap((thread) => thread.panes);
  await within(8000, async () => {
    const panes = layoutPanes(await savedLayout(chrome, tabId));
    return everyPane.every((pane) => panes.includes(pane));
  });
  const saved = await savedLayout(chrome, tabId);
  const groupsMatch = [a, b, c].every((thread) => samePanes(windowPanes(saved?.groups?.[thread.key]), thread.panes));
  expect("the layout keeps every thread's tabs",
    groupsMatch && saved.activeGroup === a.key && samePanes(windowPanes(saved.windows[0]), a.panes),
    `groups ${Object.entries(saved?.groups ?? {}).map(([key, group]) => `${key === a.key ? 'A' : key === b.key ? 'B' : key === c.key ? 'C' : key} ${list(windowPanes(group))}`).join(', ')}, shown ${saved?.activeGroup === a.key ? 'A' : saved?.activeGroup} ${list(windowPanes(saved?.windows[0]))}. A ${list(a.panes)}, B ${list(b.panes)}, C ${list(c.panes)}`);
  const sent = (await leaseLists(warp)).flatMap((lease) => lease.sent).at(-1)?.panes ?? [];
  expect("the lease lists every thread's panes", everyPane.every((pane) => sent.includes(pane)), `last list ${list(sent)}`);

  // 1. A reload on A. A comes back right away, B and C when shown
  await page.addInitScript(recordWaits);
  const reloadedAt = Date.now();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid=warp-slot]').waitFor({ timeout: 30000 }).catch(() => {});
  const restored = await attachWarpFrame(t3, { prompt: false });
  await frameLocator(t3).focus();
  const adopted = await waitAdopted(restored, a.panes.length);
  const waits = await waitsOf(restored);
  const aBack = await whereTyped(t3, restored, 'lease-A2.txt');
  expect('a reload brings back the shown thread right away, with its shell',
    adopted === a.panes.length && aBack?.pid === a.pid && waits === 0,
    `${adopted} of ${a.panes.length} shells taken over, typing ran in ${aBack?.pid ?? 'nothing'} (A's ${a.pid}), ${waitText(waits)}`);
  await sleep(Math.max(0, reloadedAt + DETACH_TIMEOUT_MS + 5000 - Date.now()));
  expect('threads not shown since the reload keep their shells past the timeout', alive(b.pid) && alive(c.pid),
    `B's ${b.pid} ${alive(b.pid) ? 'alive' : 'gone'}, C's ${c.pid} ${alive(c.pid) ? 'alive' : 'gone'} ${round((Date.now() - reloadedAt) / 1000)} s after the reload, timeout ${DETACH_TIMEOUT_MS / 1000} s`);
  const panesB = await showThreadTabs(chrome, t3, restored, b.row);
  const bBack = await focusedShell(t3, restored, 'lease-B2.txt');
  expect('a thread comes back on show with its shell', samePanes(panesB, b.panes) && bBack.pid === b.pid,
    `B ${list(panesB)}, was ${list(b.panes)}, typing ran in ${bBack.pid} (B's ${b.pid})`);

  // 2. T3's server restarts while C, not shown since the reload, has no socket
  const serverPid = t3ServerPid();
  const leasesBefore = (await leaseLists(restored)).length;
  const touchedAt = Date.now();
  fs.utimesSync(SERVER_ENTRY, new Date(), new Date());
  const currentServerPid = () => {
    try {
      return t3ServerPid();
    } catch {
      return null;
    }
  };
  if ((await within(60000, async () => ![serverPid, null].includes(currentServerPid()))) === null) {
    throw new Error("T3's server didn't restart within 60 s");
  }
  const cookie = await t3Cookie(chrome);
  await within(60000, async () => (await fetch(`${T3_ORIGIN}/api/warp/`, { method: 'HEAD', headers: { cookie } }).catch(() => null))?.ok);
  const resent = await within(60000, async () =>
    (await leaseLists(restored, leasesBefore)).some((lease) => lease.open && lease.sent.some((s) => c.panes.every((pane) => s.panes.includes(pane)))));
  expect('the lease reconnects after a T3 restart and sends its list again', resent !== null,
    resent === null ? 'no new lease sent C\'s panes in 60 s' : `sent ${round(resent / 1000)} s after T3 answered`);
  await sleep(Math.max(0, touchedAt + DETACH_TIMEOUT_MS + 5000 - Date.now()));
  const cAlive = alive(c.pid);
  const panesC = await showThreadTabs(chrome, t3, restored, c.row);
  const cBack = await focusedShell(t3, restored, 'lease-C2.txt');
  expect('a thread with no socket keeps its shell through a T3 restart',
    cAlive && samePanes(panesC, c.panes) && cBack.pid === c.pid,
    `C's ${c.pid} ${cAlive ? 'alive' : 'gone'} ${round((Date.now() - touchedAt) / 1000)} s after the restart began, C ${list(panesC)}, typing ran in ${cBack.pid}`);

  // 3. Closing the page ends its shells once the timeout passes
  const pids = [a.pid, b.pid, c.pid];
  if (openedShelf && (await page.locator('[data-testid=sidebar-settled-shelf-toggle]').getAttribute('aria-expanded')) === 'true') {
    await page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  }
  await page.close();
  const closedAt = Date.now();
  await sleep(DETACH_TIMEOUT_MS / 2);
  const early = pids.filter(alive).length;
  await within(DETACH_TIMEOUT_MS + 15000, async () => !pids.some(alive));
  const left = pids.filter(alive);
  expect("closing the page ends its shells after the timeout", early === pids.length && left.length === 0,
    `${early} of ${pids.length} alive at half the timeout, ${left.length ? `${left.join(', ')} still alive` : 'all gone'} ${round((Date.now() - closedAt) / 1000)} s after the close`);

  // 4. A layout from before thread tabs, with no groups, under a new browser tab id. Its tabs go
  // to the thread T3 shows
  const stage1Id = `bench-stage1-${Date.now().toString(36)}`;
  const stage1 = { windows: saved.windows, activeWindowIndex: saved.activeWindowIndex ?? 0 };
  const put = await fetch(`${T3_ORIGIN}/api/warp/layout/${stage1Id}`, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify(stage1),
  });
  if (!put.ok) throw new Error(`couldn't save the stage 1 layout (${put.status})`);
  const stage1Panes = windowPanes(stage1.windows[0]);
  const fresh = await openBackgroundPage(chrome, chrome.browser.contexts()[0]);
  await fresh.addInitScript((id) => {
    if (window.parent === window && !sessionStorage.getItem('warp:tab-id')) sessionStorage.setItem('warp:tab-id', id);
  }, stage1Id);
  const other = await openT3(chrome, '/', { page: fresh });
  const shelf = await openSettledShelf(fresh);
  await gotoRow(other, b.row);
  await showWarp(other);
  await attachWarpFrame(other, { prompt: false });
  let upgraded = null;
  await within(15000, async () => {
    upgraded = await savedLayout(chrome, stage1Id);
    return upgraded?.groups !== undefined;
  });
  expect('a layout without groups gives its tabs to the thread T3 shows',
    upgraded?.activeGroup === b.key && samePanes(windowPanes(upgraded.groups?.[b.key]), stage1Panes) && samePanes(windowPanes(upgraded.windows[0]), stage1Panes),
    `saved ${list(stage1Panes)} with no groups, then ${upgraded?.groups ? `groups ${Object.keys(upgraded.groups).map((key) => (key === b.key ? 'B' : key)).join(', ')} with B ${list(windowPanes(upgraded.groups[b.key]))}, shown ${upgraded.activeGroup === b.key ? 'B' : upgraded.activeGroup}` : 'no groups saved'}`);
  if (shelf) await fresh.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  await fresh.close();
  return { threads: [a, b, c].map(({ key, pid }) => ({ key, pid })), tabId, stage1Id };
}

/** The restore scenario's checks */
async function restoreChecks(chrome) {
  const t3 = await openT3(chrome, '/', { page: await withWaits(chrome), init: recordThreadSwitches });
  const { page } = t3;
  await assertFrames(page);
  const openedShelf = await openSettledShelf(page);
  const { threads, warp } = await visitWarpThreads(t3, (threads) => threads.length >= 10);
  if (threads.length < 10) throw new Error(`need 10 threads Warp runs on in the sidebar, found ${threads.length}`);
  // Every thread after the first was new to the page, so the wait counter must have seen them
  const firstWaits = await waitsOf(warp);
  if (firstWaits !== threads.length - 1) throw new Error(`counted ${firstWaits} waits for ${threads.length - 1} new threads`);
  threads.forEach((thread, i) => (thread.name = String.fromCharCode(65 + i)));
  const [a, b, c] = threads;
  const list = (panes) => `[${panes.map((pane) => pane.slice(0, 8)).join(', ')}]`;
  const nameOf = (key) => threads.find((thread) => thread.key === key)?.name ?? key;
  const tabId = await tabIdOf(warp);

  // A shell in each thread, ending on A. B gets a second tab split in two, then goes back to its
  // first tab
  for (const thread of [...threads].reverse()) {
    thread.panes = await showThreadTabs(chrome, t3, warp, thread.row);
    thread.pid = (await focusedShell(t3, warp, `restore-${thread.name}.txt`)).pid;
    if (thread !== b) continue;
    await openWarpTab(t3, warp);
    await openWarpTab(t3, warp, 'Meta+d');
    b.splitPid = (await focusedShell(t3, warp, 'restore-B-split.txt')).pid;
    await panesOnceSaved(chrome, warp, (panes) => panes.length === b.panes.length + 2);
    for (const keys of ['Meta+Shift+BracketLeft', 'Meta+1']) {
      await assertWarpFocused(t3);
      await t3.page.keyboard.press(keys);
      if ((await within(4000, async () => (await savedLayout(chrome, tabId))?.windows[0]?.activeTabIndex === 0)) !== null) break;
    }
    b.panes = await shownPanes(chrome, warp);
    const first = await whereTyped(t3, warp, 'restore-B-first.txt');
    if (first?.pid !== b.pid) throw new Error(`B's first tab didn't take the focus back: typing ran in ${first?.pid ?? 'nothing'}`);
  }
  const everyPane = threads.flatMap((thread) => thread.panes);
  await within(8000, async () => {
    const panes = layoutPanes(await savedLayout(chrome, tabId));
    return everyPane.every((pane) => panes.includes(pane));
  });
  const saved = await savedLayout(chrome, tabId);
  const savedB = saved?.groups?.[b.key];
  const kept = threads.filter((thread) => samePanes(windowPanes(saved?.groups?.[thread.key]), thread.panes));
  expect('the layout keeps all 10 threads', kept.length === threads.length && saved.activeGroup === a.key,
    `${kept.length} of ${threads.length} groups match, ${Object.keys(saved?.groups ?? {}).length} saved, shown ${nameOf(saved?.activeGroup)}. B ${tabTrees(savedB, true)}, active ${savedB?.activeTabIndex}`);

  // 1. A reload on A. A comes back right away, and every other thread on show with no wait
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid=warp-slot]').waitFor({ timeout: 30000 }).catch(() => {});
  const restored = await attachWarpFrame(t3, { prompt: false });
  await frameLocator(t3).focus();
  const adopted = await waitAdopted(restored, a.panes.length);
  const startWaits = await waitsOf(restored);
  const aBack = await whereTyped(t3, restored, 'restore-A2.txt');
  expect('a reload brings back the shown thread right away', adopted === a.panes.length && aBack?.pid === a.pid && startWaits === 0,
    `${adopted} of ${a.panes.length} shells taken over, typing ran in ${aBack?.pid ?? 'nothing'} (A's ${a.pid}), ${waitText(startWaits)}`);
  const back = [];
  for (const thread of threads.slice(1)) {
    const shownAt = Date.now();
    const panes = await showThreadTabs(chrome, t3, restored, thread.row);
    const typed = await whereTyped(t3, restored, `restore-${thread.name}2.txt`);
    back.push({ thread, panes, typed, ms: Date.now() - shownAt });
    if (thread !== b) continue;
    // 2. B's splits, active tab and focused pane
    const shownB = (await savedLayout(chrome, tabId))?.windows[0];
    await assertWarpFocused(t3);
    await t3.page.keyboard.press('Meta+Shift+BracketRight');
    await within(4000, async () => (await savedLayout(chrome, tabId))?.windows[0]?.activeTabIndex === 1);
    const second = await whereTyped(t3, restored, 'restore-B-second.txt');
    expect('a restored thread brings back its splits', tabTrees(shownB) === tabTrees(savedB) && tabTrees(savedB).includes('('),
      `saved ${tabTrees(savedB)}, restored ${tabTrees(shownB)}`);
    expect('a restored thread brings back its active tab and focused panes',
      shownB?.activeTabIndex === savedB?.activeTabIndex && typed?.pid === b.pid && second?.pid === b.splitPid,
      `active tab ${shownB?.activeTabIndex} (saved ${savedB?.activeTabIndex}), typing ran in ${typed?.pid ?? 'nothing'} (the first tab's ${b.pid}), then in the second tab in ${second?.pid ?? 'nothing'} (its focused split's ${b.splitPid}). Focus saved ${tabTrees(savedB, true)}, restored ${tabTrees(shownB, true)}`);
  }
  const endWaits = await waitsOf(restored);
  const showWaits = endWaits === null || startWaits === null ? null : endWaits - startWaits;
  const wrong = back.filter(({ thread, panes, typed }) => !samePanes(panes, thread.panes) || typed?.pid !== thread.pid);
  expect('all 10 threads come back on show with their shells', aBack?.pid === a.pid && wrong.length === 0,
    wrong.map(({ thread, panes, typed }) => `${thread.name} ${list(panes)} was ${list(thread.panes)}, typing ran in ${typed?.pid ?? 'nothing'} (was ${thread.pid})`).join('; ') ||
      `A and ${back.length} others, each shown in ${stats(back.map(({ ms }) => ms)).median} ms median (click to saved layout)`);
  expect('restored threads show without the new-thread wait', showWaits === 0,
    showWaits === null ? 'waits not recorded' : `${showWaits} waits over ${back.length} shows`);
  await sleep(3000);
  const full = await savedLayout(chrome, tabId);
  const layoutFile = path.join(T3_STATE_DIR, 'warp/layouts', `${tabId}.json`);
  const layoutSize = {
    json: JSON.stringify(full).length,
    file: fs.existsSync(layoutFile) ? fs.statSync(layoutFile).size : null,
    groups: Object.keys(full?.groups ?? {}).length,
    panes: layoutPanes(full).length,
  };
  console.log(`layout with ${layoutSize.groups} groups and ${layoutSize.panes} panes: ${layoutSize.file ?? layoutSize.json} bytes`);

  // 3. A page whose saved layout has groups for A and B only starts on C. Its panes get new ids,
  // so it takes no shell from the page above
  const renamed = (window) => JSON.parse(JSON.stringify(window).replace(/"uuid":"[0-9a-f]+"/g, () => `"uuid":"${crypto.randomBytes(16).toString('hex')}"`));
  const groupA = renamed(full.groups[a.key]);
  const groupB = renamed(full.groups[b.key]);
  const missingId = `bench-missing-${Date.now().toString(36)}`;
  const put = await fetch(`${T3_ORIGIN}/api/warp/layout/${missingId}`, {
    method: 'PUT',
    headers: { cookie: await t3Cookie(chrome), 'content-type': 'application/json' },
    body: JSON.stringify({ windows: [groupA], activeWindowIndex: 0, groups: { [a.key]: groupA, [b.key]: groupB }, activeGroup: a.key }),
  });
  if (!put.ok) throw new Error(`couldn't save the layout without C (${put.status})`);
  const other = await withWaits(chrome);
  await other.addInitScript((id) => {
    if (window.parent === window && !sessionStorage.getItem('warp:tab-id')) sessionStorage.setItem('warp:tab-id', id);
  }, missingId);
  const t3c = await openT3(chrome, '/', { page: other, init: recordThreadSwitches });
  const shelf = await openSettledShelf(other);
  await gotoRow(t3c, c.row);
  await showWarp(t3c);
  const warpC = await attachWarpFrame(t3c);
  await frameLocator(t3c).focus();
  const cWaits = await waitsOf(warpC);
  const typedC = await whereTyped(t3c, warpC, 'restore-missing.txt');
  let after = null;
  await within(10000, async () => {
    after = await savedLayout(chrome, missingId);
    return after?.activeGroup === c.key;
  });
  const panesC = windowPanes(after?.groups?.[c.key]);
  const others = [...windowPanes(groupA), ...windowPanes(groupB)];
  expect('a page that starts on a thread with no saved group gets no wait and keeps the other groups',
    cWaits === 0 && typedC?.thread === c.key && panesC.length === 1 && !others.includes(panesC[0]) &&
      samePanes(windowPanes(after?.groups?.[a.key]), windowPanes(groupA)) && samePanes(windowPanes(after?.groups?.[b.key]), windowPanes(groupB)),
    `${waitText(cWaits)}, typing ran in ${typedC ? `a shell of ${nameOf(typedC.thread)}` : 'nothing'}. Saved after: shown ${nameOf(after?.activeGroup)}, C ${list(panesC)}, A ${list(windowPanes(after?.groups?.[a.key]))} (put ${list(windowPanes(groupA))}), B ${list(windowPanes(after?.groups?.[b.key]))} (put ${list(windowPanes(groupB))})`);
  if (shelf) await other.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  await other.close();
  if (openedShelf && (await page.locator('[data-testid=sidebar-settled-shelf-toggle]').getAttribute('aria-expanded')) === 'true') {
    await page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  }
  await page.close();
  return { tabId, missingId, layoutSize, threads: threads.map(({ name, key, pid }) => ({ name, key, pid })), shows: back.map(({ thread, ms }) => ({ name: thread.name, ms })) };
}

/** The frame's PTY sockets for any of `panes`, with their index */
const paneSockets = async (warp, panes) =>
  (await snapshot(warp)).sockets.map((socket, i) => ({ ...socket, i })).filter((socket) => panes.includes(socket.pane));

/** How long after opening each socket the daemon handed it a running shell, or null for one it
 * didn't */
const adoptDelays = (sockets) =>
  sockets.map((socket) => {
    const adopt = socket.control.find((control) => control.kind.startsWith('adopt'));
    return adopt ? Math.round(adopt.t - socket.created) : null;
  });

/** The unload scenario's checks */
async function unloadChecks(chrome) {
  const t3 = await openT3(chrome, '/', { page: await withWaits(chrome), init: recordThreadSwitches });
  const { page } = t3;
  await assertFrames(page);
  const openedShelf = await openSettledShelf(page);
  const { threads, warp } = await visitWarpThreads(t3, (threads) => threads.length >= 10);
  if (threads.length < 10) throw new Error(`need 10 threads Warp runs on in the sidebar, found ${threads.length}`);
  threads.forEach((thread, i) => (thread.name = String.fromCharCode(65 + i)));
  const [a] = threads;
  const list = (panes) => `[${panes.map((pane) => pane.slice(0, 8)).join(', ')}]`;
  const tabId = await tabIdOf(warp);
  const memory = [];
  const sample = async (label) => {
    const bytes = (await snapshot(warp)).wasmBytes;
    memory.push({ label, mb: round(bytes / MB, 1) });
    return bytes;
  };
  await sample('10 threads visited');

  // An idle shell in each thread, ending on A
  for (const thread of [...threads].reverse()) {
    thread.panes = await showThreadTabs(chrome, t3, warp, thread.row);
    thread.pid = (await focusedShell(t3, warp, `unload-${thread.name}.txt`)).pid;
  }
  await sample('a shell typed in each thread');

  // 1. Five more threads keep A live, and the sixth unloads it
  for (const thread of threads.slice(1, 6)) await showThreadTabs(chrome, t3, warp, thread.row);
  const liveA = (await paneSockets(warp, a.panes)).filter((socket) => socket.closed === null);
  const unloadedAt = await pageNow(warp);
  await showThreadTabs(chrome, t3, warp, threads[6].row);
  const closedIn = await within(5000, async () => {
    const sockets = await paneSockets(warp, a.panes);
    return liveA.every((live) => sockets.find((socket) => socket.i === live.i).closed !== null);
  });
  expect('the seventh live thread unloads the one shown longest ago, closing its sockets',
    liveA.length === a.panes.length && closedIn !== null,
    `${liveA.length} of A's ${a.panes.length} sockets open with 6 threads live, ${closedIn === null ? 'not all closed 5 s after the seventh' : `all closed ${closedIn} ms after the seventh was shown`}`);
  let saved = null;
  await within(8000, async () => {
    saved = await savedLayout(chrome, tabId);
    return saved?.groups?.[a.key]?.unloaded === true;
  });
  const leased = (await leaseLists(warp)).flatMap((lease) => lease.sent).at(-1)?.panes ?? [];
  expect('the saved layout marks it unloaded and the lease still lists its panes',
    saved?.groups?.[a.key]?.unloaded === true && a.panes.every((pane) => leased.includes(pane)),
    `A's group ${saved?.groups?.[a.key]?.unloaded ? 'unloaded' : 'not marked unloaded'}, last lease list ${a.panes.every((pane) => leased.includes(pane)) ? 'has' : 'lacks'} ${list(a.panes)}`);
  // Past the host page's 20 s keepalive and the reconnect backoff
  await sleep(25000);
  const later = (await snapshot(warp)).sockets.filter((socket) => socket.created > unloadedAt);
  const reconnects = later.filter((socket) => socket.session !== null || a.panes.includes(socket.pane));
  expect('nothing reconnects, and the shell keeps running', reconnects.length === 0 && alive(a.pid),
    `${reconnects.length} sockets for A or with a session in the 25 s after, of ${later.length} opened. A's ${a.pid} ${alive(a.pid) ? 'alive' : 'gone'}`);

  // 2. Coming back takes over the same shell right away
  const backAt = await pageNow(warp);
  const panesA = await showThreadTabs(chrome, t3, warp, a.row);
  const backA = await focusedShell(t3, warp, 'unload-A2.txt');
  const restored = (await paneSockets(warp, a.panes)).filter((socket) => socket.created > backAt);
  const delays = adoptDelays(restored);
  expect('coming back finds the same shell with no 1.5 s wait',
    samePanes(panesA, a.panes) && backA.pid === a.pid && restored.length === a.panes.length && delays.every((ms) => ms !== null && ms < 1000),
    `A ${list(panesA)}, was ${list(a.panes)}, typing ran in ${backA.pid} (A's ${a.pid}), shells handed over ${delays.map((ms) => (ms === null ? 'never' : `${ms} ms`)).join(', ')} after connecting`);

  // 3. Three cycles through all 10, more than the limit each time
  const order = [...threads.slice(1), a];
  const cycles = [];
  const restores = [];
  for (let cycle = 1; cycle <= 3; cycle++) {
    for (const thread of order) {
      const shownAt = await pageNow(warp);
      await showThreadTabs(chrome, t3, warp, thread.row);
      // Sockets opened by the show, when the thread was unloaded
      const fresh = async () => (await paneSockets(warp, thread.panes)).filter((socket) => socket.created > shownAt);
      if ((await fresh()).length === 0) continue;
      await within(5000, async () => adoptDelays(await fresh()).every((ms) => ms !== null));
      restores.push(...adoptDelays(await fresh()));
    }
    cycles.push(await sample(`after cycle ${cycle}`));
  }
  const wrong = [];
  for (const thread of order) {
    const panes = await showThreadTabs(chrome, t3, warp, thread.row);
    const typed = await whereTyped(t3, warp, `unload-${thread.name}-end.txt`);
    if (!samePanes(panes, thread.panes) || typed?.pid !== thread.pid) {
      wrong.push(`${thread.name} ${list(panes)} was ${list(thread.panes)}, typing ran in ${typed?.pid ?? 'nothing'} (was ${thread.pid})`);
    }
  }
  const gone = threads.filter((thread) => !alive(thread.pid));
  const restoreStats = stats(restores.filter((ms) => ms !== null));
  expect("every thread keeps its shell through 3 cycles past the limit", wrong.length === 0 && gone.length === 0,
    wrong.join('; ') || `10 threads, ${gone.length ? `${gone.map((thread) => thread.name).join(', ')} gone` : 'all alive'}`);
  expect('restored threads get their shells with no 1.5 s wait', restores.length > 0 && restores.every((ms) => ms !== null && ms < 1000),
    `${restores.length} sockets restored, handed over ${restoreStats.median} ms median, ${restoreStats.max} ms max, ${restores.filter((ms) => ms === null).length} never`);
  await sample('after the last pass');

  const growth = cycles.slice(1).map((bytes, i) => round((bytes - cycles[i]) / MB, 1));
  const peak = Math.max(...memory.map((entry) => entry.mb));
  table(memory.map(({ label, mb }) => ({ when: label, 'wasm MB': mb })));
  console.log(`wasm memory peak ${peak} MB, growth per cycle ${growth.join(', ')} MB`);
  if (openedShelf && (await page.locator('[data-testid=sidebar-settled-shelf-toggle]').getAttribute('aria-expanded')) === 'true') {
    await page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  }
  await page.close();
  return { tabId, memory, peakMb: peak, growthPerCycleMb: growth, restoreMs: restoreStats, threads: threads.map(({ name, key, pid }) => ({ name, key, pid })) };
}

/** The threads the saved layout marks unloaded */
const unloadedIn = (layout, threads) => threads.filter((thread) => layout?.groups?.[thread.key]?.unloaded === true);

/** The unloadstate scenario's checks */
async function unloadStateChecks(chrome) {
  const cyclesWanted = Number(process.env.BENCH_CYCLES || 6);
  const t3 = await openT3(chrome, '/', { page: await withWaits(chrome), init: recordThreadSwitches });
  const { page } = t3;
  await assertFrames(page);
  const openedShelf = await openSettledShelf(page);
  const { threads, warp } = await visitWarpThreads(t3, (threads) => threads.length >= 10);
  if (threads.length < 10) throw new Error(`need 10 threads Warp runs on in the sidebar, found ${threads.length}`);
  threads.forEach((thread, i) => (thread.name = String.fromCharCode(65 + i)));
  const [a, b, c] = threads;
  const list = (panes) => `[${panes.map((pane) => pane.slice(0, 8)).join(', ')}]`;
  const names = (some) => some.map((thread) => thread.name).join(', ') || 'none';
  const tabId = await tabIdOf(warp);

  // An idle shell in each thread, ending on A. With BENCH_BLOCK_LINES, each also prints that many
  // lines first, so restores carry blocks
  const blockLines = Number(process.env.BENCH_BLOCK_LINES || 0);
  for (const thread of [...threads].reverse()) {
    thread.panes = await showThreadTabs(chrome, t3, warp, thread.row);
    if (blockLines) await runInFocusedPane(t3, warp, `seq 1 ${blockLines}`);
    thread.pid = (await focusedShell(t3, warp, `unloadstate-${thread.name}.txt`)).pid;
  }

  // B gets a second tab split in two, and stays on it with the new split focused
  await showThreadTabs(chrome, t3, warp, b.row);
  await openWarpTab(t3, warp);
  await openWarpTab(t3, warp, 'Meta+d');
  b.splitPid = (await focusedShell(t3, warp, 'unloadstate-B-split.txt')).pid;
  b.panes = await panesOnceSaved(chrome, warp, (panes) => panes.length === b.panes.length + 2);
  await sleep(2500);
  const savedB = (await savedLayout(chrome, tabId))?.windows[0];

  // C opens a second tab and closes it, inside the 60 s it can be reopened
  await showThreadTabs(chrome, t3, warp, c.row);
  await openWarpTab(t3, warp);
  const c2 = await focusedShell(t3, warp, 'unloadstate-C2.txt');
  const withC2 = await panesOnceSaved(chrome, warp, (panes) => panes.length === c.panes.length + 1);
  const c2Pane = withC2.find((pane) => !c.panes.includes(pane));
  const closedC = await pressForPanes(chrome, t3, warp, 'Meta+w');
  const closedAt = Date.now();

  // Six more threads unload A, B and C
  for (const thread of threads.slice(3, 9)) await showThreadTabs(chrome, t3, warp, thread.row);
  let saved = null;
  await within(8000, async () => {
    saved = await savedLayout(chrome, tabId);
    return unloadedIn(saved, [a, b, c]).length === 3;
  });
  const c2Ended = await within(10000, async () => !alive(c2.pid));
  const c2EndedAfter = Date.now() - closedAt;
  expect("six more threads unload B and C, and C's closed tab ends with it",
    unloadedIn(saved, [b, c]).length === 2 && c2Pane && samePanes(closedC, c.panes) && c2Ended !== null && c2EndedAfter < 50000,
    `unloaded ${names(unloadedIn(saved, threads))}. C ${list(withC2)}, closed ${list(closedC)}. The closed tab's shell ${c2.pid} ${c2Ended === null ? 'still running' : `ended by ${round(c2EndedAfter / 1000, 1)} s after the close`}`);

  // 1. B comes back typing at once, with its splits, active tab and focused pane
  const clickedAt = Date.now();
  await gotoRow(t3, b.row);
  await showWarp(t3);
  await frameLocator(t3).focus();
  const typedB = await whereTyped(t3, warp, 'unloadstate-B-back.txt');
  const typedMs = Date.now() - clickedAt;
  expect('typing works right after an unloaded thread comes back', typedB?.pid === b.splitPid && typedB?.thread === b.key,
    `typing ran in ${typedB?.pid ?? 'nothing'} (B's focused split ${b.splitPid}) on pane ${typedB ? (await snapshot(warp)).sockets[typedB.socket].pane?.slice(0, 8) : 'none'}, ${typedMs} ms from the click to the command's end`);
  await sleep(2500);
  const shownB = (await savedLayout(chrome, tabId))?.windows[0];
  await assertWarpFocused(t3);
  await t3.page.keyboard.press('Meta+Shift+BracketLeft');
  await within(4000, async () => (await savedLayout(chrome, tabId))?.windows[0]?.activeTabIndex === 0);
  const firstB = await whereTyped(t3, warp, 'unloadstate-B-first.txt');
  expect('an unloaded thread comes back with its splits, active tab and focused pane',
    tabTrees(shownB, true) === tabTrees(savedB, true) && tabTrees(savedB).includes('(') && shownB?.activeTabIndex === 1 && firstB?.pid === b.pid,
    `saved ${tabTrees(savedB, true)} on tab ${savedB?.activeTabIndex}, came back ${tabTrees(shownB, true)} on tab ${shownB?.activeTabIndex}. Its first tab ran typing in ${firstB?.pid ?? 'nothing'} (${b.pid})`);

  // 2. Reopen closed tab in C brings back nothing from before the unload
  const backC = await showThreadTabs(chrome, t3, warp, c.row);
  const reopenedC = await pressForPanes(chrome, t3, warp, 'Meta+Shift+t');
  const typedC = await whereTyped(t3, warp, 'unloadstate-C-back.txt');
  expect('reopen closed tab after an unload brings back nothing from before it',
    samePanes(backC, c.panes) && samePanes(reopenedC, c.panes) && !reopenedC.includes(c2Pane) && typedC?.pid === c.pid,
    `C ${list(backC)}, after reopen ${list(reopenedC)}, the closed tab was ${list([c2Pane ?? '?'])}. Typing ran in ${typedC?.pid ?? 'nothing'} (C's ${c.pid})`);

  // 3. A reload with threads unloaded brings every thread back on show
  for (const thread of threads.slice(3, 9)) await showThreadTabs(chrome, t3, warp, thread.row);
  await showThreadTabs(chrome, t3, warp, a.row);
  await sleep(2500);
  const beforeReload = unloadedIn(await savedLayout(chrome, tabId), threads);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid=warp-slot]').waitFor({ timeout: 30000 }).catch(() => {});
  const restored = await attachWarpFrame(t3, { prompt: false });
  await frameLocator(t3).focus();
  await waitAdopted(restored, a.panes.length);
  const wrong = [];
  for (const thread of threads) {
    const panes = thread === a ? await shownPanes(chrome, restored) : await showThreadTabs(chrome, t3, restored, thread.row);
    const typed = await whereTyped(t3, restored, `unloadstate-${thread.name}-reload.txt`);
    if (!samePanes(panes, thread.panes) || typed?.pid !== thread.pid) {
      wrong.push(`${thread.name} ${list(panes)} was ${list(thread.panes)}, typing ran in ${typed?.pid ?? 'nothing'} (was ${thread.pid})`);
    }
  }
  expect('a reload with threads unloaded brings every thread back on show', beforeReload.length >= 3 && wrong.length === 0,
    `${beforeReload.length} unloaded before the reload (${names(beforeReload)}). ${wrong.join('; ') || 'all 10 came back with their shells'}`);

  // 4. Wasm memory per cycle through the first `BENCH_CYCLE_THREADS` (10) threads, on the reloaded
  // page. With 6 or fewer, no thread unloads
  const cycled = threads.slice(0, Number(process.env.BENCH_CYCLE_THREADS || 10));
  const memory = [{ cycle: 0, mb: round((await snapshot(restored)).wasmBytes / MB, 1) }];
  for (let cycle = 1; cycle <= cyclesWanted; cycle++) {
    for (const thread of [...cycled.slice(1), a]) await showThreadTabs(chrome, t3, restored, thread.row);
    memory.push({ cycle, mb: round((await snapshot(restored)).wasmBytes / MB, 1) });
  }
  const growth = memory.slice(1).map((entry, i) => round(entry.mb - memory[i].mb, 1));
  table(memory.map(({ cycle, mb }, i) => ({ cycle, 'wasm MB': mb, 'growth MB': i ? growth[i - 1] : '' })));
  const lost = [];
  for (const thread of [...threads.slice(1), a]) {
    await showThreadTabs(chrome, t3, restored, thread.row);
    const typed = await whereTyped(t3, restored, `unloadstate-${thread.name}-end.txt`);
    if (typed?.pid !== thread.pid) lost.push(`${thread.name} ran typing in ${typed?.pid ?? 'nothing'} (was ${thread.pid})`);
  }
  expect(`every thread keeps its shell through ${cyclesWanted} more cycles through ${cycled.length} threads`, lost.length === 0,
    lost.join('; ') || `wasm ${memory[0].mb} MB to ${memory.at(-1).mb} MB, growth per cycle ${growth.join(', ')} MB`);

  if (openedShelf && (await page.locator('[data-testid=sidebar-settled-shelf-toggle]').getAttribute('aria-expanded')) === 'true') {
    await page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  }
  await page.close();
  return { tabId, memory, growthPerCycleMb: growth, typedMs, unloadedBeforeReload: beforeReload.map((thread) => thread.name) };
}

/** Records in Warp's frame, before the host page runs, each blocks request with its response
 * text, and the session the host page hands Warp at startup. Also restores the probe's watched
 * texts after a reload. For addInitScript. Like the probe it also runs in the frame's first, empty
 * document, whose window the host page may keep */
const recordBlockTraffic = () => {
  if (window.parent === window || window.__blockFetches) return;
  if (!location.pathname.startsWith('/api/warp/') && location.href !== 'about:blank') return;
  window.__benchWatch = JSON.parse(sessionStorage.getItem('bench:watch') ?? '[]');
  window.__blockFetches = [];
  window.__blockSaves = [];
  const nativeFetch = window.fetch;
  window.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes('/api/warp/blocks')) return nativeFetch(input, init);
    const record = { url, t: performance.now(), status: null, done: null, text: null };
    (init?.method === 'POST' ? window.__blockSaves : window.__blockFetches).push(record);
    try {
      const response = await nativeFetch(input, init);
      record.status = response.status;
      if (init?.method === 'POST') record.done = performance.now();
      else {
        response.clone().text().then(
          (text) => Object.assign(record, { text, done: performance.now() }),
          (error) => Object.assign(record, { error: String(error), done: performance.now() }),
        );
      }
      return response;
    } catch (error) {
      Object.assign(record, { error: String(error), done: performance.now() });
      throw error;
    }
  };
  let session;
  Object.defineProperty(window, 'warpPanelSession', {
    configurable: true,
    get: () => session,
    set(read) {
      session = () => {
        const text = read();
        window.__startupSession = { t: performance.now(), text };
        return text;
      };
    },
  });
};

/** How many times `text` occurs in `within` */
const occurrences = (within, text) => (within ? within.split(text).length - 1 : 0);

/** The blocks T3's server holds for `panes`, as JSON text */
async function storedBlocks(chrome, panes) {
  const response = await fetch(`${T3_ORIGIN}/api/warp/blocks?panes=${panes.join(',')}`, { headers: { cookie: await t3Cookie(chrome) } });
  return response.ok ? response.text() : null;
}

/** The blocks scenario's checks */
async function blocksChecks(chrome) {
  const start = await withWaits(chrome);
  await start.addInitScript(recordBlockTraffic);
  const t3 = await openT3(chrome, '/', { page: start, init: recordThreadSwitches });
  const { page } = t3;
  await assertFrames(page);
  const openedShelf = await openSettledShelf(page);
  const { threads, warp } = await visitWarpThreads(t3, (threads) => threads.length >= 10);
  if (threads.length < 10) throw new Error(`need 10 threads Warp runs on in the sidebar, found ${threads.length}`);
  threads.forEach((thread, i) => (thread.name = String.fromCharCode(65 + i)));
  const [a, b, held, late] = threads;
  const tabId = await tabIdOf(warp);
  // Output only the shell makes: the command builds it with arithmetic, so its text never matches.
  // The same length for every thread, as the probe needs
  const run = crypto.randomBytes(3).toString('hex');
  const marker = (name) => `blocks-${run}-${name}-42`;
  const printMarker = (name) => `seq 1 2000; echo blocks-${run}-${name}-$((40+2))`;
  for (const thread of threads) thread.marker = marker(thread.name);
  // A's output before the reload, and from a command that ends while A is unloaded
  const reloadMarker = marker('a');
  const lateMarker = marker('s');
  await warp.frame.evaluate((markers) => {
    window.__benchWatch = markers;
    sessionStorage.setItem('bench:watch', JSON.stringify(markers));
  }, [...threads.map((thread) => thread.marker), reloadMarker, lateMarker]);
  /** Where a thread's marker shows when Warp shows it again after `since`: in the blocks handed to
   * Warp, and in what its panes' shells replayed */
  const shownOutput = async (warp, thread, since, { startup = false, text = thread.marker } = {}) => {
    await within(5000, async () => adoptDelays(await paneSockets(warp, thread.panes)).some((ms) => ms !== null));
    await sleep(500);
    const { blocks, sockets } = await warp.frame.evaluate(
      ([since, key, startup]) => ({
        blocks: startup ? window.__startupSession?.text : window.__hookCalls.findLast((call) => call.t > since && call.key === key)?.blocks,
        sockets: window.__bench.sockets.filter((socket) => socket.created > since).map((socket) => ({ pane: socket.pane, watched: { ...socket.watched } })),
      }),
      [since, thread.key, startup],
    );
    const replayed = sockets
      .filter((socket) => thread.panes.includes(socket.pane))
      .reduce((sum, socket) => sum + (socket.watched[text] ?? 0), 0);
    return { inBlocks: occurrences(blocks, text), replayed };
  };
  const once = (shown) => `in the blocks ${shown.inBlocks} times, replayed ${shown.replayed} times`;

  // Output in every thread, ending on A. It's each shell's last command, which is what a replay of
  // the output since the latest prompt could repeat
  for (const thread of [...threads].reverse()) {
    thread.panes = await showThreadTabs(chrome, t3, warp, thread.row);
    thread.pid = (await focusedShell(t3, warp, `blocks-${thread.name}.txt`)).pid;
    await runInFocusedPane(t3, warp, printMarker(thread.name));
  }
  const savedA = await within(5000, async () => occurrences(await storedBlocks(chrome, a.panes), a.marker) === 1);
  const saves = await warp.frame.evaluate(() => window.__blockSaves.map(({ status }) => status));
  expect('finished blocks are saved on T3\'s server', savedA !== null && saves.length >= 20 && saves.every((status) => status === 204),
    `${saves.length} saves, ${saves.filter((status) => status === 204).length} answered 204. A's output stored ${savedA === null ? 'not within 5 s' : 'once'}`);

  // 1. A unloads after 6 other threads and comes back with its output once, on the same shell
  for (const thread of threads.slice(1, 7)) await showThreadTabs(chrome, t3, warp, thread.row);
  let saved = null;
  await within(8000, async () => {
    saved = await savedLayout(chrome, tabId);
    return saved?.groups?.[a.key]?.unloaded === true;
  });
  const backAt = await pageNow(warp);
  await showThreadTabs(chrome, t3, warp, a.row);
  const backA = await shownOutput(warp, a, backAt);
  const typedA = await whereTyped(t3, warp, 'blocks-A-back.txt');
  await t3.page.screenshot({ path: path.join(OUT_DIR, 'blocks-A-back.png') });
  await sleep(2500);
  const storedA = occurrences(await storedBlocks(chrome, a.panes), a.marker);
  expect('an unloaded thread comes back with its earlier output once, on the same shell',
    saved?.groups?.[a.key]?.unloaded === true && backA.inBlocks === 1 && backA.replayed === 0 && typedA?.pid === a.pid && storedA === 1,
    `A ${saved?.groups?.[a.key]?.unloaded ? 'unloaded' : 'not unloaded'}. Its output ${once(backA)}, still stored ${storedA} times. Typing ran in ${typedA?.pid ?? 'nothing'} (A's ${a.pid})`);

  // 2. A command that ends while A is unloaded shows once when A comes back, and once again after a
  // second unload. Nothing is typed in A in between: the daemon keeps the replay from the latest
  // prompt a page saw, so a new prompt would hide a block that shows twice
  const finishedFile = path.join(OUT_DIR, `blocks-finished-${run}.txt`);
  await startInFocusedPane(t3, warp, `sleep 40; echo blocks-${run}-s-$((40+2)); date +%s > ${finishedFile}`);
  for (const thread of threads.slice(1, 7)) await showThreadTabs(chrome, t3, warp, thread.row);
  await within(8000, async () => (await savedLayout(chrome, tabId))?.groups?.[a.key]?.unloaded === true);
  const unloadedBefore = (await savedLayout(chrome, tabId))?.groups?.[a.key]?.unloaded === true && !fs.existsSync(finishedFile);
  const finished = await within(60000, async () => fs.existsSync(finishedFile));
  await sleep(1000);
  const lateBack = [];
  for (let visit = 1; visit <= 3; visit++) {
    if (visit > 1) {
      for (const thread of threads.slice(1, 7)) await showThreadTabs(chrome, t3, warp, thread.row);
      await within(8000, async () => (await savedLayout(chrome, tabId))?.groups?.[a.key]?.unloaded === true);
    }
    const since = await pageNow(warp);
    await showThreadTabs(chrome, t3, warp, a.row);
    const shown = await shownOutput(warp, a, since, { text: lateMarker });
    await t3.page.screenshot({ path: path.join(OUT_DIR, `blocks-A-late-${visit}.png`) });
    // Up a few blocks, to see every copy Warp draws
    const box = await frameLocator(t3).boundingBox();
    await t3.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await t3.page.mouse.wheel(0, -500);
    await sleep(500);
    await t3.page.screenshot({ path: path.join(OUT_DIR, `blocks-A-late-${visit}-up.png`) });
    await t3.page.mouse.wheel(0, 2000);
    await frameLocator(t3).focus();
    // Time for Warp to save a block it read from the replay
    await sleep(3000);
    lateBack.push({ ...shown, stored: occurrences(await storedBlocks(chrome, a.panes), lateMarker) });
  }
  const typedLateA = await whereTyped(t3, warp, 'blocks-A-late.txt');
  const where = ({ inBlocks, replayed, stored }) => `${inBlocks} in the blocks, ${replayed} replayed, ${stored} stored after`;
  // Warp draws copies with one block id once, so these count what reaches it rather than what shows
  expect('a command that ends while its thread is unloaded comes back once on every return',
    unloadedBefore && finished !== null && lateBack.every((shown) => shown.inBlocks + shown.replayed === 1) && typedLateA?.pid === a.pid,
    `A ${unloadedBefore ? 'unloaded before the command ended' : 'not unloaded before the command ended'}${finished === null ? ', and the command never ended' : ''}. ${lateBack.map((shown, i) => `Return ${i + 1}: ${where(shown)}`).join('. ')}. Typing ran in ${typedLateA?.pid ?? 'nothing'} (A's ${a.pid})`);
  expect('the replay of a block that ended unseen is stored once, not again on every return',
    lateBack.every((shown) => shown.stored === 1),
    `stored ${lateBack.map((shown) => shown.stored).join(', ')} times after returns ${lateBack.map((_, i) => i + 1).join(', ')}`);

  // 3. A reload brings back A's output at once, and B's when it's shown
  await runInFocusedPane(t3, warp, printMarker('a'));
  await within(5000, async () => occurrences(await storedBlocks(chrome, a.panes), reloadMarker) === 1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid=warp-slot]').waitFor({ timeout: 30000 }).catch(() => {});
  const restored = await attachWarpFrame(t3, { prompt: false });
  await frameLocator(t3).focus();
  await waitAdopted(restored, a.panes.length);
  await recordHookCalls(restored);
  const startupA = await shownOutput(restored, a, 0, { startup: true, text: reloadMarker });
  const startup = await restored.frame.evaluate(() => ({
    fetched: window.__blockFetches[0] ? { t: window.__blockFetches[0].t, done: window.__blockFetches[0].done } : null,
    session: window.__startupSession?.t ?? null,
    compiled: window.__bench.marks.compileEnd ?? null,
  }));
  const typedReload = await whereTyped(t3, restored, 'blocks-A-reload.txt');
  expect('a reload brings back the current thread\'s output at once',
    startupA.inBlocks === 1 && startupA.replayed === 0 && startup.session !== null && startup.fetched?.done < startup.session && typedReload?.pid === a.pid,
    `A's output ${once(startupA)}. Blocks fetched in ${startup.fetched ? round(startup.fetched.done - startup.fetched.t) : '?'} ms, ${startup.fetched && startup.compiled ? `${round(startup.compiled - startup.fetched.done)} ms before the wasm compiled` : ''}, handed to Warp at startup. Typing ran in ${typedReload?.pid ?? 'nothing'} (A's ${a.pid})`);
  const showBAt = await pageNow(restored);
  await showThreadTabs(chrome, t3, restored, b.row);
  const backB = await shownOutput(restored, b, showBAt);
  const typedB = await whereTyped(t3, restored, 'blocks-B-reload.txt');
  expect('after a reload another thread\'s output comes back when it\'s shown',
    backB.inBlocks === 1 && backB.replayed === 0 && typedB?.pid === b.pid,
    `B's output ${once(backB)}. Typing ran in ${typedB?.pid ?? 'nothing'} (B's ${b.pid})`);

  // 4. While an unloaded thread's blocks load, typing and clicks reach no shell, Cmd+Alt+B still
  // reaches T3 and no modifier sticks. Warp takes clicks on its canvas, so a click whose target
  // is something else never reaches it
  const pattern = `${T3_ORIGIN}/api/warp/blocks?*`;
  const delay = (ms) => page.route(pattern, async (route) => {
    await sleep(ms);
    await route.continue().catch(() => {});
  });
  await delay(2000);
  await restored.frame.evaluate(() => {
    window.__pointerTargets = [];
    window.addEventListener('pointerdown', (e) => window.__pointerTargets.push({ t: performance.now(), target: e.target.tagName }), true);
  });
  const clickWarp = async () => {
    const box = await frameLocator(t3).boundingBox();
    await t3.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  };
  const heldAt = await pageNow(restored);
  await clickRow(t3, held.row);
  await within(3000, () => restored.frame.evaluate(([since, key]) => window.__threadMessages.some((m) => m.t > since && m.key === key), [heldAt, held.key]));
  await frameLocator(t3).focus();
  await assertWarpFocused(t3);
  await t3.page.keyboard.type(`echo $$ > ${OUT_DIR}/blocks-held-${run}.txt`);
  await t3.page.keyboard.press('Enter');
  await t3.page.keyboard.down('Shift');
  await t3.page.keyboard.down('Alt');
  await t3.page.keyboard.press('KeyX');
  await t3.page.keyboard.up('Alt');
  await t3.page.keyboard.up('Shift');
  await clickWarp();
  await t3.page.keyboard.press('Meta+Alt+b');
  const typedDone = await pageNow(restored);
  await sleep(800);
  const closed = !(await panelOpen(t3)) && !(await frameState(t3)).shown;
  await within(5000, () => restored.frame.evaluate(([since, key]) => window.__hookCalls.some((call) => call.t > since && call.key === key), [heldAt, held.key]));
  await page.unroute(pattern);
  await setPanelOpen(t3, true);
  if (!(await t3.page.locator('[data-testid=warp-slot]').isVisible())) await warpTab(t3).click();
  await frameLocator(t3).focus();
  await sleep(800);
  const heldKeys = await restored.frame.evaluate(([since, key, done]) => {
    const hook = window.__hookCalls.find((call) => call.t > since && call.key === key);
    const ran = window.__bench.sockets.filter((s) => s.hooks.some((h) => h.name === 'Preexec' && !h.inBand && h.t > since));
    return { hook: hook?.t ?? null, blocks: hook?.blocks ?? null, typedBeforeHook: hook ? done < hook.t : false, ran: ran.length };
  }, [heldAt, held.key, typedDone]);
  const heldFile = fs.existsSync(path.join(OUT_DIR, `blocks-held-${run}.txt`));
  const clickedAt = await pageNow(restored);
  await clickWarp();
  const clicks = await restored.frame.evaluate(
    ([since, done]) => ({
      held: window.__pointerTargets.filter((click) => click.t > since && click.t < done).map((click) => click.target),
      after: window.__pointerTargets.filter((click) => click.t > done).map((click) => click.target),
    }),
    [heldAt, clickedAt],
  );
  await frameLocator(t3).focus();
  const typedAfter = await whereTyped(t3, restored, 'blocks-held-after.txt');
  expect('typing while an unloaded thread\'s blocks load reaches no shell, and no modifier sticks',
    heldKeys.typedBeforeHook && heldKeys.ran === 0 && !heldFile && typedAfter?.pid === held.pid && occurrences(heldKeys.blocks, held.marker) === 1,
    `typed ${heldKeys.typedBeforeHook ? 'before' : 'after'} Warp was told, ${round(heldKeys.hook - heldAt)} ms after the click. Commands ran in ${heldKeys.ran} shells${heldFile ? ', and the typed one wrote its file' : ''}. Afterwards typing ran in ${typedAfter?.pid ?? 'nothing'} (${held.name}'s ${held.pid}), with its output ${occurrences(heldKeys.blocks, held.marker)} times in the blocks`);
  expect('clicks while an unloaded thread\'s blocks load don\'t reach Warp',
    heldKeys.typedBeforeHook && clicks.held.length === 1 && clicks.held[0] !== 'CANVAS' && clicks.after.at(-1) === 'CANVAS',
    `a click during the load went to ${clicks.held.join(', ') || 'nothing'}, one after it to ${clicks.after.join(', ') || 'nothing'}`);
  expect('a routed key reaches T3 while blocks load (Cmd+Alt+B closes the panel)', closed && heldKeys.typedBeforeHook,
    `panel ${closed ? 'closed' : 'stayed open'}, pressed ${heldKeys.typedBeforeHook ? 'before' : 'after'} Warp was told`);

  // 5. Blocks that take over 3 s are skipped, and typing works after
  await delay(5000);
  const lateAt = await pageNow(restored);
  await clickRow(t3, late.row);
  await within(8000, () => restored.frame.evaluate(([since, key]) => window.__hookCalls.some((call) => call.t > since && call.key === key), [lateAt, late.key]));
  await frameLocator(t3).focus();
  const typedLate = await whereTyped(t3, restored, 'blocks-late.txt');
  await sleep(2500);
  await page.unroute(pattern);
  const lateShow = await restored.frame.evaluate(([since, key]) => {
    const message = window.__threadMessages.find((m) => m.t > since && m.key === key);
    const calls = window.__hookCalls.filter((call) => call.t > since && call.key === key);
    return { waited: calls[0] && message ? calls[0].t - message.t : null, blocks: calls.map((call) => call.blocks), calls: calls.length };
  }, [lateAt, late.key]);
  expect('blocks that take over 3 s are skipped, and typing works after',
    lateShow.waited >= 2900 && lateShow.waited < 4000 && lateShow.calls === 1 && lateShow.blocks[0] === null && typedLate?.pid === late.pid,
    `Warp told ${round(lateShow.waited)} ms after the message, ${lateShow.calls} times, ${lateShow.blocks[0] === null ? 'without blocks' : 'with blocks'}. Typing ran in ${typedLate?.pid ?? 'nothing'} (${late.name}'s ${late.pid})`);

  // 6. Switch time to an unloaded thread, with blocks and with an empty answer. Showing the 10
  // threads in turn unloads each one before it comes round again
  const timeSwitches = async (cycles) => {
    const times = [];
    for (let cycle = 0; cycle < cycles; cycle++) {
      for (const thread of [...threads.slice(1), a]) {
        const since = await pageNow(restored);
        await clickRow(t3, thread.row);
        await within(5000, () => restored.frame.evaluate(([since, key]) => window.__hookCalls.some((call) => call.t > since && call.key === key), [since, thread.key]));
        await sleep(700);
        const time = await restored.frame.evaluate(([since, key]) => {
          const message = window.__threadMessages.find((m) => m.t > since && m.key === key);
          const hook = window.__hookCalls.find((call) => call.t > since && call.key === key);
          const frames = window.__bench.frameTimes.filter((t) => hook && t > hook.t);
          return message && hook && frames.length > 1
            ? { unloaded: hook.blocks !== null, fetch: hook.t - message.t, toFrame: frames[1] - message.t }
            : null;
        }, [since, thread.key]);
        if (time?.unloaded) times.push(time);
      }
    }
    return times;
  };
  const withBlocks = await timeSwitches(2);
  await page.route(pattern, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  const withoutBlocks = await timeSwitches(2);
  await page.unroute(pattern);
  const timeRow = (label, times) => ({ switches: label, count: times.length, ...Object.fromEntries(Object.entries(stats(times.map((time) => time.toFrame))).map(([k, v]) => [k, round(v)])), 'fetch median': round(stats(times.map((time) => time.fetch)).median) });
  console.log('switch to an unloaded thread, from the warp-thread message to the second frame, ms');
  table([timeRow('with blocks', withBlocks), timeRow('empty blocks', withoutBlocks)]);
  expect('switching to an unloaded thread with blocks stays quick', withBlocks.length >= 10 && stats(withBlocks.map((time) => time.toFrame)).median < 150,
    `${withBlocks.length} unloaded switches with blocks, ${round(stats(withBlocks.map((time) => time.toFrame)).median)} ms median, ${round(stats(withoutBlocks.map((time) => time.toFrame)).median)} ms with empty blocks`);

  if (openedShelf && (await page.locator('[data-testid=sidebar-settled-shelf-toggle]').getAttribute('aria-expanded')) === 'true') {
    await page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  }
  await page.close();
  return { tabId, lateBack, withBlocks, withoutBlocks, threads: threads.map(({ name, key, pid }) => ({ name, key, pid })) };
}

/** The blockreload scenario's checks */
async function blockReloadChecks(chrome) {
  const start = await withWaits(chrome);
  await start.addInitScript(recordBlockTraffic);
  const t3 = await openT3(chrome, '/', { page: start, init: recordThreadSwitches });
  const { page } = t3;
  await assertFrames(page);
  const openedShelf = await openSettledShelf(page);
  const { threads, warp } = await visitWarpThreads(t3, (threads) => threads.length >= 10);
  if (threads.length < 10) throw new Error(`need 10 threads Warp runs on in the sidebar, found ${threads.length}`);
  threads.forEach((thread, i) => (thread.name = String.fromCharCode(65 + i)));
  const [a] = threads;
  // E prints nothing, and its panes' stored blocks are moved aside before the reload
  const bare = threads[4];
  const others = threads.slice(1);
  const tabId = await tabIdOf(warp);
  const run = crypto.randomBytes(3).toString('hex');
  for (const thread of threads) thread.marker = `reload-${run}-${thread.name}-42`;
  await warp.frame.evaluate((markers) => {
    window.__benchWatch = markers;
    sessionStorage.setItem('bench:watch', JSON.stringify(markers));
  }, threads.map((thread) => thread.marker));
  const list = (panes) => `[${panes.map((pane) => pane.slice(0, 8)).join(', ')}]`;
  /** Where a thread's marker shows when Warp shows it after `since`: in the blocks handed to Warp,
   * and in what its panes' shells replayed. Also the blocks text itself */
  const shownOutput = async (warp, thread, since, { startup = false } = {}) => {
    await within(5000, async () => adoptDelays(await paneSockets(warp, thread.panes)).some((ms) => ms !== null));
    await sleep(500);
    const { blocks, sockets, hooked } = await warp.frame.evaluate(
      ([since, key, startup]) => {
        const call = window.__hookCalls.findLast((call) => call.t > since && call.key === key);
        return {
          blocks: startup ? window.__startupSession?.text : call?.blocks,
          hooked: startup || call !== undefined,
          sockets: window.__bench.sockets.filter((socket) => socket.created > since).map((socket) => ({ pane: socket.pane, watched: { ...socket.watched } })),
        };
      },
      [since, thread.key, startup],
    );
    const replayed = sockets
      .filter((socket) => thread.panes.includes(socket.pane))
      .reduce((sum, socket) => sum + (socket.watched[thread.marker] ?? 0), 0);
    return { inBlocks: occurrences(blocks, thread.marker), replayed, blocks: blocks ?? null, hooked };
  };
  const reloadOn = async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('[data-testid=warp-slot]').waitFor({ timeout: 30000 }).catch(() => {});
    const restored = await attachWarpFrame(t3, { prompt: false });
    await frameLocator(t3).focus();
    await waitAdopted(restored, a.panes.length);
    await recordHookCalls(restored);
    return restored;
  };
  /** Shows each of `others` in turn after a reload, with where its marker showed and where typing ran */
  const showOthers = async (restored, tag) => {
    const back = [];
    for (const thread of others) {
      const since = await pageNow(restored);
      const panes = await showThreadTabs(chrome, t3, restored, thread.row);
      const shown = await shownOutput(restored, thread, since);
      const typed = await whereTyped(t3, restored, `blockreload-${tag}-${thread.name}.txt`);
      back.push({ thread, panes, shown, typed });
    }
    return back;
  };

  // Output in every thread but E, ending on A
  for (const thread of [...threads].reverse()) {
    thread.panes = await showThreadTabs(chrome, t3, warp, thread.row);
    thread.pid = (await focusedShell(t3, warp, `blockreload-${thread.name}.txt`)).pid;
    if (thread !== bare) await runInFocusedPane(t3, warp, `seq 1 300; echo reload-${run}-${thread.name}-$((40+2))`);
  }
  const stored = await within(8000, async () => {
    const text = await storedBlocks(chrome, threads.flatMap((thread) => thread.panes));
    return threads.every((thread) => occurrences(text, thread.marker) === (thread === bare ? 0 : 1));
  });
  if (stored === null) throw new Error("every thread's output wasn't stored once within 8 s");
  await sleep(2500);
  const blocksDir = path.join(T3_STATE_DIR, 'warp/blocks');
  for (const pane of bare.panes) {
    const file = path.join(blocksDir, `${pane}.jsonl`);
    if (fs.existsSync(file)) fs.renameSync(file, path.join(OUT_DIR, `blockreload-${run}-${pane}.jsonl`));
  }
  const bareStored = await storedBlocks(chrome, bare.panes);
  if (bareStored !== '{}') throw new Error(`E's blocks are still stored after moving them aside: ${bareStored?.slice(0, 200)}`);

  // 1. A reload with output in every thread. A's comes back once at startup, every other thread's
  // once on show, and E, with no stored blocks, restores like the rest
  const restored = await reloadOn();
  const startupA = await shownOutput(restored, a, 0, { startup: true });
  const atStartup = others.filter((thread) => occurrences(startupA.blocks, thread.marker) > 0);
  const typedA = await whereTyped(t3, restored, 'blockreload-A-reload.txt');
  const back = await showOthers(restored, 'reload');
  const wrong = back.filter(({ thread, panes, shown, typed }) =>
    !samePanes(panes, thread.panes) || typed?.pid !== thread.pid || shown.replayed !== 0 || shown.inBlocks !== (thread === bare ? 0 : 1) || !shown.hooked);
  const describe = ({ thread, panes, shown, typed }) =>
    `${thread.name} ${list(panes)} was ${list(thread.panes)}, output in the blocks ${shown.inBlocks} times, replayed ${shown.replayed} times, typing ran in ${typed?.pid ?? 'nothing'} (was ${thread.pid})`;
  expect('a reload brings back each thread\'s output once: the current one at startup, the others on show',
    startupA.inBlocks === 1 && startupA.replayed === 0 && atStartup.length === 0 && typedA?.pid === a.pid && wrong.filter(({ thread }) => thread !== bare).length === 0,
    `A's output at startup in the blocks ${startupA.inBlocks} times, replayed ${startupA.replayed} times, typing ran in ${typedA?.pid ?? 'nothing'} (A's ${a.pid}). Other threads' output at startup: ${atStartup.map((thread) => thread.name).join(', ') || 'none'}. ` +
      (wrong.filter(({ thread }) => thread !== bare).map(describe).join('; ') || `${others.length - 1} others each once on show, with their shells`));
  const bareBack = back.find(({ thread }) => thread === bare);
  expect('a thread whose panes have no stored blocks restores normally',
    !wrong.includes(bareBack),
    `${describe(bareBack)}. Blocks handed to Warp: ${bareBack.shown.blocks === null ? 'none' : bareBack.shown.blocks.slice(0, 60)}`);

  // 2. The blocks GET answers 200 with an HTML page, like the SPA fallback of an older T3 process.
  // A reload on A still starts with A's tabs, every other thread comes back on show with its shells,
  // and the next save still lists every thread
  await showThreadTabs(chrome, t3, restored, a.row);
  await sleep(2500);
  const pattern = `${T3_ORIGIN}/api/warp/blocks?*`;
  const html = '<!doctype html><html><head><title>T3 Code</title></head><body><div id="root"></div></body></html>';
  await page.route(pattern, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: html }));
  const warnings = [];
  const onConsole = (message) => {
    if (message.text().includes("Warp's blocks weren't loaded")) warnings.push(message.text());
  };
  page.on('console', onConsole);
  const htmlAt = Date.now();
  const restoredHtml = await reloadOn();
  const startup = await restoredHtml.frame.evaluate(() => ({
    text: window.__startupSession?.text ?? null,
    fetched: window.__blockFetches.map(({ status, text }) => ({ status, html: text?.startsWith('<!doctype') ?? false })),
  }));
  const startedPanes = await panesOnceSaved(chrome, restoredHtml, (panes) => samePanes(panes, a.panes));
  const typedHtmlA = await whereTyped(t3, restoredHtml, 'blockreload-A-html.txt');
  const startBlocks = startup.text?.match(/"blocks":(.*)\}$/)?.[1] ?? null;
  expect('with the blocks answered as an HTML page, Warp still starts with the current thread\'s tabs',
    startup.fetched[0]?.html === true && startBlocks === '{}' && samePanes(startedPanes, a.panes) && typedHtmlA?.pid === a.pid,
    `startup fetch ${startup.fetched[0] ? `answered ${startup.fetched[0].status}${startup.fetched[0].html ? ' with HTML' : ''}` : 'not made'}, Warp got blocks ${startBlocks ?? '?'}. Shown ${list(startedPanes)} (A's ${list(a.panes)}), typing ran in ${typedHtmlA?.pid ?? 'nothing'} (A's ${a.pid})`);
  const backHtml = await showOthers(restoredHtml, 'html');
  const wrongHtml = backHtml.filter(({ thread, panes, typed, shown }) => !samePanes(panes, thread.panes) || typed?.pid !== thread.pid || !shown.hooked || shown.blocks !== null);
  const htmlFetches = await restoredHtml.frame.evaluate(() => window.__blockFetches.filter(({ text }) => text?.startsWith('<!doctype')).length);
  expect('with the blocks answered as an HTML page, every other thread comes back on show with its shells',
    wrongHtml.length === 0,
    wrongHtml.map(({ thread, panes, typed, shown }) => `${thread.name} ${list(panes)} was ${list(thread.panes)}, typing ran in ${typed?.pid ?? 'nothing'} (was ${thread.pid}), ${shown.hooked ? `handed blocks ${shown.blocks === null ? 'none' : 'some'}` : 'Warp never told'}`).join('; ') ||
      `${backHtml.length} threads with the same panes and shells, shown without blocks. ${htmlFetches} fetches answered with HTML, ${warnings.length} warnings in the console`);
  await sleep(3000);
  const savedHtml = await savedLayout(chrome, tabId);
  const keptHtml = threads.filter((thread) => samePanes(windowPanes(savedHtml?.groups?.[thread.key]), thread.panes));
  const savedSince = savedHtml ? fs.statSync(path.join(T3_STATE_DIR, 'warp/layouts', `${tabId}.json`)).mtimeMs > htmlAt : false;
  expect('with the blocks answered as an HTML page, the next save still lists every thread',
    savedSince && keptHtml.length === threads.length,
    `${savedSince ? 'saved after the reload' : 'not saved after the reload'}, ${keptHtml.length} of ${threads.length} groups with their panes, ${Object.keys(savedHtml?.groups ?? {}).length} groups saved`);
  page.off('console', onConsole);
  await page.unroute(pattern);

  if (openedShelf && (await page.locator('[data-testid=sidebar-settled-shelf-toggle]').getAttribute('aria-expanded')) === 'true') {
    await page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  }
  await page.close();
  return {
    tabId,
    bare: bare.name,
    threads: threads.map(({ name, key, pid }) => ({ name, key, pid })),
    reload: back.map(({ thread, shown }) => ({ name: thread.name, inBlocks: shown.inBlocks, replayed: shown.replayed })),
    htmlFetches,
  };
}

/** A blank background page that counts the host page's new-thread waits (recordWaits) */
async function withWaits(chrome) {
  const page = await openBackgroundPage(chrome, chrome.browser.contexts()[0]);
  await page.addInitScript(recordWaits);
  return page;
}

/** Opens a pane's PTY socket from Node, as the host page would, and returns it with its shell's
 * pid once the shell answers */
async function openNodePane(cookie, pane) {
  const ws = new WebSocket(ptyUrl({ shell: 'zsh', num_rows: 40, num_cols: 120, pane }), { headers: { cookie, origin: T3_ORIGIN } });
  let output = '';
  await new Promise((resolve, reject) => {
    ws.on('message', (data, isBinary) => {
      if (isBinary) output += data.toString();
      else if (data.toString().includes('"session"')) resolve();
    });
    ws.on('unexpected-response', (_req, res) => reject(new Error(`the PTY route answered ${res.statusCode}`)));
    ws.on('error', reject);
  });
  ws.send(Buffer.from("printf 'pid-%s-pid\\n' $$\r"), { binary: true });
  if ((await within(30000, async () => /pid-\d+-pid/.test(output))) === null) throw new Error('a shell opened from Node never answered');
  return { ws, pid: Number(/pid-(\d+)-pid/.exec(output)[1]) };
}

/** Opens a lease from Node and sends it `panes`. `closed` gets the close code and time */
async function openNodeLease(cookie, panes) {
  const ws = new WebSocket(new URL('/api/warp/lease', T3_ORIGIN.replace(/^http/, 'ws')), { headers: { cookie, origin: T3_ORIGIN } });
  const lease = { ws, closed: null, sentAt: null };
  ws.on('close', (code) => (lease.closed = { code, t: Date.now() }));
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('unexpected-response', (_req, res) => reject(new Error(`the lease route answered ${res.statusCode}`)));
    ws.on('error', reject);
  });
  ws.send(JSON.stringify({ panes }));
  lease.sentAt = Date.now();
  return lease;
}

/** Notes when each pid ends, until stopped */
function watchExits(pids) {
  const exits = new Map();
  const timer = setInterval(() => {
    for (const pid of pids) if (!exits.has(pid) && !alive(pid)) exits.set(pid, Date.now());
  }, 250);
  return { exits, stop: () => clearInterval(timer) };
}

/** Leases from Node: one that answers pings, one that stops reading as a client gone without
 * closing would, and a shell no lease lists */
async function deadLeaseChecks(cookie) {
  const timeout = DETACH_TIMEOUT_MS / 1000;
  const shells = {};
  for (const name of ['live', 'dead', 'none']) {
    const pane = crypto.randomBytes(16).toString('hex');
    shells[name] = { pane, ...(await openNodePane(cookie, pane)) };
  }
  const live = await openNodeLease(cookie, [shells.live.pane]);
  const dead = await openNodeLease(cookie, [shells.dead.pane]);
  await sleep(500);
  for (const shell of Object.values(shells)) shell.ws.close();
  const detachedAt = Date.now();
  // No pong goes back from here on
  dead.ws._socket.pause();
  const watch = watchExits(Object.values(shells).map((shell) => shell.pid));
  const exitAfter = (shell, from) => (watch.exits.has(shell.pid) ? round((watch.exits.get(shell.pid) - from) / 1000) : null);
  await sleep(Math.max(0, dead.sentAt + DETACH_TIMEOUT_MS + 90000 - Date.now()));
  const none = exitAfter(shells.none, detachedAt);
  expect('a shell no lease lists ends after the timeout', none !== null && none >= timeout - 2 && none <= timeout + 10,
    none === null ? `shell ${shells.none.pid} still running` : `ended ${none} s after it detached, timeout ${timeout} s`);
  const deadExit = exitAfter(shells.dead, dead.sentAt);
  expect('a lease that stops answering pings closes after 60 s, and its shell then gets the timeout',
    deadExit !== null && deadExit >= 60 + timeout - 5 && deadExit <= 60 + timeout + 20,
    deadExit === null ? `shell ${shells.dead.pid} still running ${round((Date.now() - dead.sentAt) / 1000)} s after the lease's last byte` : `shell ended ${deadExit} s after the lease's last byte, expected about ${60 + timeout} s`);
  const liveAlive = alive(shells.live.pid);
  expect('a lease that answers pings keeps its shell', liveAlive && live.closed === null,
    `shell ${shells.live.pid} ${liveAlive ? 'alive' : 'gone'} and the lease ${live.closed ? `closed with ${live.closed.code}` : 'open'} ${round((Date.now() - live.sentAt) / 1000)} s after its only message`);
  // What the frozen lease was sent meanwhile
  dead.ws._socket.resume();
  await within(5000, async () => dead.closed !== null);
  // Closing the answering lease starts its shell's timeout
  live.ws.close();
  const closedAt = Date.now();
  await within(DETACH_TIMEOUT_MS + 15000, async () => watch.exits.has(shells.live.pid));
  watch.stop();
  const liveExit = exitAfter(shells.live, closedAt);
  expect("closing a lease starts its shells' timeout", liveExit !== null && liveExit >= timeout - 2 && liveExit <= timeout + 10,
    liveExit === null ? `shell ${shells.live.pid} still running` : `ended ${liveExit} s after the lease closed`);
  return { none, deadExit, liveExit, deadClose: dead.closed?.code ?? null };
}

/** The leaseclient scenario's checks: Node leases while a page sits frozen, then paused */
async function leaseClientChecks(chrome) {
  const t3 = await openT3(chrome, '/', { init: recordThreadSwitches });
  const { page } = t3;
  await assertFrames(page);
  const openedShelf = await openSettledShelf(page);
  const { threads, warp } = await visitWarpThreads(t3, (threads) => threads.length >= 3);
  if (threads.length < 3) throw new Error('need 3 threads Warp runs on in the sidebar');
  const [a, b, c] = threads;
  for (const [thread, name] of [[c, 'C'], [b, 'B'], [a, 'A']]) {
    thread.panes = await showThreadTabs(chrome, t3, warp, thread.row);
    thread.pid = (await focusedShell(t3, warp, `leaseclient-${name}.txt`)).pid;
  }
  const tabId = await tabIdOf(warp);
  const everyPane = [a, b, c].flatMap((thread) => thread.panes);
  await within(8000, async () => {
    const panes = layoutPanes(await savedLayout(chrome, tabId));
    return everyPane.every((pane) => panes.includes(pane));
  });
  // After a reload B and C have no socket, only the lease
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid=warp-slot]').waitFor({ timeout: 30000 }).catch(() => {});
  const restored = await attachWarpFrame(t3, { prompt: false });
  await frameLocator(t3).focus();
  if ((await waitAdopted(restored, a.panes.length)) < a.panes.length) throw new Error("the reload didn't take over A's shell");
  await within(10000, async () => (await leaseLists(restored)).some((lease) => lease.open && lease.sent.length));
  const nodeChecks = deadLeaseChecks(await t3Cookie(chrome));

  // The page sits paused in the debugger past T3's 60 s of silence plus the detach timeout. It
  // stands in for a frozen tab: the bench Chrome runs with renderer backgrounding off, so
  // Page.setWebLifecycleState doesn't freeze it, and a pause stops every script just the same
  const holdMs = 60000 + DETACH_TIMEOUT_MS + 15000;
  let paused = false;
  t3.cdp.on('Debugger.paused', () => (paused = true));
  const leasesBefore = await leaseLists(restored);
  // A timer in Warp's frame, whose longest gap shows how long no script ran there
  await restored.frame.evaluate(() => {
    window.__ticks = [Date.now()];
    window.__tickTimer = setInterval(() => window.__ticks.push(Date.now()), 1000);
  });
  await t3.cdp.send('Debugger.enable');
  await t3.cdp.send('Debugger.pause');
  const heldAt = Date.now();
  await sleep(holdMs);
  const kept = [b, c].filter((thread) => alive(thread.pid)).length;
  await t3.cdp.send('Debugger.resume').catch(() => {});
  await t3.cdp.send('Debugger.disable').catch(() => {});
  await sleep(2000);
  const longestGap = await restored.frame.evaluate(() => {
    clearInterval(window.__tickTimer);
    const ticks = [...window.__ticks, Date.now()];
    return Math.max(...ticks.slice(1).map((t, i) => t - ticks[i]));
  });
  const held = paused && longestGap >= holdMs * 0.9;
  const leasesAfter = await leaseLists(restored);
  const leaseKept = leasesAfter.length === leasesBefore.length && leasesAfter.at(-1)?.closed === null;
  expect("a page paused in the debugger keeps its threads' shells", held && kept === 2 && leaseKept,
    `${held ? 'paused' : 'not paused'}, no script ran in Warp's frame for ${round(longestGap / 1000)} s, ${kept} of 2 hidden threads' shells alive ${round((Date.now() - heldAt) / 1000)} s on, the lease ${leaseKept ? 'stayed open' : `closed (${leasesAfter.length - leasesBefore.length} new)`}`);
  const node = await nodeChecks;
  const panesB = await showThreadTabs(chrome, t3, restored, b.row);
  const bBack = await whereTyped(t3, restored, 'leaseclient-B2.txt');
  expect('afterwards a thread comes back on show with its shell', samePanes(panesB, b.panes) && bBack?.pid === b.pid,
    `B ${panesB.map((pane) => pane.slice(0, 8)).join(', ')}, typing ran in ${bBack?.pid ?? 'nothing'} (B's ${b.pid})`);
  if (openedShelf && (await page.locator('[data-testid=sidebar-settled-shelf-toggle]').getAttribute('aria-expanded')) === 'true') {
    await page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  }
  await page.close();
  return { node, threads: [a, b, c].map(({ key, pid }) => ({ key, pid })) };
}

/** The bootfocus scenario's tries, in a fresh page started on the first thread */
async function bootFocusChecks(chrome) {
  const tries = Number(process.env.BENCH_TRIES || 10);
  const setup = await openT3(chrome, '/', { init: recordThreadSwitches });
  await assertFrames(setup.page);
  const openedShelf = await openSettledShelf(setup.page);
  const { threads } = await visitWarpThreads(setup, (threads) => threads.length >= tries + 1);
  await setup.page.close();
  if (threads.length < 2) throw new Error('need 2 threads Warp runs on in the sidebar');

  const t3 = await openT3(chrome, '/', { init: recordThreadSwitches });
  await openSettledShelf(t3.page);
  const [home] = threads;
  await gotoRow(t3, home.row);
  await showWarp(t3);
  const warp = await attachWarpFrame(t3);
  await recordHookCalls(warp);
  await frameLocator(t3).focus();
  const homeShell = await focusedShell(t3, warp, 'bootfocus-home.txt');
  // The shells need a config that prints while they start
  await runInFocusedPane(t3, warp, `print -r -- $ZDOTDIR > ${OUT_DIR}/bootfocus-zdotdir.txt`);
  const zdotdir = shellOutput('bootfocus-zdotdir.txt');
  const zshrc = zdotdir && fs.existsSync(path.join(zdotdir, '.zshrc')) ? fs.readFileSync(path.join(zdotdir, '.zshrc'), 'utf8') : '';
  if (!/sleep/.test(zshrc) || !/echo|print/.test(zshrc)) {
    throw new Error(`the PTY daemon's shells start with ZDOTDIR ${zdotdir || '(unset)'}, whose .zshrc doesn't sleep and print`);
  }
  const seen = await warp.frame.evaluate(() => window.__threadMessages.map((message) => message.key));
  const unknown = threads.filter((thread) => !seen.includes(thread.key)).slice(0, tries);
  const hookFor = (since, key) =>
    within(3000, () => warp.frame.evaluate(([since, key]) => window.__hookCalls.some((call) => call.t > since && call.key === key), [since, key]));

  const results = [];
  for (const [i, thread] of unknown.entries()) {
    // How long to stay on the new thread once Warp shows it
    const stayMs = [0, 50, 150][i % 3];
    const since = await pageNow(warp);
    await clickRow(t3, thread.row);
    await hookFor(since, thread.key);
    await sleep(stayMs);
    const left = await pageNow(warp);
    await clickRow(t3, home.row);
    await hookFor(left, home.key);
    // The passed thread's shell prints, then bootstraps
    await within(10000, () =>
      warp.frame.evaluate(([since, key]) => window.__bench.sockets.some((s) => s.created > since && s.thread === key && s.hooks.some((h) => h.name === 'Bootstrapped')), [since, thread.key]));
    await sleep(1000);
    const timing = await warp.frame.evaluate(([since, left, key, home]) => {
      const socket = window.__bench.sockets.find((s) => s.created > since && s.thread === key);
      const shown = window.__hookCalls.find((call) => call.t > since && call.key === key)?.t;
      const back = window.__hookCalls.find((call) => call.t > left && call.key === home)?.t;
      const hook = (name) => socket?.hooks.find((h) => h.name === name)?.t - back;
      return { initShell: hook('InitShell'), bootstrapped: hook('Bootstrapped'), shownFor: back - shown };
    }, [since, left, thread.key, home.key]);
    await frameLocator(t3).focus();
    const typed = await warp.frame.evaluate(() => performance.now());
    await t3.page.keyboard.type(`echo $$ > ${OUT_DIR}/bootfocus-${i}.txt`);
    await sleep(300);
    const ranAfter = (since) =>
      warp.frame.evaluate(async (since) => {
        const started = performance.now();
        while (performance.now() - started < 4000) {
          const index = window.__bench.sockets.findIndex((s) => s.hooks.some((h) => h.name === 'Preexec' && !h.inBand && h.t > since));
          if (index >= 0) return { index, thread: window.__bench.sockets[index].thread };
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return null;
      }, since);
    await t3.page.keyboard.press('Enter');
    let ran = await ranAfter(typed);
    // Warp sometimes drops an Enter pressed soon after typing, with no thread switch at all. A
    // second one tells that apart from keys that went to another pane
    let enters = 1;
    if (!ran) {
      enters = 2;
      await t3.page.keyboard.press('Enter');
      ran = await ranAfter(typed);
    }
    let where = 'nowhere';
    if (ran?.thread === home.key) where = 'shown thread';
    else if (ran?.thread === thread.key) where = 'passed thread';
    else if (ran) where = ran.thread;
    if (ran) await warp.frame.evaluate(([i, t]) => window.__bench.waitHook(i, 'Precmd', t, 10000), [ran.index, typed]).catch(() => {});
    const pid = ran ? Number(shellOutput(`bootfocus-${i}.txt`)) : null;
    results.push({ stayMs, ...timing, where, pid, enters });
    console.log(`try ${i + 1}: stayed ${stayMs} ms, shown ${round(timing.shownFor)} ms, its shell started bootstrapping ${round(timing.initShell)} ms and finished ${round(timing.bootstrapped)} ms after Warp went back. Typing ran in the ${where}${pid ? ` (shell ${pid})` : ''}${enters > 1 ? ' after a second Enter' : ''}`);
    // Clears whatever was left in the shown pane's input
    if (!ran) await t3.page.keyboard.press('Control+c');
  }
  const ok = results.filter((r) => r.where === 'shown thread' && r.pid === homeShell.pid).length;
  const leftEarly = results.filter((r) => r.bootstrapped > 0).length;
  expect('typing after passing a starting thread reaches the shown thread\'s shell',
    results.length === tries && ok === tries,
    `${ok} of ${results.length} reached it (shell ${homeShell.pid}), ${results.filter((r) => r.enters > 1 && r.where === 'shown thread').length} of those after a second Enter, ${results.filter((r) => r.where === 'passed thread').length} the passed thread, ${results.filter((r) => r.where === 'nowhere').length} nowhere. Warp left before the passed shell bootstrapped in ${leftEarly}`);
  if (openedShelf) await t3.page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  await t3.page.close();
  return { home: homeShell.pid, results };
}

const [name] = process.argv.slice(2);
if (!scenarios[name]) {
  console.error(`usage: node bench/surface.mjs <${Object.keys(scenarios).join('|')}>`);
  process.exit(2);
}
const chrome = await connectChrome();
let failed = false;
try {
  await checkT3(chrome);
  // Another page on the origin would write T3's own keys during the page check, or share the
  // surface's iframe state
  for (const page of chrome.browser.contexts()[0].pages()) if (page.url().startsWith(T3_ORIGIN)) await page.close();
  const result = await scenarios[name]({ chrome });
  save(`surface-${name}`, { scenario: `surface-${name}`, chrome: chrome.version, result, checks });
  failed = checks.some((check) => !check.ok);
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await chrome.browser.close().catch(() => {});
}
process.exit(failed ? 1 : 0);
