// Functional checks for the Warp surface in the T3 dev server.
// Each prints PASS or FAIL lines and exits non-zero if one fails. Usage:
//   node bench/surface.mjs <check>
// The dev server must run with T3CODE_WARP_BUNDLE_DIR and T3CODE_PANELWARP_DIR set, and the bench
// Chrome must hold a session on BENCH_T3_ORIGIN (see t3.mjs)
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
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
  daemonPid,
  openOtherBrowser,
  openT3,
  ptyUrl,
  t3Cookie,
  t3Dispatch,
  t3Rpc,
  t3ServerPid,
} from './t3.mjs';

const FLOOD = path.join(REPO, 'bench/flood.py');
// `node --watch` restarts T3's server when this changes
const SERVER_ENTRY = path.join(REPO, 't3code/apps/server/src/bin.ts');
// What the dev server set T3CODE_WARP_DETACH_TIMEOUT_MS to, for the lease scenario
const DETACH_TIMEOUT_MS = Number(process.env.BENCH_DETACH_TIMEOUT_MS || 60000);
// The links scenario's SSH part runs only with a host, so a normal run never connects anywhere
const SSH_HOST = process.env.BENCH_SSH_HOST || null;
const SSH_DIR = process.env.BENCH_SSH_DIR || '/tmp/t3-ssh-links';
if (!/^\/[\w./-]+$/.test(SSH_DIR)) throw new Error(`BENCH_SSH_DIR must be a plain absolute path: ${SSH_DIR}`);
// An ssh config file that names BENCH_SSH_HOST, such as one for a throwaway sshd on loopback
const SSH_CONFIG = process.env.BENCH_SSH_CONFIG || null;
if (SSH_CONFIG && !/^\/[\w./-]+$/.test(SSH_CONFIG)) throw new Error(`BENCH_SSH_CONFIG must be a plain absolute path: ${SSH_CONFIG}`);
/** ssh's arguments for BENCH_SSH_HOST, before any command */
const SSH_TARGET = SSH_CONFIG ? ['-F', SSH_CONFIG, SSH_HOST] : [SSH_HOST];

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
/** Where the shell in Warp writes `name`. Removes an earlier run's copy, so a write that never
 * happened fails instead of reading old output */
const shellFile = (name) => {
  const file = path.join(OUT_DIR, name);
  fs.rmSync(file, { force: true });
  return file;
};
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
 * Returns which. T3 focuses the composer when a thread opens, and the launcher leaves its keys to a
 * text field then, so it clicks the launcher's Warp row instead of pressing W */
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
    // Same check as the launcher's surfaceShortcutTargetsTypingContext
    const typing = await t3.page.evaluate(
      () => document.activeElement?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') != null,
    );
    if (typing) {
      await launcher.locator('button').filter({ hasText: /^Warp/ }).click();
      via = 'launcher row';
    } else {
      await t3.page.keyboard.press('w');
      via = 'launcher';
    }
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
      // The shell prints a prompt before Warp's bootstrap has run, and Warp moves the cursor
      // when the bootstrap ends, so keys typed at that first prompt land out of order
      const usablePrompt = (s) => {
        const bootstrapped = s.hooks.findIndex((h) => h.name === 'Bootstrapped');
        return bootstrapped < 0 ? null : s.hooks.slice(bootstrapped + 1).find((h) => h.name === 'Precmd' && !h.inBand);
      };
      for (;;) {
        const socket = window.__bench.sockets.findIndex((s, i) => i >= from && usablePrompt(s));
        if (socket >= 0) return { socket, ms: usablePrompt(window.__bench.sockets[socket]).t - pressed };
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

/** Waits for two of Warp's animation frames, so it has drawn what the last key changed. Throws
 * after 2 s without them, as when the display sleeps or the frame is hidden */
const nextFrames = (warp) =>
  warp.frame.evaluate(
    () =>
      new Promise((resolve, reject) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
        setTimeout(() => reject(new Error("Warp's frame gets no animation frames. Wake the display and run again")), 2000);
      }),
  );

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
  // Hook names only, per socket, so a stuck command shows what Warp's shells did meanwhile
  const seen = await warp.frame.evaluate(
    (typed) =>
      window.__bench.sockets
        .map((s, i) => [i, s.hooks.filter((h) => h.t > typed).map((h) => `${h.name}${h.inBand ? ' (in-band)' : ''} +${Math.round(h.t - typed)}ms`)])
        .filter(([, hooks]) => hooks.length)
        .map(([i, hooks]) => `socket ${i}: ${hooks.join(', ')}`)
        .join('; '),
    typed,
  );
  const shot = path.join(OUT_DIR, `did-not-run-${Date.now()}.png`);
  await t3.page.screenshot({ path: shot }).catch(() => {});
  throw new Error(`Warp did not run: ${command}. Hooks since typing it: ${seen || 'none'}. Screenshot ${shot}`);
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
  await runInFocusedPane(t3, warp, `echo $$ > ${shellFile(name)}`);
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
  // The row id is `<environment>:<thread id>`, and some thread ids hold colons too
  const threadPath = `/${row.slice(row.indexOf(':') + 1)}`;
  const locator = t3.page.locator(`${THREAD_ROW}[data-sidebar-row="${row}"]`);
  const opened = (timeout) =>
    t3.page
      .waitForURL((url) => decodeURIComponent(url.pathname).endsWith(threadPath), { timeout })
      .then(() => true, () => false);
  // What the page saw of the click, for the log when it opens nothing
  const watchClick = () =>
    locator.evaluate((element) => {
      window.__benchRowClick = { element, events: [] };
      for (const type of ['pointerdown', 'pointerup', 'click']) {
        document.addEventListener(type, (event) => {
          const watched = window.__benchRowClick;
          if (watched?.element !== element) return;
          watched.events.push(`${type} ${element.contains(event.target) ? 'on the row' : `on ${event.target.tagName}`}, row ${element.isConnected ? 'attached' : 'detached'}`);
        }, { capture: true, once: true });
      }
    });
  const clickSeen = () =>
    t3.page.evaluate(() => {
      const { element, events } = window.__benchRowClick;
      return `${events.join('; ') || 'no pointer events'}, row now ${element.isConnected ? 'attached' : 'detached'}`;
    });
  await watchClick();
  await locator.click();
  // T3's sidebar drops presses on a row for 500 ms after something other than the user moved it
  // (t3code/apps/web/src/components/Sidebar.shiftGuard.ts), like a thread the bench just created
  // over RPC, so it clicks again once that has passed
  if (!(await opened(2000))) {
    console.log(`  the click on row ${row} opened nothing (${await clickSeen()}), clicking again`);
    await watchClick();
    await locator.click();
    if (!(await opened(10000))) console.log(`  the second click on row ${row} opened nothing either (${await clickSeen()})`);
  }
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
    threads.push({ row, key, cwd, url: t3.page.url() });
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

/** A thread whose workspace folder exists and holds a package.json and a subfolder, preferring one
 * in this checkout. Read from the dev server's database, so sidebar order doesn't matter */
async function workspaceThread() {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(T3_STATE_DIR, 'statev2.sqlite'), { readOnly: true });
  let rows;
  try {
    rows = db
      .prepare(
        `select t.thread_id as threadId, t.payload_json as payload, p.workspace_root as root
         from orchestration_v2_projection_threads t join projection_projects p on p.project_id = t.project_id
         where t.deleted_at is null and t.archived_at is null and p.deleted_at is null
         order by t.updated_at desc`,
      )
      .all();
  } finally {
    db.close();
  }
  const usable = rows
    .map(({ threadId, payload, root }) => ({ threadId, cwd: JSON.parse(payload).worktreePath ?? root }))
    .filter(({ cwd }) => cwd && fs.existsSync(path.join(cwd, 'package.json')) && subfolderOf(cwd));
  const thread = usable.find(({ cwd }) => real(cwd).startsWith(`${real(REPO)}/`)) ?? usable[0];
  if (!thread) throw new Error('no thread whose workspace folder holds a package.json and a subfolder');
  const environmentId = fs.readFileSync(path.join(T3_STATE_DIR, 'environment-id'), 'utf8').trim();
  return { ...thread, route: `/${environmentId}/${encodeURIComponent(thread.threadId)}` };
}

/** The first subfolder that holds a file, for the folder and Reveal in Explorer links */
const subfolderOf = (dir) =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .find((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules' && fileIn(path.join(dir, entry.name)))?.name;
const fileIn = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).find((entry) => entry.isFile() && !/\s/.test(entry.name))?.name;
  } catch {
    return undefined;
  }
};

/** What the server's resolve-paths should answer for one candidate (WarpFiles.ts) */
function expectedResolve(cwd, candidate) {
  if (!candidate) return null;
  const expanded = candidate === '~' || candidate.startsWith('~/') ? path.join(os.homedir(), candidate.slice(1)) : candidate;
  const absolutePath = path.resolve(cwd, expanded);
  try {
    return { absolutePath, isDir: fs.statSync(absolutePath).isDirectory() };
  } catch {
    return null;
  }
}

/** Records, in Warp's frame, every resolve-paths call with its answer and every file Warp opens or
 * reveals */
const recordFileLinks = (warp) =>
  warp.frame.evaluate(() => {
    if (window.__links) return;
    const links = (window.__links = { resolves: [], opens: [], reveals: [] });
    const resolve = window.warpPanelResolvePaths;
    window.warpPanelResolvePaths = async (cwd, json) => {
      const entry = { cwd, candidates: JSON.parse(json), t: performance.now() };
      links.resolves.push(entry);
      try {
        const answer = await resolve(cwd, json);
        entry.result = JSON.parse(answer);
        return answer;
      } catch (error) {
        entry.error = String(error);
        throw error;
      }
    };
    const open = window.warpPanelOpenFile;
    window.warpPanelOpenFile = (...args) => {
      links.opens.push(args);
      return open(...args);
    };
    // Paths in a Warpified SSH session's output go to the remote hooks, marked `remote`
    const resolveRemote = window.warpPanelResolveRemotePaths;
    window.warpPanelResolveRemotePaths = async (remote, cwd, json) => {
      const entry = { remote: JSON.parse(remote), cwd, candidates: JSON.parse(json), t: performance.now() };
      links.resolves.push(entry);
      try {
        const answer = await resolveRemote(remote, cwd, json);
        entry.result = JSON.parse(answer);
        return answer;
      } catch (error) {
        entry.error = String(error);
        throw error;
      }
    };
    const reveal = window.warpPanelRevealFile;
    window.warpPanelRevealFile = (...args) => {
      links.reveals.push(args);
      return reveal(...args);
    };
  });
const fileLinks = (warp) => warp.frame.evaluate(() => window.__links);

/** The right panel's tabs and what the file surface shows: the editor (contenteditable) or the
 * read-only view, the line a link revealed, and the folder view */
const fileSurfaceState = (t3) =>
  t3.page.evaluate(() => {
    const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
    const tabs = [...document.querySelectorAll('[data-right-panel-tab-list] [data-active-tab]')];
    const views = [...document.querySelectorAll('diffs-container')].filter((el) => visible(el) && el.shadowRoot);
    const frame = document.querySelector('[data-testid=warp-frame]');
    return {
      tabs: tabs.map((tab) => tab.innerText.trim()),
      active: tabs.find((tab) => tab.getAttribute('data-active-tab') === 'true')?.innerText.trim() ?? null,
      crumbs: [...document.querySelectorAll('[data-file-crumb]')].filter(visible).map((crumb) => crumb.innerText.trim()),
      current: [...document.querySelectorAll('[data-current-file-crumb=true]')].find(visible)?.innerText.trim() ?? null,
      views: views.length,
      lines: views.reduce((n, el) => n + el.shadowRoot.querySelectorAll('[data-line]').length, 0),
      editable: views.some((el) => el.shadowRoot.querySelector('[contenteditable=true]')),
      revealed: [
        ...new Set(
          views.flatMap((el) =>
            [...el.shadowRoot.querySelectorAll('[data-file-link-reveal][data-line]')].map((line) => Number(line.getAttribute('data-line'))),
          ),
        ),
      ],
      explorer: [...document.querySelectorAll('[data-file-browser-panel]')].filter(visible).length,
      warpShown: Boolean(frame) && getComputedStyle(frame).visibility === 'visible' && frame.getBoundingClientRect().left > -1000,
    };
  });

const scenarios = {
  /** The host page alone at /api/warp/ reaches a prompt, writes only `warp:` keys, and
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

  /** W, keys, menus, hiding and surface switches on the real surface in the dev T3 page. Needs two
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

  /** Reload Warp and a page reload bring back the tabs with their shells, two browser tabs keep
   * separate layouts, a duplicated tab starts fresh, and "Restore Warp tabs" brings back a closed
   * tab's shells */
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

  /** A setting or keybinding changed in Warp lands in T3's settings files within a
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

  /** Warp tabs per thread: two threads in one folder each show
   * only their own tab and keep its shell, new panes carry their thread, and a thread in another
   * folder gets a tab there. Measures switch time between live threads, memory with 1 to 10 live
   * threads, and T3's main thread while a hidden thread floods. Needs two threads in one folder
   * and one in another in the sidebar, and 10 threads Warp runs on for the whole memory series.
   * Every thread it visits shows Warp from then on */
  async threads({ chrome }) {
    return threadsChecks(chrome);
  },

  /** New threads wait 300 ms: clicking through new
   * threads starts a shell only for the last, a new thread gets its tab in its folder once the
   * wait ends, keys typed during the wait reach no shell, and a routed key still reaches T3. Needs
   * 9 threads Warp runs on in the sidebar. Every thread it visits shows Warp from then on */
  async waits({ chrome }) {
    return waitsChecks(chrome);
  },

  /** Reopen closed tab brings back only the shown thread's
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

  /** The layout keeps every thread's tabs, and the page's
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

  /** What `lease` leaves out: a reload on A brings back 10 threads on show with their
   * shells and no new-thread wait, a thread with two tabs and a split comes back with its splits,
   * its active tab and its focused pane, and a page that starts on a thread its saved layout has no
   * group for gets no wait either and keeps the other groups. Reports the layout's size. Needs 10
   * threads Warp runs on in the sidebar */
  async restore({ chrome }) {
    return restoreChecks(chrome);
  },

  /** A seventh live thread unloads the one shown longest ago.
   * Its sockets close, nothing reconnects, and the host page sees it unloaded and still leases its
   * panes. Coming back takes over the same shell with no 1.5 s wait. Three cycles through 10
   * threads keep every thread's shell, and report wasm memory as threads unload and come back.
   * Needs 10 threads Warp runs on in the sidebar. Takes about 5 minutes */
  async unload({ chrome }) {
    return unloadChecks(chrome);
  },

  /** What `unload` leaves out: typing right after an unloaded thread comes back, its splits,
   * active tab and focused pane, reopen closed tab after an unload, a reload with threads unloaded,
   * and wasm memory over `BENCH_CYCLES` (6) cycles through 10 threads. Needs 10 threads Warp runs
   * on in the sidebar */
  async unloadstate({ chrome }) {
    return unloadStateChecks(chrome);
  },

  /** Keys typed right after a switch, before Warp draws it, go to the new tab's shell and none to
   * the old one's editor: after a tab switch (Cmd+1 and Cmd+2), after a switch to a live or an
   * unloaded thread, and after Cmd+Shift+[ and ] in a thread restored with a split tab. Each
   * command is typed into Warp's canvas from inside its frame a few microtasks after the switch,
   * and Enter follows 300 ms later. A kind whose rounds mostly came after Warp drew the switch fails as
   * inconclusive. Needs 10 threads Warp runs on in the sidebar. Rounds per kind: BENCH_ROUNDS (10
   * tab switches, 8 live threads, 8 split tab switches; always 4 unloaded threads) */
  async fastkeys({ chrome }) {
    return fastKeysChecks(chrome);
  },

  /** Earlier output comes back with an unloaded thread and after a reload, once, on the
   * same shell. While an unloaded thread's blocks load, typing reaches no shell, a routed key
   * still reaches T3 and no modifier sticks. Blocks that take over 3 s are skipped. Prints the
   * switch time to an unloaded thread with and without blocks. Needs 10 threads Warp runs on */
  async blocks({ chrome }) {
    return blocksChecks(chrome);
  },

  /** What `blocks` leaves out: a reload with output in every thread brings each back once,
   * the current one at startup and the others on show, and a thread with no stored blocks restores
   * like the rest. Then the blocks GET answers 200 with an HTML page: Warp still starts with the
   * current thread's tabs, every other thread comes back on show with its shells, and the next
   * save lists every thread. Moves one thread's stored blocks into BENCH_OUT_DIR. Needs 10 threads
   * Warp runs on */
  async blockreload({ chrome }) {
    return blockReloadChecks(chrome);
  },

  /** A dead client's lease ends: a lease that stops answering T3's pings closes after
   * 60 s and its shells then get the detach timeout, while a lease that answers keeps its shell and
   * a closed one starts the timeout. A page paused in the debugger, standing in for a frozen tab,
   * keeps its threads' shells, since the browser answers pings. Needs the dev server started with
   * T3CODE_WARP_DETACH_TIMEOUT_MS at BENCH_DETACH_TIMEOUT_MS (60000), and 3 threads Warp runs on.
   * Takes about 5 minutes */
  async leaseclient({ chrome }) {
    return leaseClientChecks(chrome);
  },

  /** Archive and delete in one page: the shown thread keeps its
   * dead tabs, starts no shell, keeps Cmd+T and drops its undo entries, and comes back after an
   * unarchive with one fresh tab. A tab split after the archive keeps only its new pane. A hidden
   * thread's set is deleted, and comes back fresh. A deleted thread's shells and blocks go. Other
   * threads keep their shells. Creates its own threads and deletes them at the end. Needs one
   * thread Warp runs on in the sidebar, whose project the new threads go in */
  async archive({ chrome }) {
    return withBenchThreads(chrome, (made) => archiveChecks(chrome, made));
  },

  /** A thread unloaded in one browser tab and live in another is archived. Its shells die
   * in both and its blocks are gone. Needs 6 threads Warp runs on in the sidebar */
  async archivetabs({ chrome }) {
    return withBenchThreads(chrome, (made) => archiveTabsChecks(chrome, made));
  },

  /** A page's sockets are down while its shown thread is archived. Once they're back, the
   * pane gets the exit from the daemon's replay of ended sessions, and nothing retries against a
   * 404. Needs one thread Warp runs on in the sidebar */
  async archiveoffline({ chrome }) {
    return withBenchThreads(chrome, (made) => archiveOfflineChecks(chrome, made));
  },

  /** Archive with a Warp bundle from before archive support and the new daemon: an archived thread's
   * panes still get the exit and close as before, and the last tab is replaced by a new shell.
   * Needs one thread Warp runs on in the sidebar */
  async archiveold({ chrome }) {
    return withBenchThreads(chrome, (made) => archiveOldChecks(chrome, made));
  },

  /** A program that prints on SIGHUP in a shown thread. Archived, its last output reaches
   * the pane before "thread_closed" and the banner: a zsh trap, and a child program with a SIGHUP
   * handler. A zsh trap waiting on a long foreground `sleep` can't run before the SIGKILL 2 s
   * later, which the bench reports too. Needs one thread Warp runs on in the sidebar */
  async archivehup({ chrome }) {
    return withBenchThreads(chrome, (made) => archiveHupChecks(chrome, made));
  },

  /** Drafts: a draft shown in Warp is listed and kept, and its shells close when it's
   * discarded and the undo ends, after a reload during the undo, or when its project is removed.
   * Undo, sending it, another browser tab and a duplicated tab close nothing they shouldn't.
   * Creates two projects with a thread each and removes them at the end. Sends one draft, which
   * starts an agent turn */
  async drafts({ chrome }) {
    return withDraftProjects(chrome, (made) => draftsChecks(chrome, made));
  },

  /** What `drafts` leaves out. A tab duplicated with window.open, which copies its
   * sessionStorage, posts one warp-thread-shown for its first thread, and "Reload Warp" on the
   * same thread posts one more. A draft with text discarded from its row during Warp's 300 ms
   * new-thread wait, at a few offsets into it: whether Warp still shows it, when its shell closes
   * after that, and that no shell of it is left. Creates a project with a thread and removes them */
  async draftshown({ chrome }) {
    return withDraftProjects(chrome, (made) => draftShownChecks(chrome, made));
  },

  /** A hidden thread's OSC 9 notification shows, as a browser notification while Warp
   * isn't focused and a toast while it is, and a click on either opens that thread in T3 with Warp
   * shown and the notified pane focused. A click on the shown thread's notification only focuses
   * its pane. After an archive a click does nothing, and after an unload it opens the thread with
   * the same shell. Browser notifications are clicked with a synthetic click event, since CDP can't
   * reach the system's. Creates its own threads and deletes them at the end. Needs one thread Warp
   * runs on in the sidebar */
  async notify({ chrome }) {
    return withBenchThreads(chrome, (made) => notifyChecks(chrome, made));
  },

  /** Cmd+click on a path in Warp's output opens it in T3's file surface: a workspace file editable
   * at its line, by relative and absolute path, a file outside the workspace read-only, a folder in
   * the folder view. A path that doesn't exist never resolves, a plain click opens nothing, and
   * "Reveal in Explorer" opens the containing folder. With BENCH_SSH_HOST, the same in an
   * `ssh <host>` session (sshLinksSteps). Runs on a thread whose workspace has a package.json, and
   * closes the panel's other tabs */
  async links({ chrome }) {
    const thread = await workspaceThread();
    const t3 = await openT3(chrome, thread.route);
    try {
      return await linksChecks(t3, thread);
    } finally {
      await t3.page.close().catch(() => {});
    }
  },

  /** Warp's "Open settings file" and "Open keybindings file" buttons open the files in T3's file
   * surface, editable. An edit autosaves and reaches Warp, a change from Warp shows in a clean
   * buffer, a change on disk behind an edit is a conflict, and TOML that doesn't parse isn't
   * saved. Writes the settings files back as they were at the end, which resets every open Warp
   * on that T3 */
  async 'settings-file'({ chrome }) {
    const dir = path.join(T3_STATE_DIR, 'warp/settings');
    const names = ['settings.toml', 'keybindings.yaml', 'entries.json'];
    const backup = path.join(OUT_DIR, 'settings-file-backup');
    fs.mkdirSync(backup, { recursive: true });
    const saved = new Map();
    for (const name of names) {
      const file = path.join(dir, name);
      saved.set(name, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
      if (fs.existsSync(file)) fs.copyFileSync(file, path.join(backup, name));
    }
    // Only the header, so the run's edits land in a file with no other settings and Warp starts at
    // its default zoom
    const original = saved.get('settings.toml');
    if (original !== null) {
      const header = original.split('\n').filter((line, i, lines) => lines.slice(0, i + 1).every((l) => l.startsWith('#')));
      fs.writeFileSync(path.join(dir, 'settings.toml'), `${header.join('\n')}\n`);
    }
    const thread = await workspaceThread();
    const t3 = await openT3(chrome, thread.route);
    try {
      return await settingsFileChecks(t3, dir);
    } finally {
      await t3.page.close().catch(() => {});
      // Files the run made go aside, as there were none
      for (const [name, text] of saved) {
        const file = path.join(dir, name);
        if (text !== null) fs.writeFileSync(file, text);
        else if (fs.existsSync(file)) fs.renameSync(file, path.join(backup, `${name}.run-${Date.now()}`));
      }
    }
  },

  /** A shell in the surface keeps running while T3's server restarts, and its pane
   * reconnects to it. Prints when to restart the server, then waits for it. Restart only the server
   * (`touch t3code/apps/server/src/bin.ts`, which node --watch picks up): a restart of all of
   * `vp run dev` restarts Vite too, whose client then reloads the page, which `layout` covers */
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
    await runCommand(warp, await paneSocket(), `echo $$ > ${shellFile('surface-shell-1.txt')}`, { guard: () => assertWarpFocused(t3) });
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
    await runCommand(warp, reconnected, `echo $$ > ${shellFile('surface-shell-2.txt')}`, { guard: () => assertWarpFocused(t3) });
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

/** Prints `text` on many lines in the focused pane, so most rows of the output hold it */
async function printPath(t3, warp, text) {
  await frameLocator(t3).focus();
  await runInFocusedPane(t3, warp, `for i in {1..60}; do echo "${text}"; done`);
  await sleep(500);
}

/** Moves the mouse down the output until a resolve-paths answer for the word under it satisfies
 * `found`. Each row starts with the path, so the mouse stays near the left edge. Returns the point,
 * or null after `limit` hovers */
async function hoverUntil(t3, warp, found, { limit = Infinity } = {}) {
  const box = await frameLocator(t3).boundingBox();
  let hovers = 0;
  for (const x of [box.x + 28, box.x + 22, box.x + 36]) {
    for (let y = box.y + box.height * 0.2; y < box.y + box.height - 130 && hovers < limit; y += 7, hovers++) {
      const before = (await fileLinks(warp)).resolves.length;
      await t3.page.mouse.move(x, y);
      // Warp asks again only when the word under the mouse changes. A slow answer is waited for,
      // so the point is the one it was asked for
      const answer = await warp.frame.evaluate(async (before) => {
        const started = performance.now();
        const asked = () => window.__links.resolves.slice(before).at(-1);
        while (!asked() && performance.now() - started < 400) await new Promise((resolve) => setTimeout(resolve, 30));
        while (asked() && !asked().result && !asked().error && performance.now() - started < 4000) {
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        return asked() ?? null;
      }, before);
      if (answer?.result && found(answer)) {
        // Warp underlines once the answer is in
        await sleep(300);
        return { x, y };
      }
    }
  }
  return null;
}

/** Cmd+click, the way a person does it: Meta held through the click */
async function cmdClick(t3, { x, y }) {
  await t3.page.keyboard.down('Meta');
  await t3.page.mouse.move(x, y);
  await sleep(150);
  await t3.page.mouse.click(x, y);
  await t3.page.keyboard.up('Meta');
}

/** The links scenario's checks */
async function linksChecks(t3, { cwd }) {
  const { page } = t3;
  const shot = (name) => {
    const file = path.join(OUT_DIR, `links-${name}.png`);
    shots.push(file);
    return page.screenshot({ path: file });
  };
  const shots = [];
  await showWarp(t3);
  // File tabs a run before left
  if ((await fileSurfaceState(t3)).tabs.length > 1) await warpTabMenu(t3, 'close-others');
  const warp = await attachWarpFrame(t3);
  await frameLocator(t3).focus();
  const frameFolder = await frameCwd(warp);
  if (real(frameFolder) !== real(cwd)) throw new Error(`Warp opened in ${frameFolder}, not the thread's ${cwd}`);
  // Room for an absolute path on one row. A run cut short leaves it maximized
  const maximize = page.locator('[aria-label="Maximize panel"]');
  if (await maximize.isVisible()) await maximize.click();
  await sleep(800);
  await recordFileLinks(warp);
  await warp.frame.evaluate(() => {
    window.__benchDoc = Math.random();
  });
  const doc = await warp.frame.evaluate(() => window.__benchDoc);

  const packageJson = path.join(cwd, 'package.json');
  const folder = subfolderOf(cwd);
  const targets = [
    { name: 'workspace', text: 'package.json:3', abs: packageJson, line: 3, tab: 'package.json', kind: 'editor', label: 'a workspace path' },
    { name: 'absolute', text: `${packageJson}:7`, abs: packageJson, line: 7, tab: 'package.json', kind: 'editor', label: 'an absolute path' },
    { name: 'outside', text: '/etc/hosts', abs: '/etc/hosts', tab: 'hosts', kind: 'read-only', label: 'a file outside the workspace' },
    { name: 'folder', text: folder, abs: path.join(cwd, folder), tab: folder, kind: 'folder', label: 'a folder' },
  ];
  const results = {};
  for (const target of targets) {
    console.log(`link: ${target.text}`);
    await printPath(t3, warp, target.text);
    const point = await hoverUntil(t3, warp, (answer) => answer.result.some((r) => r?.absolutePath === target.abs));
    if (!point) {
      await shot(`hover-${target.name}-failed`);
      expect(`hovering ${target.name} path resolves it`, false, `${target.text} never resolved to ${target.abs}`);
      continue;
    }
    await shot(`hover-${target.name}`);
    const opensBefore = (await fileLinks(warp)).opens.length;
    if (target.name === 'workspace') {
      // A plain click only shows the tooltip
      const tabsBefore = (await fileSurfaceState(t3)).tabs;
      await page.mouse.click(point.x, point.y);
      await sleep(1500);
      const after = await fileSurfaceState(t3);
      const opened = (await fileLinks(warp)).opens.length - opensBefore;
      expect('a plain click on a link opens nothing', opened === 0 && after.tabs.join() === tabsBefore.join() && after.warpShown,
        `${opened} opens, tabs ${after.tabs.join(', ')}, Warp shown ${after.warpShown}`);
    }
    await cmdClick(t3, point);
    const ready = (state) =>
      state.active === target.tab &&
      (target.kind === 'folder'
        ? state.explorer > 0 && state.views === 0
        : state.lines > 0 && (target.kind !== 'editor' || (state.editable && state.revealed.includes(target.line))));
    const took = await within(10000, async () => ready(await fileSurfaceState(t3)));
    // The read-only view could still turn into the editor
    if (target.kind === 'read-only') await sleep(1000);
    const state = await fileSurfaceState(t3);
    const open = (await fileLinks(warp)).opens.slice(opensBefore);
    const sent = open.at(-1) ?? [];
    const sentOk = open.length === 1 && sent[0] === target.abs && (sent[1] ?? null) === (target.line ?? null);
    const shows = {
      editor: state.editable && state.revealed.includes(target.line),
      'read-only': state.lines > 0 && !state.editable,
      folder: state.explorer > 0 && state.views === 0,
    }[target.kind];
    expect(`Cmd+click on ${target.label} opens it ${target.kind === 'folder' ? 'in the folder view' : target.kind === 'editor' ? `editable at line ${target.line}` : 'read-only'}`,
      took !== null && sentOk && state.active === target.tab && shows,
      `${target.text}: Warp sent ${JSON.stringify(open)}, tab "${state.active}", crumbs ${state.crumbs.join('/')}, ${state.views} file views, editable ${state.editable}, line ${state.revealed.join(',') || 'none'} revealed, folder view ${state.explorer > 0}${took === null ? ', not ready in 10 s' : `, after ${took} ms`}`);
    results[target.name] = { point, took, open, state };
    await shot(`open-${target.name}`);
    // Back to Warp, which kept running
    await warpTab(t3).click();
    await sleep(700);
    const back = await frameState(t3);
    expect(`the panel switches back to Warp after the ${target.name} link`, back.shown && back.doc === doc,
      `shown ${back.shown}, same page ${back.doc === doc}`);
    await frameLocator(t3).focus();
  }

  // A path that doesn't exist never resolves, and Cmd+click on it opens nothing
  let missing = 'no-such-bench-file.txt';
  for (let i = 2; fs.existsSync(path.join(cwd, missing)); i++) missing = `no-such-bench-file-${i}.txt`;
  await printPath(t3, warp, `${missing}:4`);
  const missingFrom = (await fileLinks(warp)).resolves.length;
  const asked = await hoverUntil(t3, warp, (answer) => answer.candidates.includes(missing), { limit: 60 });
  await hoverUntil(t3, warp, () => false, { limit: 20 });
  const missingAnswers = (await fileLinks(warp)).resolves.slice(missingFrom).filter((e) => e.result);
  const missingResolved = missingAnswers.some((e) => e.candidates.some((c, i) => c.includes(missing) && e.result[i] !== null));
  const tabsBeforeMissing = (await fileSurfaceState(t3)).tabs;
  const opensBeforeMissing = (await fileLinks(warp)).opens.length;
  if (asked) {
    await cmdClick(t3, asked);
    await sleep(1500);
    // A click on the output selects its block, so typing goes back to the input by a click there
    await page.keyboard.press('Escape');
    const box = await frameLocator(t3).boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height - 35);
    await sleep(300);
  }
  const afterMissing = await fileSurfaceState(t3);
  const missingOpens = (await fileLinks(warp)).opens.length - opensBeforeMissing;
  expect('a path that doesn\'t exist never resolves, and Cmd+click on it opens nothing',
    asked !== null && !missingResolved && missingOpens === 0 && afterMissing.tabs.join() === tabsBeforeMissing.join(),
    `asked about it ${asked ? 'yes' : 'never'}, ${missingAnswers.length} answers, resolved ${missingResolved}, ${missingOpens} opens, tabs ${afterMissing.tabs.join(', ')}`);

  // Every answer lists each candidate in order: what the file system says about it
  const { resolves } = await fileLinks(warp);
  const answered = resolves.filter((e) => e.result && !e.remote);
  const wrong = [];
  for (const entry of answered) {
    if (entry.result.length !== entry.candidates.length) wrong.push(`${entry.result.length} answers for ${entry.candidates.length}`);
    entry.candidates.forEach((candidate, i) => {
      const want = expectedResolve(entry.cwd, candidate);
      const got = entry.result[i];
      const same = want === null ? got === null : got?.absolutePath === want.absolutePath && got?.isDir === want.isDir;
      if (!same) wrong.push(`${JSON.stringify(candidate)}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
    });
  }
  const candidates = answered.reduce((n, e) => n + e.candidates.length, 0);
  const otherCwd = answered.filter((e) => real(e.cwd) !== real(cwd)).length;
  expect('resolve-paths answers each candidate in order', answered.length > 0 && wrong.length === 0 && otherCwd === 0,
    `${answered.length} answers, ${candidates} candidates, ${resolves.length - answered.length} dropped or failed, ${otherCwd} from another folder${wrong.length ? `; wrong: ${wrong.slice(0, 3).join('; ')}` : ''}`);

  // "Reveal in Explorer" from a link's right-click menu opens the containing folder
  const nested = path.join(cwd, folder, fileIn(path.join(cwd, folder)));
  await printPath(t3, warp, path.relative(cwd, nested));
  const linkPoint = await hoverUntil(t3, warp, (answer) => answer.result.some((r) => r?.absolutePath === nested));
  if (linkPoint) {
    const revealsBefore = (await fileLinks(warp)).reveals.length;
    const revealed = () => within(1500, async () => (await fileLinks(warp)).reveals.length > revealsBefore);
    await page.mouse.click(linkPoint.x, linkPoint.y, { button: 'right' });
    await sleep(800);
    await shot('menu');
    // The link's items come first: "Open in editor", "Reveal in Explorer", "Copy path". By keys,
    // else by a click on the second row, 44 px below the point the menu opened at
    let via = 'keys';
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    if ((await revealed()) === null) {
      via = 'click';
      await page.keyboard.press('Escape');
      await page.mouse.click(linkPoint.x, linkPoint.y, { button: 'right' });
      await sleep(800);
      await page.mouse.click(linkPoint.x + 60, linkPoint.y + 44);
      await revealed();
    }
    const sent = (await fileLinks(warp)).reveals.slice(revealsBefore);
    const folderTab = folder;
    await within(10000, async () => {
      const s = await fileSurfaceState(t3);
      return s.active === folderTab && s.explorer > 0;
    });
    const state = await fileSurfaceState(t3);
    expect('"Reveal in Explorer" on a link opens its folder', sent.length === 1 && sent[0][0] === nested && state.active === folderTab && state.explorer > 0 && state.views === 0,
      `picked by ${via}, Warp sent ${JSON.stringify(sent)}, tab "${state.active}", crumbs ${state.crumbs.join('/')}, folder view ${state.explorer > 0}, ${state.views} file views`);
    await shot('reveal');
    results.reveal = { via, sent, state };
    await warpTab(t3).click();
    await sleep(700);
    // The folder view's search box can take the focus as it closes
    const box = await frameLocator(t3).boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height - 35);
    await sleep(300);
  } else {
    expect('"Reveal in Explorer" on a link opens its folder', false, `${nested} never resolved`);
  }

  if (SSH_HOST) results.ssh = await sshLinksChecks(t3, warp, shot);

  // Warp still runs commands
  await frameLocator(t3).focus();
  await runInFocusedPane(t3, warp, `echo links-done > ${OUT_DIR}/links-done.txt`);
  const end = await frameState(t3);
  expect('Warp keeps running', shellOutput('links-done.txt') === 'links-done' && end.doc === doc, `same page ${end.doc === doc}`);
  await page.locator('[aria-label="Restore panel size"]').click().catch(() => {});
  await warpTabMenu(t3, 'close-others').catch(() => {});
  console.log(`screenshots:\n${shots.join('\n')}`);
  return { cwd, results, shots, resolves: resolves.length };
}

/** Runs `command` on BENCH_SSH_HOST over a connection of its own, kept open between calls so the
 * checks don't open a new connection each time */
const SSH_CONTROL = ['-o', 'ControlPath=/tmp/warp-bench-ssh-%C'];
const onSshHost = (command) =>
  execFileSync(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ControlMaster=auto', '-o', 'ControlPersist=120', ...SSH_CONTROL, ...SSH_TARGET, command],
    { encoding: 'utf8' },
  );
/** Whether the host's copy of `file` includes `text`, checked at most twice a second */
const sshFileHas = async (file, text) => {
  await sleep(500);
  return onSshHost(`cat ${file}`).includes(text);
};

/** The links scenario's SSH part, run only when BENCH_SSH_HOST names a host. Writes only in
 * BENCH_SSH_DIR, lists the folders above it on the way to `/`, and leaves its hello.txt holding
 * "Hello, World" */
async function sshLinksChecks(t3, warp, shot) {
  // A run cut off after its `chmod a-w` leaves hello.txt read-only, so make it writable first
  const reset = () =>
    onSshHost(
      `mkdir -p ${SSH_DIR} && { chmod u+w ${SSH_DIR}/hello.txt 2>/dev/null; printf 'Hello, World\\n' > ${SSH_DIR}/hello.txt; } && chmod 664 ${SSH_DIR}/hello.txt`,
    );
  // The Warp pane's ssh session while it's open, so a failed run still ends it
  const session = { socket: null, typed: 0 };
  reset();
  try {
    return await sshLinksSteps(t3, warp, shot, session);
  } catch (error) {
    await shot('ssh-failed').catch(() => {});
    throw error;
  } finally {
    try {
      await endSshSession(t3, warp, session);
      reset();
      const left = onSshHost(`cat ${SSH_DIR}/hello.txt`);
      expect('hello.txt is left holding "Hello, World"', left === 'Hello, World\n', JSON.stringify(left));
    } finally {
      try {
        execFileSync('ssh', ['-O', 'exit', ...SSH_CONTROL, ...SSH_TARGET], { stdio: 'ignore' });
      } catch {
        // The connection already closed
      }
    }
  }
}

/** Runs `ssh <host>` in the focused pane and waits for the remote shell's first prompt after
 * Warp's bootstrap, since keys typed before it never reach the remote shell. Records the pane in
 * `session` first, so cleanup can end a session that never got ready */
async function sshInFocusedPane(t3, warp, session) {
  const { socket, typed } = await startInFocusedPane(t3, warp, `ssh ${SSH_TARGET.join(' ')}`);
  Object.assign(session, { socket, typed });
  await waitRemoteReady(warp, session, 60000);
}

/** Waits for a Bootstrapped hook from the session's remote shell, then a prompt after it */
async function waitRemoteReady(warp, { socket, typed }, timeout) {
  const ready = await warp.frame.evaluate(
    async ([i, typed, timeout]) => {
      const started = performance.now();
      for (;;) {
        const hooks = window.__bench.sockets[i].hooks.filter((h) => h.t > typed && !h.inBand);
        const bootstrapped = hooks.findIndex((h) => h.name === 'Bootstrapped');
        if (bootstrapped >= 0 && hooks.slice(bootstrapped + 1).some((h) => h.name === 'Precmd')) return { ok: true };
        if (performance.now() - started > timeout) return { ok: false, seen: hooks.map((h) => h.name) };
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    [socket, typed, timeout],
  );
  if (!ready.ok) {
    throw new Error(`ssh ${SSH_HOST}: no remote prompt after Warp's bootstrap within ${timeout / 1000} s. Hooks since typing ssh: ${ready.seen.join(', ') || 'none'}`);
  }
  await waitShellIdle(warp, socket);
}

/** Waits until no command runs in the pane on `socket` (its last Preexec, in-band or not, has a
 * Precmd after it) and no hook came for `quietMs`. After a remote prompt Warp runs a few in-band
 * generator commands in the remote shell, and a line typed while they run is lost, so Enter runs
 * an empty command. An InputBuffer hook can come last at an idle prompt */
async function waitShellIdle(warp, socket, { quietMs = 800, timeout = 20000 } = {}) {
  const idle = await warp.frame.evaluate(
    async ([i, quietMs, timeout]) => {
      const started = performance.now();
      for (;;) {
        const { hooks } = window.__bench.sockets[i];
        const lastIndex = (name) => hooks.findLastIndex((h) => h.name === name);
        const atPrompt = lastIndex('Precmd') >= 0 && lastIndex('Precmd') > lastIndex('Preexec');
        if (atPrompt && performance.now() - hooks.at(-1).t >= quietMs) return { ok: true };
        if (performance.now() - started > timeout) {
          return { ok: false, tail: window.__bench.sockets[i].hooks.slice(-8).map((h) => `${h.name}${h.inBand ? ' (in-band)' : ''}`) };
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    [socket, quietMs, timeout],
  );
  if (!idle.ok) throw new Error(`the pane on socket ${socket} never went idle at a prompt within ${timeout / 1000} s. Last hooks: ${idle.tail.join(', ')}`);
  // Drawn, so the next keys go to the prompt
  await nextFrames(warp);
}

/** Types `exit` in the session's pane and waits for the local prompt */
async function exitSsh(t3, warp, session) {
  await waitShellIdle(warp, session.socket);
  const socket = await runInFocusedPane(t3, warp, 'exit');
  if (socket !== session.socket) throw new Error(`exit ran on socket ${socket}, not the ssh session's ${session.socket}`);
  session.socket = null;
}

/** Ends a Warp ssh session a failed run left open, so it doesn't stay connected after the page
 * closes. Doesn't rely on the pane going idle, and checks the remote shell's ExitShell hook (or
 * `exit` running). Logs instead of throwing, to keep the run's own error */
async function endSshSession(t3, warp, session) {
  if (session.socket === null) return;
  const { socket } = session;
  try {
    // A session cut off while it bootstrapped takes no keys until it's done
    await waitRemoteReady(warp, session, 30000).catch(() => {});
    await t3.page.keyboard.press('Escape');
    await warpTab(t3).click();
    await sleep(700);
    const box = await frameLocator(t3).boundingBox();
    await t3.page.mouse.click(box.x + box.width / 2, box.y + box.height - 35);
    await sleep(300);
    await frameLocator(t3).focus();
    // Clears a half-typed line or stops a command, so `exit` runs on its own
    await t3.page.keyboard.press('Control+c');
    await waitShellIdle(warp, socket, { timeout: 10000 }).catch(() => {});
    await assertWarpFocused(t3);
    const typed = await pageNow(warp);
    await t3.page.keyboard.type('exit');
    for (let attempt = 0; attempt < 3; attempt++) {
      await sleep(300);
      await assertWarpFocused(t3);
      await t3.page.keyboard.press('Enter');
      const ended = await warp.frame.evaluate(
        async ([i, typed]) => {
          const started = performance.now();
          while (performance.now() - started < 8000) {
            const hooks = window.__bench.sockets[i].hooks.filter((h) => h.t > typed && !h.inBand);
            const ran = hooks.findIndex((h) => h.name === 'Preexec');
            if (hooks.some((h) => h.name === 'ExitShell') || (ran >= 0 && hooks.slice(ran + 1).some((h) => h.name === 'Precmd'))) return true;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          return false;
        },
        [socket, typed],
      );
      if (ended) {
        session.socket = null;
        console.log('ssh: ended the session a failed run left open');
        return;
      }
    }
    throw new Error('typed exit 3 times and saw neither ExitShell nor exit running');
  } catch (error) {
    const shotFile = path.join(OUT_DIR, `ssh-cleanup-${Date.now()}.png`);
    await t3.page.screenshot({ path: shotFile }).catch(() => {});
    console.error(`ssh: the Warp session to ${SSH_HOST} on socket ${socket} may still be connected: ${error.message}. Screenshot ${shotFile}`);
  }
}

/** Inside `ssh <host>`, Cmd+click opens the host's file by absolute and relative path, editable,
 * under its `user@hostname` label. An edit saves on the host, a change on the host behind an edit
 * is a conflict, the folder lists and opens its file, `..` reaches the host's `/`, and the host
 * picker lists the host. After `exit` the tab says the session ended and keeps unsaved edits, a
 * new session offers to take them, and their save there runs the conflict check */
async function sshLinksSteps(t3, warp, shot, session) {
  const { page } = t3;
  const file = `${SSH_DIR}/hello.txt`;
  const folderName = SSH_DIR.split('/').at(-1);
  // What the host page tells T3 to open, with the host id and label the server gave it
  await page.evaluate(() => {
    if (window.__remoteOpens) return;
    window.__remoteOpens = [];
    window.addEventListener('message', (e) => {
      if (e.data?.type === 'warp-open-remote-file') window.__remoteOpens.push(e.data);
    });
  });
  const remoteOpens = () => page.evaluate(() => window.__remoteOpens);
  const alertText = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[role=alert]')].filter((el) => el.getClientRects().length > 0).map((el) => el.textContent.trim()).join(' '),
    );
  // The folder tree draws its rows in a shadow root, as paths relative to its folder
  const treeRows = () =>
    page.evaluate(() => {
      const panel = [...document.querySelectorAll('[data-file-browser-panel]')].find((el) => el.getClientRects().length > 0);
      if (!panel) return null;
      return [...panel.querySelectorAll('*')]
        .filter((el) => el.shadowRoot)
        .flatMap((el) => [...el.shadowRoot.querySelectorAll('[data-item-path]')].map((row) => row.getAttribute('data-item-path').replace(/\/$/, '')));
    });
  const tab = (name) => page.locator('[data-right-panel-tab-list] [data-active-tab]', { hasText: name }).first();
  const clickInput = async () => {
    await page.keyboard.press('Escape');
    const box = await frameLocator(t3).boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height - 35);
    await sleep(300);
  };
  const backToWarp = async () => {
    await warpTab(t3).click();
    await sleep(700);
    await clickInput();
    await frameLocator(t3).focus();
  };
  /** Prints `text`, hovers it until the host answers `abs`, Cmd+clicks it, and waits for its tab */
  const openRemote = async (name, text, abs, tabName) => {
    await waitShellIdle(warp, session.socket);
    await printPath(t3, warp, text);
    const point = await hoverUntil(t3, warp, (answer) => answer.remote && answer.result.some((r) => r?.absolutePath === abs));
    if (!point) {
      await shot(`ssh-${name}-hover-failed`);
      const asked = (await fileLinks(warp)).resolves.slice(-4);
      return {
        point,
        sent: [],
        asked: asked.map(({ remote, cwd, candidates, result, error }) => ({ remote: Boolean(remote), cwd, candidates, result, error })),
      };
    }
    const before = (await remoteOpens()).length;
    await cmdClick(t3, point);
    const took = await within(10000, async () => (await fileSurfaceState(t3)).active === tabName);
    await shot(`ssh-${name}`);
    return { point, took, sent: (await remoteOpens()).slice(before) };
  };
  const hostText = () => JSON.stringify(onSshHost(`cat ${file}`));

  console.log(`ssh: ${SSH_HOST}`);
  const expectedLabel = onSshHost('echo "$(id -un)@$(uname -n)"').trim();
  await sshInFocusedPane(t3, warp, session);
  await runInFocusedPane(t3, warp, `cd ${SSH_DIR}`);
  const results = { expectedLabel };

  // By absolute path, editable, showing the host's text under a label naming the host
  const absolute = await openRemote('absolute', file, file, 'hello.txt');
  const shownAbs = await within(10000, async () => sameText(await editorText(t3), 'Hello, World'));
  const { host, label } = absolute.sent[0] ?? {};
  const absState = await fileSurfaceState(t3);
  expect('in ssh, Cmd+click on an absolute path opens the file on the host editable, under its user@hostname label',
    absolute.took != null && shownAbs !== null && absState.editable && absolute.sent.length === 1 && absolute.sent[0].path === file &&
      /^ssh-/.test(host) && label === expectedLabel && absState.crumbs[0] === `${label}:/`,
    `sent ${JSON.stringify(absolute.sent)}, expected label ${expectedLabel}, crumbs ${absState.crumbs.join(' / ')}, editable ${absState.editable}, editor ${JSON.stringify(await editorText(t3))}`);
  results.absolute = absolute;

  // By a path relative to the remote folder
  await backToWarp();
  const relative = await openRemote('relative', 'hello.txt', file, 'hello.txt');
  expect('in ssh, Cmd+click on a relative path opens it against the remote folder',
    relative.took != null && relative.sent.length === 1 && relative.sent[0].path === file && relative.sent[0].host === host,
    `sent ${JSON.stringify(relative.sent)}${relative.asked ? `, never resolved; last asked ${JSON.stringify(relative.asked)}` : ''}`);

  // An edit saves on the host
  await typeAtEnd(t3, 'Edited from T3');
  const saved = await within(10000, () => sshFileHas(file, 'Edited from T3'));
  expect('an edit saves to the file on the host', saved !== null && !(await saveStatus(t3)),
    `host has ${hostText()}, status ${JSON.stringify(await saveStatus(t3))}`);

  // A change on the host behind an edit is a conflict, and "Save mine over it" wins
  onSshHost(`printf 'Changed on the host\\n' > ${file}`);
  await typeAtEnd(t3, ' again');
  const conflict = await within(10000, async () => (await saveStatus(t3))?.conflict);
  await shot('ssh-conflict');
  const keptHost = onSshHost(`cat ${file}`) === 'Changed on the host\n';
  expect('a save over a change on the host shows the conflict banner and writes nothing', conflict !== null && keptHost,
    `status ${JSON.stringify(await saveStatus(t3))}, host kept its change ${keptHost}`);
  if (conflict !== null) {
    await clickBanner(t3, 'Save mine over it');
    const overwritten = await within(10000, () => sshFileHas(file, 'Edited from T3 again'));
    expect('"Save mine over it" saves the edits over the host\'s change', overwritten !== null && !(await saveStatus(t3)),
      `host has ${hostText()}`);
  }

  // The folder lists its entries from the host, and an entry opens
  await backToWarp();
  const folder = await openRemote('folder', SSH_DIR, SSH_DIR, folderName);
  const listed = await within(10000, async () => (await treeRows())?.includes('hello.txt'));
  const folderState = await fileSurfaceState(t3);
  expect('Cmd+click on a folder on the host lists it in the folder view',
    folder.took != null && listed !== null && folderState.views === 0 && folder.sent[0]?.host === host,
    `sent ${JSON.stringify(folder.sent)}, rows ${JSON.stringify(await treeRows())}, ${folderState.views} file views`);
  if (listed !== null) {
    await page.locator('[data-file-browser-panel]:visible [data-item-path="hello.txt"]').first().click();
    const opened = await within(10000, async () =>
      (await fileSurfaceState(t3)).active === 'hello.txt' && (await editorText(t3))?.includes('Edited from T3 again'));
    expect('an entry in the folder opens the file on the host', opened !== null, `editor ${JSON.stringify(await editorText(t3))}`);
  }

  // `..` climbs to the host's `/`, which the tab names after the host
  await tab(folderName).click();
  await sleep(500);
  const parent = page.locator('[aria-label="Parent folder"]:visible');
  for (let i = 0; i < 12 && (await fileSurfaceState(t3)).current !== `${label}:/` && (await parent.count()); i++) {
    const from = (await fileSurfaceState(t3)).current;
    await parent.click();
    await within(10000, async () => (await fileSurfaceState(t3)).current !== from);
  }
  const atRoot = await within(10000, async () => (await treeRows())?.includes(SSH_DIR.split('/')[1]));
  const rootState = await fileSurfaceState(t3);
  await shot('ssh-root');
  expect('`..` reaches `/` on the host, with no `..` row there',
    rootState.current === `${label}:/` && rootState.active === label && atRoot !== null && (await parent.count()) === 0,
    `current crumb ${rootState.current}, tab "${rootState.active}", rows ${JSON.stringify((await treeRows())?.slice(0, 12))}`);

  // The host picker lists this machine and the session
  await page.locator('[aria-label="Choose a machine"]:visible').first().click();
  const picked = await within(10000, async () => (await page.getByRole('menuitem', { name: label, exact: true }).count()) > 0);
  const machines = await page.getByRole('menuitem').allInnerTexts();
  await shot('ssh-picker');
  await page.keyboard.press('Escape');
  expect('the host picker lists the SSH session by its label', picked !== null && machines.some((m) => m.trim() === 'This machine'),
    `items ${JSON.stringify(machines.map((m) => m.trim()))}`);

  // An edit the host refuses stays unsaved, and after `exit` a read says the session ended while
  // the edit stays on screen
  await tab('hello.txt').click();
  await sleep(500);
  onSshHost(`chmod a-w ${file}`);
  await typeAtEnd(t3, ' kept');
  const refused = await within(10000, async () => {
    const status = await saveStatus(t3);
    return status !== null && !status.conflict;
  });
  const refusedStatus = await saveStatus(t3);
  await backToWarp();
  await exitSsh(t3, warp, session);
  // After the session ended, so nothing could save the edit through it
  onSshHost(`chmod 664 ${file}`);
  // Clicking back into T3's page gives its window the focus, which re-reads SSH files
  await tab('hello.txt').click();
  const endedText = `The SSH session to ${label} ended`;
  let readVia = 'focus';
  let ended = await within(10000, async () => (await alertText()).includes(endedText));
  if (ended === null) {
    readVia = 'refresh button';
    await page.locator('[aria-label="Refresh workspace files"]:visible').first().click().catch(() => {});
    ended = await within(10000, async () => (await alertText()).includes(endedText));
  }
  const keptEdits = (await editorText(t3))?.includes('again kept');
  await shot('ssh-ended');
  expect('after exit, a read says the SSH session ended and unsaved edits stay',
    refused !== null && ended !== null && keptEdits && !onSshHost(`cat ${file}`).includes('kept'),
    `refused ${JSON.stringify(refusedStatus)}, read by ${readVia}, alert ${JSON.stringify(await alertText())}, editor ${JSON.stringify(await editorText(t3))}, host has ${hostText()}`);

  // A new session to the same user@hostname is offered, and nothing moves to it before the click
  await backToWarp();
  await openWarpTab(t3, warp);
  await sshInFocusedPane(t3, warp, session);
  await runInFocusedPane(t3, warp, `cd ${SSH_DIR}`);
  // Changed behind the kept edits, so their first save there has to be a conflict
  onSshHost(`printf 'Changed again on the host\\n' > ${file}`);
  const reopen = page.locator('[role=alert] button', { hasText: 'Open in the current session' });
  let offered = null;
  for (let attempt = 0; attempt < 2 && offered === null; attempt++) {
    if (attempt > 0) await backToWarp();
    await tab('hello.txt').click();
    offered = await within(10000, () => reopen.isVisible());
  }
  await shot('ssh-offered');
  const heldBack = onSshHost(`cat ${file}`) === 'Changed again on the host\n';
  expect('a new ssh session offers "Open in the current session", and nothing saves before the click',
    offered !== null && heldBack,
    `offered ${offered !== null}, alert ${JSON.stringify(await alertText())}, host has ${hostText()}`);

  // The edits move as a draft on their old version, so the save runs the conflict check there
  if (offered !== null) {
    await reopen.click();
    let typed = false;
    let reconflict = await within(5000, async () => (await saveStatus(t3))?.conflict);
    if (reconflict === null && (await editorText(t3)) !== null) {
      typed = true;
      await typeAtEnd(t3, ' here');
      reconflict = await within(10000, async () => (await saveStatus(t3))?.conflict);
    }
    await shot('ssh-reopen-conflict');
    const stillHost = onSshHost(`cat ${file}`) === 'Changed again on the host\n';
    expect('saving through the current session runs the conflict check',
      reconflict !== null && stillHost && !(await alertText()).includes(endedText),
      `${typed ? 'typed to save' : 'saved on its own'}, status ${JSON.stringify(await saveStatus(t3))}, alert ${JSON.stringify(await alertText())}, host has ${hostText()}`);
    if (reconflict !== null) {
      await clickBanner(t3, 'Save mine over it');
      const savedOver = await within(10000, () => sshFileHas(file, 'again kept'));
      expect('"Save mine over it" saves the kept edits through the current session', savedOver !== null && !(await saveStatus(t3)),
        `host has ${hostText()}, status ${JSON.stringify(await saveStatus(t3))}`);
    }
  }

  // Back in the local shell, a local path resolves on this machine
  await backToWarp();
  await exitSsh(t3, warp, session);
  const localFile = path.join(await frameCwd(warp), 'package.json');
  await printPath(t3, warp, 'package.json');
  const local = await hoverUntil(t3, warp, (answer) => !answer.remote && answer.result.some((r) => r?.absolutePath === localFile));
  expect('after exit, a local path resolves on this machine again', local !== null, localFile);
  await clickInput();
  // The tab the new session ran in
  await assertWarpFocused(t3);
  await page.keyboard.press('Meta+w');
  await sleep(700);

  return results;
}

/** Records, in Warp's frame, each call to the host's settings file openers */
const recordSettingsOpens = (warp) =>
  warp.frame.evaluate(() => {
    window.__settingsOpens = [];
    for (const name of ['warpPanelOpenSettingsFile', 'warpPanelOpenKeybindingsFile']) {
      const open = window[name];
      if (typeof open !== 'function') continue;
      window[name] = (...args) => {
        window.__settingsOpens.push(name);
        return open(...args);
      };
    }
  });

/** Clicks points on Warp's canvas until the host's `opener` is called. Returns the point or null */
async function clickUntilOpened(t3, warp, opener, points) {
  for (const point of points) {
    const before = await warp.frame.evaluate((name) => window.__settingsOpens.filter((n) => n === name).length, opener);
    await t3.page.mouse.click(point.x, point.y);
    const called = await within(400, () =>
      warp.frame.evaluate(([name, before]) => window.__settingsOpens.filter((n) => n === name).length > before, [opener, before]),
    );
    if (called !== null) return point;
  }
  return null;
}

/** The text in the visible editor, null without one */
const editorText = (t3) =>
  t3.page.evaluate(() => {
    const view = [...document.querySelectorAll('diffs-container')].find(
      (el) => el.getClientRects().length > 0 && el.shadowRoot?.querySelector('[contenteditable=true]'),
    );
    if (!view) return null;
    return [...view.shadowRoot.querySelectorAll('[data-line]')].map((line) => line.textContent.replace(/\n$/, '')).join('\n');
  });
/** Text without trailing spaces or blank lines at the end, to compare the editor with a file */
const sameText = (a, b) => {
  const norm = (text) => (text ?? '').split('\n').map((line) => line.trimEnd()).join('\n').trimEnd();
  return norm(a) === norm(b);
};

/** Never type unless the file editor has the focus: an Enter in T3's composer would start an agent
 * turn */
async function assertEditorFocused(t3) {
  const focused = await t3.page.evaluate(() => {
    const host = document.activeElement;
    let el = host;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return host?.tagName === 'DIFFS-CONTAINER' && el?.isContentEditable === true;
  });
  if (!focused) throw new Error('the file editor does not have the focus');
}

/** Types into the focused file editor, a key at a time, checking the focus before each line */
async function typeInEditor(t3, text) {
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    await assertEditorFocused(t3);
    if (i > 0) await t3.page.keyboard.press('Enter');
    if (line) await t3.page.keyboard.type(line, { delay: 10 });
  }
}

/** Sets `key = value` in the visible editor: on the key's line if there is one, else at the end
 * under `table` */
async function setValueInEditor(t3, key, value, table) {
  const lines = (await editorText(t3)).split('\n');
  const index = lines.findIndex((line) => line.startsWith(`${key} = `));
  if (index < 0) return typeAtEnd(t3, `\n${table}\n${key} = ${value}`);
  await t3.page.locator(`diffs-container [data-line="${index + 1}"]:visible`).click();
  await assertEditorFocused(t3);
  // The whole line is selected and typed over: a run of Backspaces can lose one
  await t3.page.keyboard.press('End');
  await t3.page.keyboard.press('Shift+Home');
  await typeInEditor(t3, `${key} = ${value}`);
}

/** Types `text` at the end of the visible editor */
async function typeAtEnd(t3, text) {
  await t3.page.locator('diffs-container [data-line]:visible').last().click();
  await assertEditorFocused(t3);
  await t3.page.keyboard.press('Meta+ArrowDown');
  await t3.page.keyboard.press('End');
  await typeInEditor(t3, text);
}

/** The save status above the editor: a conflict (with its two buttons), another refusal, or none */
const saveStatus = (t3) =>
  t3.page.evaluate(() => {
    const banner = [...document.querySelectorAll('[role=status]')].find(
      (el) => el.getClientRects().length > 0 && el.textContent.includes('Not saved'),
    );
    if (!banner) return null;
    const buttons = [...banner.querySelectorAll('button')].map((button) => button.textContent.trim());
    return {
      text: banner.textContent.trim(),
      conflict: buttons.includes('Discard my edits') && buttons.includes('Save mine over it'),
    };
  });

async function clickBanner(t3, label) {
  await t3.page.locator('[role=status] button', { hasText: label }).click();
}

/** The settings-file scenario's checks */
async function settingsFileChecks(t3, dir) {
  const { page } = t3;
  const shots = [];
  const shot = (name) => {
    const file = path.join(OUT_DIR, `settings-file-${name}.png`);
    shots.push(file);
    return page.screenshot({ path: file });
  };
  const settingsFile = path.join(dir, 'settings.toml');
  const keybindingsFile = path.join(dir, 'keybindings.yaml');
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  const fileTab = (name) => page.locator('[data-right-panel-tab-list] [data-active-tab]', { hasText: name });

  await showWarp(t3);
  // File tabs a run before left, and its maximized panel
  if ((await fileSurfaceState(t3)).tabs.length > 1) await warpTabMenu(t3, 'close-others');
  const restore = page.locator('[aria-label="Restore panel size"]');
  if (await restore.isVisible()) await restore.click();
  const warp = await attachWarpFrame(t3);
  await frameLocator(t3).focus();
  const hooks = await warp.frame.evaluate(() => ({
    settings: typeof window.warpPanelOpenSettingsFile,
    keybindings: typeof window.warpPanelOpenKeybindingsFile,
  }));
  await recordSettingsOpens(warp);

  // The settings sidebar's footer button
  await assertWarpFocused(t3);
  await page.keyboard.press('Meta+Comma');
  await sleep(1500);
  await shot('footer-button');
  let box = await frameLocator(t3).boundingBox();
  const footerPoints = [];
  for (const dx of [90, 60, 120]) for (let dy = 20; dy <= 70; dy += 8) footerPoints.push({ x: box.x + dx, y: box.y + box.height - dy });
  const footer = await clickUntilOpened(t3, warp, 'warpPanelOpenSettingsFile', footerPoints);
  expect('Warp\'s settings show "Open settings file"', hooks.settings === 'function' && footer !== null,
    `opener ${hooks.settings}, ${footer ? `clicked at ${round(footer.x - box.x)},${round(footer.y - box.y)} in the frame` : 'no click reached it'}`);
  // The file view draws its lines a moment after the tab opens
  const opened = await within(10000, async () => {
    const state = await fileSurfaceState(t3);
    return state.active === 'settings.toml' && state.editable && sameText(await editorText(t3), read(settingsFile));
  });
  let state = await fileSurfaceState(t3);
  let text = await editorText(t3);
  expect('it opens settings.toml in T3\'s file surface, editable', opened !== null && sameText(text, read(settingsFile)),
    `tab "${state.active}", crumbs ${state.crumbs.join('/')}, editable ${state.editable}, ${state.views} views, text ${sameText(text, read(settingsFile)) ? 'matches the file' : JSON.stringify(text)}`);
  await shot('settings-toml');
  if (opened === null) return { shots };

  // The keyboard shortcuts page's button opens keybindings.yaml. Before the edits below, which
  // move Warp's settings pages with the zoom
  await warpTab(t3).click();
  await sleep(800);
  await frameLocator(t3).focus();
  box = await frameLocator(t3).boundingBox();
  await page.mouse.click(box.x + 83, box.y + 191);
  await sleep(1200);
  await shot('keybindings-button');
  const keyPoints = [];
  // On its own row under the page description, left-aligned with the page past the settings sidebar
  for (const dy of [192, 186, 198, 180, 204]) for (const dx of [290, 250, 330]) keyPoints.push({ x: box.x + dx, y: box.y + dy });
  const keyButton = await clickUntilOpened(t3, warp, 'warpPanelOpenKeybindingsFile', keyPoints);
  expect('the keyboard shortcuts page shows "Open keybindings file"', hooks.keybindings === 'function' && keyButton !== null,
    `opener ${hooks.keybindings}, ${keyButton ? `clicked at ${round(keyButton.x - box.x)},${round(keyButton.y - box.y)} in the frame` : 'no click reached it'}`);
  const keysOpened = await within(10000, async () => {
    const s = await fileSurfaceState(t3);
    return s.active === 'keybindings.yaml' && s.editable;
  });
  state = await fileSurfaceState(t3);
  expect('it opens keybindings.yaml editable', keysOpened !== null && sameText(await editorText(t3), read(keybindingsFile)),
    `tab "${state.active}", editable ${state.editable}`);
  await shot('keybindings-yaml');
  if (keysOpened !== null) {
    const binding = 'workspace:toggle_command_palette: cmd-shift-k';
    await typeAtEnd(t3, `\n${binding}`);
    const keySaved = await within(5000, () => read(keybindingsFile).includes(binding));
    const keyApplied = await within(5000, async () => (await storedIn(warp, 'warp:CustomKeybindings'))?.includes('cmd-shift-k'));
    expect('a saved edit reaches keybindings.yaml', keySaved !== null,
      `on disk after ${keySaved} ms, in Warp's keybindings after ${keyApplied} ms, status ${JSON.stringify(await saveStatus(t3))}`);
  }
  // Back to settings.toml for the edits, once its re-read has landed
  await fileTab('settings.toml').click();
  await within(5000, async () => {
    const s = await fileSurfaceState(t3);
    return s.active === 'settings.toml' && s.editable && sameText(await editorText(t3), read(settingsFile));
  });
  await sleep(500);

  // An edit autosaves and reaches the running Warp. Warp writes its font size on load, so the
  // line is usually there
  await setValueInEditor(t3, 'font_size', '17', '[appearance.text]');
  const savedIn = await within(5000, () => read(settingsFile).includes('font_size = 17'));
  const appliedIn = await within(5000, async () => settingValue(await storedIn(warp, 'warp:FontSize')) === 17);
  expect('an edit autosaves to settings.toml and reaches Warp', savedIn !== null && appliedIn !== null,
    `on disk after ${savedIn} ms, warp:FontSize ${await storedIn(warp, 'warp:FontSize')} after ${appliedIn} ms, status ${JSON.stringify(await saveStatus(t3))}${savedIn === null ? `; editor ${JSON.stringify(await editorText(t3))}, file ${JSON.stringify(read(settingsFile))}` : ''}`);

  // A change from Warp's side shows in the clean buffer. Written the way Warp writes it, since
  // Warp is hidden behind the file
  await sleep(1000);
  const zoom = settingValue(await storedIn(warp, 'warp:ZoomLevel')) === 150 ? 140 : 150;
  await warp.frame.evaluate((value) => localStorage.setItem('warp:ZoomLevel', JSON.stringify(JSON.stringify(value))), zoom);
  const fileHas = await within(5000, () => read(settingsFile).includes(`zoom_level = ${zoom}`));
  const shown = await within(5000, async () => (await editorText(t3))?.includes(`zoom_level = ${zoom}`));
  text = await editorText(t3);
  expect('a change from Warp shows in the open file', fileHas !== null && shown !== null && sameText(text, read(settingsFile)),
    `zoom_level = ${zoom} on disk after ${fileHas} ms, in the editor after ${shown} ms`);

  // Switching back to the open file re-reads it: a zoom changed in Warp's own UI meanwhile
  await warpTab(t3).click();
  await sleep(700);
  await frameLocator(t3).focus();
  await assertWarpFocused(t3);
  const zoomBefore = await storedIn(warp, 'warp:ZoomLevel');
  await page.keyboard.press('Meta+Equal');
  await within(3000, async () => (await storedIn(warp, 'warp:ZoomLevel')) !== zoomBefore);
  const zoomed = settingValue(await storedIn(warp, 'warp:ZoomLevel'));
  const zoomOnDisk = await within(5000, () => read(settingsFile).includes(`zoom_level = ${zoomed}`));
  await fileTab('settings.toml').click();
  const reread = await within(5000, async () => (await editorText(t3))?.includes(`zoom_level = ${zoomed}`));
  expect('switching back to settings.toml shows a change Warp made meanwhile', zoomed !== settingValue(zoomBefore) && zoomOnDisk !== null && reread !== null && sameText(await editorText(t3), read(settingsFile)),
    `Cmd+= in Warp: zoom ${zoomBefore} -> ${zoomed}, on disk after ${zoomOnDisk} ms, in the editor ${reread === null ? 'never' : `${reread} ms after switching back`}`);

  // Conflict: the file changes on disk behind an unsaved edit
  const conflictRound = async (mine, value) => {
    await sleep(1000);
    await typeAtEnd(t3, `\n${mine}`);
    const outside = read(settingsFile).replace(/^font_size = .*$/m, `font_size = ${value}`);
    fs.writeFileSync(settingsFile, outside);
    const shownIn = await within(5000, async () => (await saveStatus(t3))?.conflict);
    return { outside, shownIn };
  };
  const first = await conflictRound('# bench-mine-1', 18);
  await sleep(500);
  const kept = read(settingsFile);
  expect('a change on disk behind an edit shows the conflict and keeps the change on disk',
    first.shownIn !== null && kept.includes('font_size = 18') && !kept.includes('bench-mine-1'),
    `banner ${JSON.stringify(await saveStatus(t3))} after ${first.shownIn} ms, disk ${kept.includes('bench-mine-1') ? 'took the edit' : 'kept the outside change'}`);
  await shot('conflict');
  if (first.shownIn !== null) {
    await clickBanner(t3, 'Discard my edits');
    const discarded = await within(5000, async () => sameText(await editorText(t3), read(settingsFile)) && !(await saveStatus(t3)));
    await sleep(800);
    expect('"Discard my edits" shows the file on disk', discarded !== null && read(settingsFile).includes('font_size = 18') && !read(settingsFile).includes('bench-mine-1'),
      `editor ${sameText(await editorText(t3), read(settingsFile)) ? 'matches' : 'differs from'} the file, status ${JSON.stringify(await saveStatus(t3))}`);
  }
  const second = await conflictRound('# bench-mine-2', 19);
  if (second.shownIn !== null) {
    const buffer = await editorText(t3);
    await clickBanner(t3, 'Save mine over it');
    const overwritten = await within(5000, () => read(settingsFile).includes('bench-mine-2'));
    await sleep(800);
    expect('"Save mine over it" writes the buffer', overwritten !== null && sameText(read(settingsFile), buffer) && !(await saveStatus(t3)),
      `on disk after ${overwritten} ms, file ${sameText(read(settingsFile), buffer) ? 'matches' : 'differs from'} the buffer, status ${JSON.stringify(await saveStatus(t3))}`);
  } else {
    expect('"Save mine over it" writes the buffer', false, `no conflict in the second round, status ${JSON.stringify(await saveStatus(t3))}`);
  }

  // TOML that doesn't parse isn't saved, and a fix saves
  await sleep(1000);
  const beforeInvalid = read(settingsFile);
  const invalid = 'not valid toml [';
  await typeAtEnd(t3, `\n${invalid}`);
  const refusedIn = await within(5000, async () => {
    const status = await saveStatus(t3);
    return status && !status.conflict;
  });
  await sleep(500);
  const refused = await saveStatus(t3);
  expect('TOML that doesn\'t parse shows "Not saved" and leaves the file alone', refusedIn !== null && read(settingsFile) === beforeInvalid,
    `${JSON.stringify(refused?.text)} after ${refusedIn} ms, file ${read(settingsFile) === beforeInvalid ? 'unchanged' : 'changed'}`);
  await shot('invalid');
  // The invalid line is the last: selected from its end and typed over. The focus can leave the
  // editor while the banner shows, so a click puts it back
  await page.locator('diffs-container [data-line]:visible').last().click();
  await assertEditorFocused(t3);
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+Home');
  await typeInEditor(t3, '# fixed');
  const fixedIn = await within(5000, () => read(settingsFile).includes('# fixed'));
  await sleep(800);
  expect('a fix saves', fixedIn !== null && !(await saveStatus(t3)) && sameText(read(settingsFile), await editorText(t3)),
    `on disk after ${fixedIn} ms, status ${JSON.stringify(await saveStatus(t3))}`);

  console.log(`screenshots:\n${shots.join('\n')}`);
  return { shots };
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
  await runCommand(warp, 0, `pwd > ${shellFile('surface-pwd-1.txt')}`, { guard: () => assertWarpFocused(t3) });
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

  // 4. Each thread has its own Warp tabs: switching threads keeps the page and the first thread's
  // shells, the second thread starts its own, and a new tab starts in the new thread's folder
  const isOpenPty = (s) => s.path === '/api/warp/pty' && s.open && !s.closed;
  const firstShells = (await snapshot(warp)).sockets.flatMap((s, index) => (isOpenPty(s) ? [{ index, thread: s.thread }] : []));
  const firstThreads = new Set(firstShells.map((s) => s.thread));
  const switchedAt = await pageNow(warp);
  await gotoThread(t3, 1);
  await showWarp(t3);
  await frameLocator(t3).focus();
  const ownShell = (sockets) => sockets.find((s) => s.created > switchedAt && isOpenPty(s) && s.thread && !firstThreads.has(s.thread));
  await within(10000, async () => ownShell((await snapshot(warp)).sockets) !== undefined);
  const onSecond = await frameState(t3);
  const cwd2 = await frameCwd(warp);
  const afterSwitch = (await snapshot(warp)).sockets;
  const firstStillOpen = firstShells.filter((s) => isOpenPty(afterSwitch[s.index])).length;
  expect('switching threads keeps Warp and the first thread\'s shells',
    onSecond.marked && onSecond.doc === doc && firstShells.length > 0 && firstStillOpen === firstShells.length,
    `same page ${onSecond.doc === doc}, ${firstStillOpen} of the first thread's ${firstShells.length} shells still open`);
  const secondShell = ownShell(afterSwitch);
  expect('the second thread shows its own tab', secondShell !== undefined,
    secondShell ? `a shell tagged ${secondShell.thread}, the first thread's are ${[...firstThreads].join(', ')}` : 'no new shell for the second thread');
  const second = await openWarpTab(t3, warp);
  await assertWarpFocused(t3);
  await runCommand(warp, second.socket, `pwd > ${shellFile('surface-pwd-2.txt')}`, { guard: () => assertWarpFocused(t3) });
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
  // The first runs measured a 23-28 ms median and 30-36 ms p95, from the message to the second frame
  expect('switching between known threads stays fast', drawn.length === switches.length && messageToFrame.median <= 35,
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
    // Keys typed before Warp draws the switch are fastkeys' business
    await nextFrames(warp);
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
    await nextFrames(restored);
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
  // Opened on C's own route: a page opened on another one may start Warp there, and then C is a
  // new thread and waits
  const t3c = await openT3(chrome, new URL(c.url).pathname, { page: other, init: recordThreadSwitches });
  await showWarp(t3c);
  const warpC = await attachWarpFrame(t3c);
  await frameLocator(t3c).focus();
  const cWaits = await waitsOf(warpC);
  const toldC = await warpC.frame.evaluate(() => window.__threadMessages.map((message) => message.key));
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
    `${waitText(cWaits)}, Warp told ${toldC.map((key) => nameOf(key ?? 'no thread')).join(', ')}, typing ran in ${typedC ? `a shell of ${nameOf(typedC.thread)}` : 'nothing'}. Saved after: shown ${nameOf(after?.activeGroup)}, C ${list(panesC)}, A ${list(windowPanes(after?.groups?.[a.key]))} (put ${list(windowPanes(groupA))}), B ${list(windowPanes(after?.groups?.[b.key]))} (put ${list(windowPanes(groupB))})`);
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

/** Sets up typing into Warp's canvas as key events, from inside its frame, for fastkeys.
 * `window.__fastType = { key, text }` types `text` once Warp's show-thread hook returns for `key`,
 * and `window.__switchAndType({ key, code, shiftKey }, text)` presses Cmd with that key and types
 * `text`. Either types a few microtasks after the switch: the hook only queues the switch, which
 * runs in the first, and a tab key switches as it's handled. A key in the next task usually comes
 * after Warp's next frame already ran, so it wouldn't show the bug. Each typing goes to
 * `window.__fastTyped`, `raced` when no frame's callbacks ran since the switch, so Warp hadn't
 * drawn it.
 * `window.__pressEnter()` presses Enter. Shifted characters get a Shift press around them */
const installFastTyper = (warp) =>
  warp.frame.evaluate(() => {
    const shifted = { '~': '`', '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', _: '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/' };
    const codes = { '`': 'Backquote', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', ' ': 'Space' };
    const send = (type, key, code, flags = {}) => {
      const canvas = document.querySelector('canvas');
      canvas.dispatchEvent(new KeyboardEvent(type, { key, code, bubbles: true, cancelable: true, ...flags }));
    };
    const typeKeys = (text) => {
      document.querySelector('canvas').focus();
      for (const char of text) {
        const base = shifted[char] ?? (/[A-Z]/.test(char) ? char.toLowerCase() : char);
        const shiftKey = base !== char;
        const code = /[a-z]/.test(base) ? `Key${base.toUpperCase()}` : /[0-9]/.test(base) ? `Digit${base}` : codes[base];
        if (shiftKey) send('keydown', 'Shift', 'ShiftLeft', { shiftKey });
        send('keydown', char, code, { shiftKey });
        send('keyup', char, code, { shiftKey });
        if (shiftKey) send('keyup', 'Shift', 'ShiftLeft');
      }
    };
    // After the microtasks the switch queued, before any other task
    const typeSoon = (text, record) => {
      const from = performance.now();
      // A frame's timestamp is when it started, which can be before the switch even though its
      // callbacks, Warp's drawing among them, run after. A callback asked for now runs in the
      // next frame that runs any
      let drew = false;
      requestAnimationFrame(() => (drew = true));
      const type = () => {
        const t = performance.now();
        const raced = !drew;
        typeKeys(text);
        window.__fastTyped.push({ ...record, ms: t - from, raced });
      };
      queueMicrotask(() => queueMicrotask(() => queueMicrotask(type)));
    };
    window.__fastType = null;
    window.__fastTyped = [];
    window.__pressEnter = () => {
      send('keydown', 'Enter', 'Enter');
      send('keyup', 'Enter', 'Enter');
    };
    // Each event's modifier flags match what's held at that moment, as the host page's
    // warp-send-key does: Warp tracks modifiers from them
    window.__switchAndType = ({ key, code, shiftKey = false }, text) => {
      document.querySelector('canvas').focus();
      send('keydown', 'Meta', 'MetaLeft', { metaKey: true });
      if (shiftKey) send('keydown', 'Shift', 'ShiftLeft', { metaKey: true, shiftKey });
      send('keydown', key, code, { metaKey: true, shiftKey });
      send('keyup', key, code, { metaKey: true, shiftKey });
      if (shiftKey) send('keyup', 'Shift', 'ShiftLeft', { metaKey: true });
      send('keyup', 'Meta', 'MetaLeft');
      typeSoon(text, { switch: key });
    };
    const hook = window.warpPanelShowThread;
    window.warpPanelShowThread = (key, blocks) => {
      const result = hook(key, blocks);
      const plan = window.__fastType;
      if (plan?.key === key) {
        window.__fastType = null;
        typeSoon(plan.text, { key });
      }
      return result;
    };
  });

/** The fastkeys scenario's checks */
async function fastKeysChecks(chrome) {
  const rounds = Number(process.env.BENCH_ROUNDS || 0);
  const tabRounds = rounds || 10;
  const liveRounds = rounds || 8;
  const splitRounds = rounds || 8;
  const t3 = await openT3(chrome, '/', { init: recordThreadSwitches });
  const { page } = t3;
  await assertFrames(page);
  const openedShelf = await openSettledShelf(page);
  const { threads, warp } = await visitWarpThreads(t3, (threads) => threads.length >= 10);
  if (threads.length < 10) throw new Error(`need 10 threads Warp runs on in the sidebar, found ${threads.length}`);
  threads.forEach((thread, i) => (thread.name = String.fromCharCode(65 + i)));
  const [a, b] = threads;
  // Visited fourth, so unloaded by the time the unloaded rounds show it again
  const g = threads[6];
  const tabId = await tabIdOf(warp);
  const run = Date.now().toString(36);
  const fileOf = (tag) => path.join(OUT_DIR, `fastkeys-${run}-${tag}.txt`);
  const commandFor = (tag) => `echo ${tag}:$$ > ${fileOf(tag)}`;
  const typedCount = () => warp.frame.evaluate(() => window.__fastTyped.length);
  // Presses Enter once the command is typed, again if nothing ran, as startInFocusedPane does:
  // Warp can miss an Enter that comes while it still reacts to the typing. Returns what the
  // round's command wrote, or null
  const enterAndRead = async (tag) => {
    const file = fileOf(tag);
    for (let attempt = 0; attempt < 3; attempt++) {
      await sleep(300);
      await warp.frame.evaluate(() => window.__pressEnter());
      if ((await within(3000, async () => fs.existsSync(file) && fs.readFileSync(file, 'utf8').endsWith('\n'))) !== null) break;
    }
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : null;
  };
  // The last typing, and whether it came before Warp drew the switch
  const lastTyped = () => warp.frame.evaluate(() => window.__fastTyped.at(-1));
  const summary = (results) =>
    results.filter((result) => !result.ok).map((result) => `${result.tag} to ${result.to}: wanted ${result.wanted}, got ${JSON.stringify(result.got)}`).join('; ');
  // Each kind's check passes only when most of its rounds typed before Warp drew the switch:
  // otherwise the keys went through a fresh layout anyway and the run shows nothing
  const expectRounds = (name, results, what, extra = '') => {
    const ran = results.filter((result) => result.ok).length;
    const raced = results.filter((result) => result.raced).length;
    const conclusive = raced * 2 > results.length;
    expect(name, conclusive && ran === results.length,
      `${conclusive ? '' : 'inconclusive, too few rounds typed before Warp drew the switch: '}${ran} of ${results.length} commands ran whole in ${what}${extra}, ${raced} of them typed before Warp's next frame. ${summary(results)}`);
  };
  // Presses Cmd with `combo`, types the round's command at once and presses Enter after
  const switchAndType = async (combo, tag) => {
    await frameLocator(t3).focus();
    await nextFrames(warp);
    await sleep(300);
    const before = await typedCount();
    await warp.frame.evaluate(([combo, text]) => window.__switchAndType(combo, text), [combo, commandFor(tag)]);
    await within(3000, async () => (await typedCount()) > before);
    const { raced } = await lastTyped();
    return { got: await enterAndRead(tag), raced };
  };

  // A shell in each thread, ending on A. The last four visited first are unloaded by then, since
  // Warp keeps six threads live
  for (const thread of [...threads].reverse()) {
    const panes = await showThreadTabs(chrome, t3, warp, thread.row);
    thread.pid = (await focusedShell(t3, warp, `fastkeys-${run}-${thread.name}.txt`)).pid;
    if (thread !== g) continue;
    // G gets a second tab split in two with the new split focused, then goes back to its first
    // tab, so its unload saves the split
    await openWarpTab(t3, warp);
    await openWarpTab(t3, warp, 'Meta+d');
    g.splitPid = (await focusedShell(t3, warp, `fastkeys-${run}-G-split.txt`)).pid;
    await panesOnceSaved(chrome, warp, (saved) => saved.length === panes.length + 2);
    await assertWarpFocused(t3);
    await t3.page.keyboard.press('Meta+1');
    await within(4000, async () => (await savedLayout(chrome, tabId))?.windows[0]?.activeTabIndex === 0);
    await nextFrames(warp);
    const first = await whereTyped(t3, warp, `fastkeys-${run}-G-first.txt`);
    if (first?.pid !== g.pid) throw new Error(`G's first tab didn't take the focus back: typing ran in ${first?.pid ?? 'nothing'}`);
  }
  await installFastTyper(warp);

  // 1. Tab switches in A: a second tab, then Cmd+1 and Cmd+2 with the next command typed at once
  await openWarpTab(t3, warp);
  const aTabs = [a.pid, (await focusedShell(t3, warp, `fastkeys-${run}-A2.txt`)).pid];
  let aTab = 1;
  const tabResults = [];
  for (let i = 0; i < tabRounds; i++) {
    const tag = `tab${i}`;
    const to = 1 - aTab;
    const digit = String(to + 1);
    const { got, raced } = await switchAndType({ key: digit, code: `Digit${digit}` }, tag);
    aTab = to;
    const wanted = `${tag}:${aTabs[to]}`;
    tabResults.push({ tag, to: `A's tab ${to + 1}`, wanted, got, ok: got === wanted, raced });
  }
  expectRounds('keys typed right after a tab switch all go to the new tab', tabResults, "the new tab's shell");

  // 2. and 3. Thread switches, each command typed right after Warp is told to show the thread
  const toThread = async (thread, tag, wanted) => {
    await frameLocator(t3).focus();
    await nextFrames(warp);
    await sleep(300);
    const before = await typedCount();
    await warp.frame.evaluate(([key, text]) => (window.__fastType = { key, text }), [thread.key, commandFor(tag)]);
    await clickRow(t3, thread.row);
    const typed = await within(10000, async () => (await typedCount()) > before);
    await warp.frame.evaluate(() => (window.__fastType = null));
    const raced = typed !== null && (await lastTyped()).raced;
    const got = typed === null ? null : await enterAndRead(tag);
    await sleep(500);
    return { tag, to: thread.name, wanted: `${tag}:${wanted}`, got, ok: got === `${tag}:${wanted}`, raced };
  };
  const liveResults = [];
  for (let i = 0; i < liveRounds; i++) {
    const thread = i % 2 ? a : b;
    liveResults.push(await toThread(thread, `live${i}`, thread === a ? aTabs[aTab] : b.pid));
  }
  expectRounds('keys typed right after a switch to a live thread all go to its shell', liveResults, "the shown thread's shell");

  const unloaded = unloadedIn(await savedLayout(chrome, tabId), threads);
  const unloadedResults = [];
  for (const [i, thread] of unloaded.slice(0, 4).entries()) unloadedResults.push(await toThread(thread, `unloaded${i}`, thread.pid));
  if (!unloaded.includes(g)) throw new Error(`G isn't unloaded (${unloaded.map((thread) => thread.name).join(', ') || 'none'} are)`);
  expectRounds('keys typed right after a switch to an unloaded thread all go to its shell', unloadedResults,
    "the shown thread's shell", ` (${unloaded.map((thread) => thread.name).join(', ')} unloaded)`);

  // 3b. G came back from its saved layout. Its previous and next tab keys, the second tab split
  const gTabs = [g.pid, g.splitPid];
  let gTab = 0;
  await showThreadTabs(chrome, t3, warp, g.row);
  const splitResults = [];
  for (let i = 0; i < splitRounds; i++) {
    const tag = `split${i}`;
    const to = 1 - gTab;
    const combo = to ? { key: '}', code: 'BracketRight', shiftKey: true } : { key: '{', code: 'BracketLeft', shiftKey: true };
    const { got, raced } = await switchAndType(combo, tag);
    gTab = to;
    const wanted = `${tag}:${gTabs[to]}`;
    splitResults.push({ tag, to: to ? "G's split tab" : "G's first tab", wanted, got, ok: got === wanted, raced });
  }
  expectRounds('keys typed right after Cmd+Shift+[ or ] in a restored split layout all go to the focused pane', splitResults,
    "the focused pane's shell");

  // 4. No key was left in an old editor: each tab and thread used takes one more command whole,
  // typed once Warp has drawn it
  const left = [];
  const check = async (name, pid, show) => {
    await show();
    await frameLocator(t3).focus();
    await nextFrames(warp);
    const typed = await whereTyped(t3, warp, `fastkeys-${run}-after-${name}.txt`);
    if (typed?.pid !== pid) left.push(`${name} ran ${typed?.pid ?? 'nothing'} (wanted ${pid})`);
  };
  for (const thread of unloaded.slice(0, 4)) {
    await check(thread.name, thread === g ? gTabs[gTab] : thread.pid, () => showThreadTabs(chrome, t3, warp, thread.row));
  }
  await check('B', b.pid, () => showThreadTabs(chrome, t3, warp, b.row));
  await check(`A${aTab + 1}`, aTabs[aTab], () => showThreadTabs(chrome, t3, warp, a.row));
  await check(`A${2 - aTab}`, aTabs[1 - aTab], async () => {
    await assertWarpFocused(t3);
    await t3.page.keyboard.press(`Meta+${2 - aTab}`);
  });
  expect("no key is left in the old tabs' editors", left.length === 0,
    left.join('; ') || `${unloaded.slice(0, 4).length + 3} tabs each ran one more command whole`);

  if (openedShelf && (await page.locator('[data-testid=sidebar-settled-shelf-toggle]').getAttribute('aria-expanded')) === 'true') {
    await page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  }
  await page.close();
  return { tabId, tabs: tabResults, live: liveResults, unloaded: unloadedResults, split: splitResults, left };
}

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
  await nextFrames(warp);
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

/** For addInitScript in Warp's frame: while `window.__benchHold.on`, T3's warp-thread and
 * warp-visibility messages never reach the host page, so Warp keeps showing its thread. The
 * listener comes before the host page's. Like the probe it also runs in the frame's first, empty
 * document */
const holdWarpMessages = () => {
  if (window.parent === window || window.__benchHold) return;
  if (!location.pathname.startsWith('/api/warp/') && location.href !== 'about:blank') return;
  window.__benchHold = { on: false, held: [] };
  window.addEventListener('message', (e) => {
    if (!window.__benchHold.on || !['warp-thread', 'warp-visibility'].includes(e.data?.type)) return;
    window.__benchHold.held.push(e.data.type);
    e.stopImmediatePropagation();
  });
};

/** Keeps Warp showing the thread T3 shows now, in its frame where it is now. Archiving the thread a
 * page shows makes T3 leave its route for a new draft, which has no Warp, so T3 hides the frame
 * and sends nothing more. Warp's shown set stays the archived thread's, and this lets the bench
 * see it and type in it. Off again before going to another thread */
async function pinWarp(t3, warp, on) {
  if (on) {
    const rect = await t3.page.evaluate(() => {
      const { x, y, width, height } = document.querySelector('[data-testid=warp-frame]').getBoundingClientRect();
      return { x, y, width, height };
    });
    await t3.page.evaluate((r) => {
      const style = document.createElement('style');
      style.id = 'bench-pin';
      style.textContent = `[data-testid=warp-frame] { visibility: visible !important; pointer-events: auto !important;
        left: ${r.x}px !important; top: ${r.y}px !important; width: ${r.width}px !important; height: ${r.height}px !important;
        clip-path: none !important; z-index: 2147483000 !important; }`;
      document.head.append(style);
    }, rect);
  } else {
    await t3.page.evaluate(() => document.getElementById('bench-pin')?.remove());
  }
  await warp.frame.evaluate((on) => (window.__benchHold.on = on), on);
}

/** The environment the dev server serves, which thread rows and routes carry */
const environmentId = () => fs.readFileSync(path.join(T3_STATE_DIR, 'environment-id'), 'utf8').trim();

/** Creates throwaway threads with `thread.create`, as T3's client does, and deletes them all at the
 * end, archived or not. `run(made)` gets `made.create(from, names)`, which copies the project and
 * model of the thread `from` and returns `{ name, id, key }` for each */
async function withBenchThreads(chrome, run) {
  const ids = [];
  const label = crypto.randomBytes(2).toString('hex');
  const made = {
    async create(from, names) {
      const { thread } = await t3Rpc(chrome, 'orchestration.getThreadProjection', { threadId: from });
      const threads = [];
      for (const name of names) {
        const id = crypto.randomUUID();
        await t3Dispatch(chrome, {
          type: 'thread.create',
          createdBy: 'user',
          creationSource: 'web',
          threadId: id,
          projectId: thread.projectId,
          title: `bench ${label} ${name}`,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          branch: null,
          worktreePath: null,
        });
        ids.push(id);
        threads.push({ name, id, key: id });
      }
      return threads;
    },
  };
  try {
    return await run(made);
  } finally {
    // Pages a failed check left open, so the bench Chrome stays light
    for (const page of chrome.browser.contexts()[0].pages()) {
      if (page.url().startsWith(T3_ORIGIN) || page.url() === 'about:blank') await page.close().catch(() => {});
    }
    for (const id of ids) await t3Dispatch(chrome, { type: 'thread.delete', threadId: id }).catch(() => {});
  }
}

/** Waits for each thread's sidebar row and sets its `row` */
async function findRows(t3, threads) {
  for (const thread of threads) {
    const row = t3.page.locator(`${THREAD_ROW}[data-sidebar-row$=":${thread.id}"]`).first();
    if ((await within(20000, async () => (await row.count()) > 0)) === null) throw new Error(`no sidebar row for ${thread.name}`);
    thread.row = await row.getAttribute('data-sidebar-row');
  }
}

/** Archives or deletes a thread from its row's menu in the sidebar, as a person would */
async function threadMenu(t3, thread, item) {
  const row = t3.page.locator(`${THREAD_ROW}[data-sidebar-row$=":${thread.id}"]`).first();
  await row.click({ button: 'right' });
  await t3.page.locator(`[data-testid=context-menu-item-${item}]`).click();
  // Delete asks first, and archive does when confirmThreadArchive is on
  const dialog = t3.page.locator('[role=alertdialog]').last();
  if ((await within(item === 'delete' ? 5000 : 800, () => dialog.isVisible())) !== null) {
    await dialog.getByRole('button', { name: 'Confirm' }).click();
  }
  // The menu took the focus
  if (await frameLocator(t3).isVisible()) await refocusWarp(t3);
}

/** Shells the PTY daemon runs now, by pid */
function daemonShells() {
  const daemon = daemonPid();
  return execFileSync('ps', ['-axo', 'pid=,ppid='])
    .toString()
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([, ppid]) => ppid === daemon)
    .map(([pid]) => pid);
}

const blockFile = (pane) => path.join(T3_STATE_DIR, 'warp/blocks', `${pane}.jsonl`);

/** The focused pane's shell: its pid, pane and the thread its socket carries */
async function focusedPane(t3, warp, name) {
  await refocusWarp(t3);
  const { pid, socket } = await focusedShell(t3, warp, name);
  const { pane, thread } = (await snapshot(warp)).sockets[socket];
  return { pid, pane, thread };
}

/** The control messages each pane's last socket got, as text */
async function exitsOf(warp, panes) {
  const sockets = await paneSockets(warp, panes);
  return panes.map((pane) => sockets.filter((socket) => socket.pane === pane).at(-1)?.control.map((c) => c.kind).join(',') ?? 'no socket');
}

/** PTY sockets the frame opened after `from` (an index into the probe's records) */
const socketsSince = async (warp, from) => (await snapshot(warp)).sockets.slice(from).filter((socket) => socket.path === '/api/warp/pty');

/** How many shells the daemon's log says closeThread ended, from the log's `from` byte on */
const daemonLog = path.join(T3_STATE_DIR, 'warp/daemon/pty-host.log');
const logSize = () => fs.statSync(daemonLog).size;
const closedInLog = (from) =>
  fs.readFileSync(daemonLog, 'utf8').slice(from).split('\n').filter((line) => line.includes('closing') && line.includes('of thread'));

/** Typing in the focused pane, which should run nowhere: the pid it ran in, or 'nowhere' */
async function typedIn(t3, warp, name) {
  const where = await whereTyped(t3, warp, name);
  return where ? `shell ${where.pid}` : 'nowhere';
}

/** Gives Warp the focus until it keeps it for 300 ms. T3 focuses the composer of a thread with no
 * messages, or of the draft it goes to after an archive, a moment after its route changes */
async function refocusWarp(t3) {
  for (let i = 0; i < 10; i++) {
    await frameLocator(t3).focus();
    await sleep(300);
    if ((await frameState(t3))?.focused) return;
  }
}

/** Shows a thread's Warp tabs, then gives Warp the focus again: T3 focuses the composer of a
 * thread with no messages once its route loads */
async function showFocused(chrome, t3, warp, row) {
  const panes = await showThreadTabs(chrome, t3, warp, row);
  await refocusWarp(t3);
  return panes;
}

/** The archive scenario's checks */
async function archiveChecks(chrome, made) {
  const start = await withWaits(chrome);
  await start.addInitScript(holdWarpMessages);
  const t3 = await openT3(chrome, '/', { page: start, init: recordThreadSwitches });
  const { page } = t3;
  await assertFrames(page);
  const openedShelf = await openSettledShelf(page);
  const list = (panes) => `[${panes.map((pane) => pane.slice(0, 8)).join(', ')}]`;
  const { threads: found, warp } = await visitWarpThreads(t3, (threads) => threads.length >= 1);
  if (!found.length) throw new Error('need a thread Warp runs on in the sidebar');
  const e = { ...found[0], name: 'E' };
  e.shell = await focusedPane(t3, warp, 'archive-E.txt');
  const created = await made.create(e.key, ['B', 'X1', 'X4', 'X2', 'X3']);
  await findRows(t3, created);
  const [b, x1, x4, x2, x3] = created;
  const tabId = await tabIdOf(warp);
  const layout = () => savedLayout(chrome, tabId);
  const show = (row) => showFocused(chrome, t3, warp, row);
  // Every thread's shell, with a finished block saved for it
  for (const thread of [b, x2, x3, x4, x1]) {
    thread.panes = await show(thread.row);
    thread.shell = await focusedPane(t3, warp, `archive-${thread.name}.txt`);
  }
  await within(8000, () => [x1, x2, x3, x4].every((thread) => fs.existsSync(blockFile(thread.shell.pane))));
  const controls = [e, b];
  const controlsKept = () => controls.every((thread) => alive(thread.shell.pid));
  const controlText = () => controls.map((thread) => `${thread.name}'s ${thread.shell.pid} ${alive(thread.shell.pid) ? 'alive' : 'gone'}`).join(', ');

  // 1. The shown thread X1, with a split and a closed tab that could be reopened
  await openWarpTab(t3, warp, 'Meta+d');
  const x1Split = await focusedPane(t3, warp, 'archive-X1-split.txt');
  await openWarpTab(t3, warp);
  const x1Closed = await focusedPane(t3, warp, 'archive-X1-closed.txt');
  await pressForPanes(chrome, t3, warp, 'Meta+w');
  const x1Panes = await panesOnceSaved(chrome, warp, (panes) => panes.length === 2);
  await within(8000, () => fs.existsSync(blockFile(x1Split.pane)));
  const shellsBefore = daemonShells();
  const socketsBefore = (await snapshot(warp)).sockets.length;
  const logFrom = logSize();
  await pinWarp(t3, warp, true);
  const archivedAt = Date.now();
  await threadMenu(t3, x1, 'archive');
  const x1Pids = [x1.shell.pid, x1Split.pid, x1Closed.pid];
  const ended = (await within(10000, async () => x1Pids.every((pid) => !alive(pid)))) === null ? null : Date.now() - archivedAt;
  await sleep(5000);
  await frameLocator(t3).focus();
  const shellsAfter = daemonShells();
  const started = shellsAfter.filter((pid) => !shellsBefore.includes(pid));
  const newSockets = await socketsSince(warp, socketsBefore);
  const exits = await exitsOf(warp, [x1.shell.pane, x1Split.pane]);
  expect("the shown thread's shells end with it, the closed tab's too",
    ended !== null && exits.every((kinds) => /thread_clos,exited$/.test(kinds)),
    `${x1Pids.join(', ')} ${ended === null ? 'not all ended in 10 s' : `ended ${ended} ms after the menu click`}, panes got ${exits.join(' and ')}. Daemon log: ${closedInLog(logFrom).map((line) => line.replace(/^\S+ /, '')).join('; ') || 'nothing'}`);
  const savedX1 = await layout();
  expect('its tabs stay and no shell starts',
    started.length === 0 && newSockets.length === 0 && savedX1?.activeGroup === x1.key && samePanes(windowPanes(savedX1.windows[0]), x1Panes),
    `5 s after: ${started.length} new shells in the daemon, ${newSockets.length} new sockets in the page, shown ${savedX1?.activeGroup === x1.key ? 'X1' : savedX1?.activeGroup} ${list(windowPanes(savedX1?.windows[0]))}, was ${list(x1Panes)}`);
  await frameLocator(t3).focus();
  await page.screenshot({ path: path.join(OUT_DIR, 'archive-shown.png') });
  const deadTyping = await typedIn(t3, warp, 'archive-X1-dead.txt');
  expect('typing in a dead pane runs nowhere', deadTyping === 'nowhere', `typing ran ${deadTyping}. Banner in ${path.join(OUT_DIR, 'archive-shown.png')}`);
  // 5. Its undo entries are gone: reopen closed tab brings back nothing
  const reopened = await pressForPanes(chrome, t3, warp, 'Meta+Shift+t');
  expect('reopen closed tab in the archived thread brings nothing back', samePanes(reopened, x1Panes) && !reopened.includes(x1Closed.pane),
    `after reopen ${list(reopened)}, the closed tab was ${list([x1Closed.pane])}`);
  // Cmd+T still opens a working shell, which then exits so only dead tabs are left
  const tabAt = (await snapshot(warp)).sockets.length;
  await openWarpTab(t3, warp);
  const x1New = await focusedPane(t3, warp, 'archive-X1-new.txt');
  expect('Cmd+T still opens a working shell', x1New.thread === x1.key && alive(x1New.pid) && (await socketsSince(warp, tabAt)).length === 1,
    `shell ${x1New.pid} on thread ${x1New.thread === x1.key ? 'X1' : x1New.thread}, ${round((Date.now() - archivedAt) / 1000)} s after the archive`);
  await startInFocusedPane(t3, warp, 'exit');
  await within(10000, async () => !alive(x1New.pid));
  await panesOnceSaved(chrome, warp, (panes) => samePanes(panes, x1Panes));

  // Away and back. Back needs an unarchive, since T3 has no route to an archived thread
  await pinWarp(t3, warp, false);
  const awayFrom = (await snapshot(warp)).sockets.length;
  const panesB = await show(b.row);
  let savedAway = null;
  await within(8000, async () => {
    savedAway = await layout();
    return savedAway?.activeGroup === b.key && !savedAway.groups?.[x1.key];
  });
  const typedB = await whereTyped(t3, warp, 'archive-B-1.txt');
  expect('switching away deletes the dead set and starts nothing',
    !savedAway?.groups?.[x1.key] && samePanes(panesB, b.panes) && typedB?.pid === b.shell.pid && (await socketsSince(warp, awayFrom)).every((s) => s.thread !== x1.key),
    `groups ${Object.keys(savedAway?.groups ?? {}).includes(x1.key) ? 'still have' : 'no longer have'} X1, B ${list(panesB)} typing ran in ${typedB?.pid ?? 'nothing'} (B's ${b.shell.pid})`);
  await t3Dispatch(chrome, { type: 'thread.unarchive', threadId: x1.id });
  await findRows(t3, [x1]);
  const waitsBefore = await waitsOf(warp);
  const backX1 = await show(x1.row);
  const freshX1 = await focusedPane(t3, warp, 'archive-X1-back.txt');
  const waitsBack = (await waitsOf(warp)) - waitsBefore;
  expect('back after an unarchive, the thread gets one fresh tab',
    backX1.length === 1 && !x1Panes.includes(backX1[0]) && freshX1.thread === x1.key && !x1Pids.includes(freshX1.pid),
    `X1 ${list(backX1)}, was ${list(x1Panes)}, typing ran in ${freshX1.pid} on ${freshX1.thread === x1.key ? 'X1' : freshX1.thread}, ${waitText(waitsBack)}`);

  // 4. A tab split after the archive keeps its new pane
  await show(x4.row);
  await openWarpTab(t3, warp, 'Meta+d');
  const x4Split = await focusedPane(t3, warp, 'archive-X4-split.txt');
  await pinWarp(t3, warp, true);
  await threadMenu(t3, x4, 'archive');
  const x4Ended = await within(10000, async () => !alive(x4.shell.pid) && !alive(x4Split.pid));
  // T3 has moved to a new draft and focused its composer
  await refocusWarp(t3);
  const newAt = (await snapshot(warp)).sockets.length;
  await openWarpTab(t3, warp, 'Meta+d');
  const x4New = await focusedPane(t3, warp, 'archive-X4-new.txt');
  const mixed = await panesOnceSaved(chrome, warp, (panes) => panes.length === 3);
  expect('a pane opened in a dead tab after the archive works',
    x4Ended !== null && x4New.thread === x4.key && mixed.includes(x4New.pane) && (await socketsSince(warp, newAt)).length === 1,
    `X4's ${x4.shell.pid} and ${x4Split.pid} ${x4Ended === null ? 'not ended' : 'ended'}, new pane's shell ${x4New.pid}, tab ${list(mixed)}`);
  await pinWarp(t3, warp, false);
  await show(b.row);
  let keptX4 = null;
  await within(8000, async () => {
    keptX4 = (await layout())?.groups?.[x4.key];
    return windowPanes(keptX4).length === 1;
  });
  await t3Dispatch(chrome, { type: 'thread.unarchive', threadId: x4.id });
  await findRows(t3, [x4]);
  const backX4 = await show(x4.row);
  const typedX4 = await whereTyped(t3, warp, 'archive-X4-back.txt');
  expect('switching away and back keeps that tab with only the new pane',
    samePanes(windowPanes(keptX4), [x4New.pane]) && samePanes(backX4, [x4New.pane]) && typedX4?.pid === x4New.pid && (keptX4?.tabs?.length ?? 0) === 1,
    `X4's group ${tabTrees(keptX4)} while hidden, back ${list(backX4)}, typing ran in ${typedX4?.pid ?? 'nothing'} (the new pane's ${x4New.pid})`);

  // 2. A hidden live thread, X2, with a closed tab that could be reopened (5)
  const panesX2 = await show(x2.row);
  await openWarpTab(t3, warp);
  const x2Closed = await focusedPane(t3, warp, 'archive-X2-closed.txt');
  await panesOnceSaved(chrome, warp, (panes) => panes.length === 2);
  await pressForPanes(chrome, t3, warp, 'Meta+w');
  const panesB2 = await show(b.row);
  const hiddenFrom = (await snapshot(warp)).sockets.length;
  const hiddenLog = logSize();
  const hiddenAt = Date.now();
  await threadMenu(t3, x2, 'archive');
  const x2Ended = (await within(10000, async () => !alive(x2.shell.pid) && !alive(x2Closed.pid))) === null ? null : Date.now() - hiddenAt;
  let savedHidden = null;
  const goneIn = await within(8000, async () => {
    savedHidden = await layout();
    return savedHidden && !savedHidden.groups?.[x2.key];
  });
  await sleep(3000);
  const typedB2 = await whereTyped(t3, warp, 'archive-B-2.txt');
  expect("a hidden thread's shells die and its set is deleted",
    x2Ended !== null && goneIn !== null && samePanes(await shownPanes(chrome, warp), panesB2) && typedB2?.pid === b.shell.pid && (await socketsSince(warp, hiddenFrom)).length === 0,
    `X2's ${x2.shell.pid} and closed tab's ${x2Closed.pid} ${x2Ended === null ? 'not ended' : `ended in ${x2Ended} ms`}, its group ${goneIn === null ? 'still saved' : 'gone'}. B typing ran in ${typedB2?.pid ?? 'nothing'}. Daemon log: ${closedInLog(hiddenLog).map((line) => line.replace(/^\S+ /, '')).join('; ') || 'nothing'}`);
  const reopenB = await pressForPanes(chrome, t3, warp, 'Meta+Shift+t');
  expect('reopen closed tab in another thread brings nothing from it', samePanes(reopenB, panesB2),
    `B ${list(panesB2)}, after reopen ${list(reopenB)}`);
  await t3Dispatch(chrome, { type: 'thread.unarchive', threadId: x2.id });
  await findRows(t3, [x2]);
  const waitsBefore2 = await waitsOf(warp);
  const shownAt = await pageNow(warp);
  const backX2 = await show(x2.row);
  const freshX2 = await focusedPane(t3, warp, 'archive-X2-back.txt');
  const waitsX2 = (await waitsOf(warp)) - waitsBefore2;
  const x2Sockets = (await snapshot(warp)).sockets.filter((socket) => socket.created > shownAt && socket.path === '/api/warp/pty');
  const reopenX2 = await pressForPanes(chrome, t3, warp, 'Meta+Shift+t');
  expect('shown again, it gets one fresh tab, and reopen brings nothing back',
    backX2.length === 1 && !panesX2.includes(backX2[0]) && freshX2.thread === x2.key && x2Sockets.length === 1 && samePanes(reopenX2, backX2),
    `X2 ${list(backX2)}, was ${list(panesX2)}, typing ran in ${freshX2.pid}, ${waitText(waitsX2)}, ${x2Sockets.length} sockets opened, after reopen ${list(reopenX2)}`);

  // Delete, from the sidebar, of a hidden thread
  await show(b.row);
  const deleteLog = logSize();
  const deletedAt = Date.now();
  await threadMenu(t3, x3, 'delete');
  const x3Ended = (await within(10000, async () => !alive(x3.shell.pid))) === null ? null : Date.now() - deletedAt;
  await within(8000, async () => !(await layout())?.groups?.[x3.key]);
  const x3Group = (await layout())?.groups?.[x3.key];
  expect("deleting a thread ends its shells and deletes its set",
    x3Ended !== null && !x3Group,
    `X3's ${x3.shell.pid} ${x3Ended === null ? 'not ended' : `ended in ${x3Ended} ms`}, its group ${x3Group ? 'still saved' : 'gone'}. Daemon log: ${closedInLog(deleteLog).map((line) => line.replace(/^\S+ /, '')).join('; ') || 'nothing'}`);

  // Blocks of every pane that died with its thread are gone; the new panes' stay
  const deadPanes = [x1.shell.pane, x1Split.pane, x1Closed.pane, x4.shell.pane, x4Split.pane, x2.shell.pane, x2Closed.pane, x3.shell.pane];
  const kept = deadPanes.filter((pane) => fs.existsSync(blockFile(pane)));
  expect("the closed threads' blocks are gone", kept.length === 0,
    `${deadPanes.length - kept.length} of ${deadPanes.length} panes' blocks deleted${kept.length ? `, left: ${list(kept)}` : ''}; the new pane's ${fs.existsSync(blockFile(x4New.pane)) ? 'kept' : 'missing'}`);

  // 8. Other threads kept their shells throughout
  const typedE = await (async () => {
    await show(e.row);
    return whereTyped(t3, warp, 'archive-E-end.txt');
  })();
  expect('other threads keep their shells', controlsKept() && typedE?.pid === e.shell.pid, `${controlText()}, typing in E ran in ${typedE?.pid ?? 'nothing'}`);

  if (openedShelf && (await page.locator('[data-testid=sidebar-settled-shelf-toggle]').getAttribute('aria-expanded')) === 'true') {
    await page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  }
  await page.close();
  return { tabId, threads: [e, ...created].map(({ name, key, shell }) => ({ name, key, pid: shell?.pid })) };
}

/** Opens a T3 page and visits the first thread Warp runs on, E, with a shell in it */
async function openWithControl(chrome, { page, init } = {}) {
  const t3 = await openT3(chrome, '/', { page: page ?? (await withWaits(chrome)), init: init ?? recordThreadSwitches });
  await assertFrames(t3.page);
  const openedShelf = await openSettledShelf(t3.page);
  const { threads, warp } = await visitWarpThreads(t3, (threads) => threads.length >= 1);
  if (!threads.length) throw new Error('need a thread Warp runs on in the sidebar');
  const e = { ...threads[0], name: 'E' };
  await refocusWarp(t3);
  e.shell = await focusedPane(t3, warp, `archive-E-${crypto.randomBytes(2).toString('hex')}.txt`);
  return { t3, warp, e, openedShelf };
}

async function closeShelf(page, openedShelf) {
  if (openedShelf && (await page.locator('[data-testid=sidebar-settled-shelf-toggle]').getAttribute('aria-expanded')) === 'true') {
    await page.locator('[data-testid=sidebar-settled-shelf-toggle]').click();
  }
}

/** The archivetabs scenario's checks */
async function archiveTabsChecks(chrome, made) {
  const one = await openWithControl(chrome);
  const { t3, warp, e } = one;
  const created = await made.create(e.key, ['X', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6']);
  await findRows(t3, created);
  const [x, ...fillers] = created;
  const tabId = await tabIdOf(warp);
  // X with a shell and a block in the first browser tab, then six more threads unload it
  await showFocused(chrome, t3, warp, x.row);
  x.one = await focusedPane(t3, warp, 'archivetabs-X1.txt');
  for (const thread of fillers) {
    await showFocused(chrome, t3, warp, thread.row);
    thread.shell = await focusedPane(t3, warp, `archivetabs-${thread.name}.txt`);
  }
  let saved = null;
  await within(8000, async () => {
    saved = await savedLayout(chrome, tabId);
    return saved?.groups?.[x.key]?.unloaded === true;
  });
  const xSockets = (await paneSockets(warp, [x.one.pane])).filter((socket) => socket.closed === null);
  expect('X is unloaded in the first browser tab', saved?.groups?.[x.key]?.unloaded === true && xSockets.length === 0 && alive(x.one.pid),
    `X's group ${saved?.groups?.[x.key]?.unloaded ? 'unloaded' : 'not unloaded'}, ${xSockets.length} open sockets for its pane, its shell ${x.one.pid} ${alive(x.one.pid) ? 'alive' : 'gone'}`);

  // A second browser tab has X live, and hidden behind E
  const two = await openWithControl(chrome);
  await findRows(two.t3, created);
  await showFocused(chrome, two.t3, two.warp, x.row);
  x.two = await focusedPane(two.t3, two.warp, 'archivetabs-X2.txt');
  await showFocused(chrome, two.t3, two.warp, two.e.row);
  const tabId2 = await tabIdOf(two.warp);
  const panes = [x.one.pane, x.two.pane];
  await within(8000, () => panes.every((pane) => fs.existsSync(blockFile(pane))));
  const blocksBefore = panes.filter((pane) => fs.existsSync(blockFile(pane))).length;

  const fromOne = (await snapshot(warp)).sockets.length;
  const logFrom = logSize();
  const archivedAt = Date.now();
  await threadMenu(two.t3, x, 'archive');
  const ended = (await within(10000, async () => !alive(x.one.pid) && !alive(x.two.pid))) === null ? null : Date.now() - archivedAt;
  const blocksGone = await within(10000, async () => panes.every((pane) => !fs.existsSync(blockFile(pane))));
  let saved2 = null;
  await within(8000, async () => {
    saved2 = await savedLayout(chrome, tabId2);
    return saved2 && !saved2.groups?.[x.key];
  });
  await sleep(3000);
  const reconnects = (await socketsSince(warp, fromOne)).length;
  expect('archived, its shells die in both browser tabs',
    ended !== null && reconnects === 0 && !saved2?.groups?.[x.key],
    `the unloaded tab's ${x.one.pid} and the live tab's ${x.two.pid} ${ended === null ? 'not both ended' : `ended ${ended} ms after the menu click`}. The first tab opened ${reconnects} sockets after, the second tab's group ${saved2?.groups?.[x.key] ? 'still saved' : 'gone'}. Daemon log: ${closedInLog(logFrom).map((line) => line.replace(/^\S+ /, '')).join('; ') || 'nothing'}`);
  expect('and its blocks are gone', blocksBefore === 2 && blocksGone !== null,
    `${blocksBefore} of 2 panes had blocks before, ${panes.filter((pane) => fs.existsSync(blockFile(pane))).length} after`);
  const others = [e, two.e, ...fillers];
  const gone = others.filter((thread) => !alive(thread.shell.pid));
  expect('other threads keep their shells', gone.length === 0,
    `${others.length} shells${gone.length ? `, gone: ${gone.map((thread) => `${thread.name} ${thread.shell.pid}`).join(', ')}` : ', all alive'}`);
  await closeShelf(two.t3.page, two.openedShelf);
  await two.t3.page.close();
  await closeShelf(t3.page, one.openedShelf);
  await t3.page.close();
  return { tabId, tabId2, x: { key: x.key, pids: [x.one.pid, x.two.pid] } };
}

/** For addInitScript in Warp's frame: keeps every WebSocket it opens in `window.__benchSockets`, so
 * the bench can drop one as a network would */
const keepSockets = () => {
  if (window.parent === window || window.__benchSockets) return;
  if (!location.pathname.startsWith('/api/warp/') && location.href !== 'about:blank') return;
  window.__benchSockets = [];
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(...args) {
      super(...args);
      window.__benchSockets.push(this);
    }
  };
};

/** The archiveoffline scenario's checks */
async function archiveOfflineChecks(chrome, made) {
  const start = await withWaits(chrome);
  await start.addInitScript(holdWarpMessages);
  await start.addInitScript(keepSockets);
  const { t3, warp, e, openedShelf } = await openWithControl(chrome, { page: start });
  const { page } = t3;
  const messages = [];
  page.on('console', (message) => messages.push(message.text().slice(0, 200)));
  const [x] = await made.create(e.key, ['X']);
  await findRows(t3, [x]);
  await showFocused(chrome, t3, warp, x.row);
  x.shell = await focusedPane(t3, warp, 'archiveoffline-X.txt');

  // Offline, then the pane's socket drops. Chrome's offline emulation fails new connections
  await t3.cdp.send('Network.enable');
  await t3.cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await sleep(1000);
  const dropped = await warp.frame.evaluate((pane) => {
    const open = window.__benchSockets.filter((ws) => ws.url.includes('/api/warp/pty') && ws.url.includes(`pane=${pane}`) && ws.readyState === 1);
    for (const ws of open) ws.close();
    return open.length;
  }, x.shell.pane);
  // Reconnects ask for the shell by `session=`, without `pane=`. Only X's socket dropped
  const droppedAt = (await snapshot(warp)).sockets.length;
  await sleep(1000);
  const logFrom = logSize();
  const archivedAt = Date.now();
  // The page is offline, so the archive goes out over T3's RPC from here
  await t3Dispatch(chrome, { type: 'thread.archive', threadId: x.id });
  const ended = (await within(10000, async () => !alive(x.shell.pid))) === null ? null : Date.now() - archivedAt;
  await sleep(5000);
  const offlineTries = (await snapshot(warp)).sockets.slice(droppedAt).filter((socket) => socket.session !== null).length;
  const offlineFrom = (await snapshot(warp)).sockets.length;
  // Back online, with Warp kept on X, since T3 then leaves the archived thread's route
  await pinWarp(t3, warp, true);
  const onlineAt = Date.now();
  const messagesFrom = messages.length;
  await t3.cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  const replayed = await within(15000, async () =>
    (await snapshot(warp)).sockets.slice(offlineFrom).some((socket) => socket.session !== null && socket.control.some((c) => c.kind === 'exited')));
  await sleep(30000);
  const after = (await snapshot(warp)).sockets.slice(offlineFrom).filter((socket) => socket.path === '/api/warp/pty');
  const forX = after.filter((socket) => socket.session !== null || socket.pane === x.shell.pane);
  const refused = fs.readFileSync(daemonLog, 'utf8').slice(logFrom).split('\n').filter((line) => line.includes('no session'));
  expect("a pane whose socket was down gets the exit from the daemon's replay",
    dropped === 1 && ended !== null && replayed !== null && forX.length >= 1 && forX.every((socket) => socket.session !== null && socket.open !== null && socket.closed !== null) && forX.at(-1).control.map((c) => c.kind).join() === 'thread_clos,exited',
    `dropped ${dropped} open socket while offline, shell ${x.shell.pid} ${ended === null ? 'not ended' : `ended ${ended} ms after the archive`}, ${offlineTries} reconnects tried while offline. Online: the exit came ${replayed === null ? 'never' : `${replayed} ms after`}, on ${forX.length} reattaches (${forX.map((socket) => `${socket.session ? 'session' : 'new'}: ${socket.control.map((c) => c.kind).join(',')}`).join('; ')})`);
  const consoleAfter = messages.slice(messagesFrom);
  expect('nothing retries against a 404 for 30 s', forX.length === 1 && refused.length === 0 && after.length === forX.length,
    `${forX.length} sockets for the pane and ${after.length - forX.length} others in the ${round((Date.now() - onlineAt) / 1000)} s after going online, ${refused.length} "no session" lines in the daemon's log, ${consoleAfter.length} console messages, ${consoleAfter.filter((text) => text.includes('remote_tty')).length} from remote_tty (${[...new Set(consoleAfter.filter((text) => text.includes('remote_tty')).map((text) => text.replace(/%c/g, '').slice(0, 90)))].join(' | ') || 'none'})`);
  await refocusWarp(t3);
  await page.screenshot({ path: path.join(OUT_DIR, 'archive-offline.png') });
  const typing = await typedIn(t3, warp, 'archiveoffline-dead.txt');
  expect('the pane shows the exit and takes no typing', typing === 'nowhere' && alive(e.shell.pid),
    `typing ran ${typing}, banner in ${path.join(OUT_DIR, 'archive-offline.png')}. E's ${e.shell.pid} ${alive(e.shell.pid) ? 'alive' : 'gone'}`);
  await pinWarp(t3, warp, false);
  await closeShelf(page, openedShelf);
  await page.close();
  return { x: { key: x.key, pid: x.shell.pid } };
}

/** The archivehup scenario's checks */
async function archiveHupChecks(chrome, made) {
  const start = await withWaits(chrome);
  await start.addInitScript(holdWarpMessages);
  const { t3, warp, e, openedShelf } = await openWithControl(chrome, { page: start });
  const { page } = t3;
  // zsh runs its own trap only once a foreground child ends, so the first waits on short sleeps.
  // The last is a program of its own, which zsh's SIGHUP passes on to
  const variants = [
    { name: 'X', label: 'zsh trap between short sleeps', marker: 'bye-42-zmark', command: "trap 'echo bye-$((40+2))-zmark; exit' HUP; while :; do sleep 0.2; done" },
    { name: 'Y', label: 'zsh trap, foreground sleep 1000', killed: true, marker: 'bye-42-fgmark', command: "trap 'echo bye-$((40+2))-fgmark; exit' HUP; sleep 1000" },
    { name: 'Z', label: 'a child program with a SIGHUP handler', marker: 'bye-42-pymark',
      command: `python3 -c "import signal,sys,time; signal.signal(signal.SIGHUP, lambda *a: (print('bye-%d-pymark' % 42, flush=True), sys.exit(0))); time.sleep(1000)"` },
  ];
  const threads = await made.create(e.key, variants.map((v) => v.name));
  await findRows(t3, threads);
  for (const [i, thread] of threads.entries()) {
    const { marker, command } = variants[i];
    await showFocused(chrome, t3, warp, thread.row);
    thread.shell = await focusedPane(t3, warp, `archivehup-${thread.name}.txt`);
    // The typed command echoes `$((40+2))`, so only the trap's output holds the marker
    await warp.frame.evaluate((marker) => (window.__benchWatch = [marker]), marker);
    await startInFocusedPane(t3, warp, command);
    await sleep(1000);
    await pinWarp(t3, warp, true);
    const archivedAt = Date.now();
    await t3Dispatch(chrome, { type: 'thread.archive', threadId: thread.id });
    const ended = (await within(10000, async () => !alive(thread.shell.pid))) === null ? null : Date.now() - archivedAt;
    await sleep(3000);
    const socket = (await snapshot(warp)).sockets.filter((s) => s.pane === thread.shell.pane).at(-1);
    const shot = path.join(OUT_DIR, `archive-hup-${thread.name}.png`);
    await refocusWarp(t3);
    await page.screenshot({ path: shot });
    const kinds = socket?.control.map((c) => c.kind).join(',') ?? 'no socket';
    const seen = socket?.watched[marker] ?? 0;
    expect(`${variants[i].label}: ${variants[i].killed ? 'SIGKILL after 2 s, then the banner' : 'the last output reaches the pane before the banner'}`,
      ended !== null && /thread_clos,exited$/.test(kinds) && (variants[i].killed ? ended >= 1900 && seen === 0 : seen === 1),
      `shell ${thread.shell.pid} ${ended === null ? 'not ended in 10 s' : `ended ${ended} ms after the archive`}, marker seen ${seen} times on the pane's socket, then ${kinds}. Screenshot ${shot}`);
    await pinWarp(t3, warp, false);
    await showFocused(chrome, t3, warp, e.row);
  }
  await closeShelf(page, openedShelf);
  await page.close();
}

/** The archiveold scenario's checks, against a T3 serving a Warp bundle from before archive support */
async function archiveOldChecks(chrome, made) {
  const { t3, warp, e, openedShelf } = await openWithControl(chrome);
  const { page } = t3;
  const unknown = [];
  page.on('console', (message) => {
    if (/unknown text message|thread_closed/i.test(message.text())) unknown.push(message.text().slice(0, 160));
  });
  const list = (panes) => `[${panes.map((pane) => pane.slice(0, 8)).join(', ')}]`;
  const [x, y] = await made.create(e.key, ['X', 'Y']);
  await findRows(t3, [x, y]);
  const tabId = await tabIdOf(warp);
  console.log(`PTY daemon ${daemonPid()}`);
  // Y hidden and live, X shown
  y.panes = await showFocused(chrome, t3, warp, y.row);
  y.shell = await focusedPane(t3, warp, 'archiveold-Y.txt');
  await showFocused(chrome, t3, warp, x.row);
  x.shell = await focusedPane(t3, warp, 'archiveold-X.txt');

  // The shown thread: its pane closes, and its last tab is replaced by a new shell, as before
  const from = (await snapshot(warp)).sockets.length;
  await threadMenu(t3, x, 'archive');
  const ended = await within(10000, async () => !alive(x.shell.pid));
  const fresh = await within(15000, async () => (await socketsSince(warp, from)).some((socket) => socket.thread === x.key && socket.control.some((c) => c.kind === 'session')));
  await sleep(2000);
  const opened = await socketsSince(warp, from);
  const exits = await exitsOf(warp, [x.shell.pane]);
  expect("an older Warp closes the shown thread's pane and opens a new shell, as before",
    ended !== null && /exited/.test(exits[0]) && fresh !== null && opened.filter((socket) => socket.thread === x.key).length === 1,
    `X's ${x.shell.pid} ${ended === null ? 'not ended' : 'ended'}, its pane got ${exits[0]}. ${opened.length} new sockets: ${opened.map((socket) => `${socket.thread === x.key ? 'X' : socket.thread} ${socket.control.map((c) => c.kind).join(',')}`).join('; ') || 'none'}`);

  // A hidden thread: its tab closes
  await showFocused(chrome, t3, warp, e.row);
  const hiddenFrom = (await snapshot(warp)).sockets.length;
  await threadMenu(t3, y, 'archive');
  const yEnded = await within(10000, async () => !alive(y.shell.pid));
  let saved = null;
  await within(8000, async () => {
    saved = await savedLayout(chrome, tabId);
    return !samePanes(windowPanes(saved?.groups?.[y.key]), y.panes);
  });
  await sleep(2000);
  const yExits = await exitsOf(warp, [y.shell.pane]);
  expect("an older Warp closes a hidden thread's tab and starts nothing",
    yEnded !== null && /exited/.test(yExits[0]) && (await socketsSince(warp, hiddenFrom)).length === 0 && windowPanes(saved?.groups?.[y.key]).length === 0,
    `Y's ${y.shell.pid} ${yEnded === null ? 'not ended' : 'ended'}, its pane got ${yExits[0]}, its group ${list(windowPanes(saved?.groups?.[y.key]))} (was ${list(y.panes)})`);
  const typedE = await whereTyped(t3, warp, 'archiveold-E.txt');
  expect('other threads keep their shells', typedE?.pid === e.shell.pid,
    `typing in E ran in ${typedE?.pid ?? 'nothing'} (E's ${e.shell.pid}). Console lines about the unknown message: ${unknown.length ? unknown.slice(0, 2).join(' | ') : 'none'}`);
  await closeShelf(page, openedShelf);
  await page.close();
  return { daemon: daemonPid(), x: x.key, y: y.key };
}

/** For addInitScript in T3's page: records the Warp frame's warp-ready and warp-thread-shown
 * messages as T3 gets them */
const recordFrameMessages = () => {
  if (window.parent !== window) return;
  window.__frameMessages = [];
  window.addEventListener('message', (e) => {
    if (!['warp-ready', 'warp-thread-shown'].includes(e.data?.type)) return;
    const epoch = performance.timeOrigin + performance.now();
    window.__frameMessages.push({ type: e.data.type, key: e.data.key ?? null, tabId: e.data.tabId ?? null, t: performance.now(), epoch });
  });
};
const frameMessages = (t3) => t3.page.evaluate(() => window.__frameMessages);

/** The page's draft list and tab id, from its sessionStorage */
const draftList = (t3) => t3.page.evaluate(() => JSON.parse(sessionStorage.getItem('warp:drafts') ?? '[]'));
const pageTabId = (t3) => t3.page.evaluate(() => sessionStorage.getItem('warp:tab-id'));

/** Records each draft close the page asks T3's server for: the thread, the page it sends, when,
 * and the answer's status */
function watchCloses(page) {
  const closes = [];
  page.on('request', (request) => {
    const match = /^\/api\/warp\/drafts\/([^/]+)\/close$/.exec(new URL(request.url()).pathname);
    if (!match) return;
    const close = { thread: decodeURIComponent(match[1]), page: JSON.parse(request.postData() ?? '{}').page, t: Date.now(), status: null };
    closes.push(close);
    request.response().then(
      (response) => (close.status = response?.status() ?? 0),
      () => (close.status = 0),
    );
  });
  return closes;
}

/** Asks T3's server to close a draft's shells in one browser tab, as T3's client does */
async function closeDraftRoute(chrome, key, page) {
  const response = await fetch(`${T3_ORIGIN}/api/warp/drafts/${encodeURIComponent(key)}/close`, {
    method: 'POST',
    headers: { cookie: await t3Cookie(chrome), origin: T3_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ page }),
  });
  return response.status;
}

const COMPOSER_DRAFTS_KEY = 't3code:composer-drafts:v1';

/** Opens a new draft with the chat header's "New thread in <project>" button, from a thread or
 * draft in that project, and returns it with its thread id, which Warp keys it by */
async function newDraft(t3, project) {
  const before = t3.page.url();
  await t3.page.getByLabel(`New thread in ${project.title}`, { exact: true }).click();
  await t3.page.waitForURL((url) => url.toString() !== before && url.pathname.startsWith('/draft/'), { timeout: 10000 });
  return draftAt(t3);
}

/** The draft the page shows, with its thread id from the saved draft store */
async function draftAt(t3) {
  const draftId = decodeURIComponent(new URL(t3.page.url()).pathname.split('/')[2]);
  const key = await t3.page.evaluate(
    async ([draftId, storeKey]) => {
      for (let i = 0; i < 50; i++) {
        const id = JSON.parse(localStorage.getItem(storeKey) ?? '{}').state?.draftThreadsByThreadKey?.[draftId]?.threadId;
        if (id) return id;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return null;
    },
    [draftId, COMPOSER_DRAFTS_KEY],
  );
  if (!key) throw new Error(`draft ${draftId} has no saved session`);
  return { draftId, key, url: t3.page.url() };
}

/** Shows Warp on the draft the page shows and waits for the host page to report it shown.
 * Returns the time from T3's warp-thread to warp-thread-shown, and from the latter to the draft
 * being listed */
async function showDraftWarp(t3, draft, { fresh = false } = {}) {
  // A page opened on the draft may show it before Warp's tab is clicked
  const from = fresh ? 0 : (await frameMessages(t3)).length;
  await showWarp(t3);
  const warp = await attachWarpFrame(t3, { prompt: false });
  let shown = null;
  await within(15000, async () => {
    shown = (await frameMessages(t3)).slice(from).find((m) => m.type === 'warp-thread-shown' && m.key === draft.key) ?? null;
    return shown !== null;
  });
  if (shown === null) throw new Error(`Warp never reported ${draft.name} shown`);
  const listed = await within(5000, async () => (await draftList(t3)).includes(draft.key));
  const told = await warp.frame.evaluate((key) => window.__threadMessages?.findLast((m) => m.key === key)?.epoch ?? null, draft.key);
  return { wait: told === null ? null : Math.round(shown.epoch - told), listed };
}

/** Opens a draft from its sidebar row and shows Warp, focused */
async function gotoDraft(t3, draft) {
  await draftRow(t3, draft).click();
  await t3.page.waitForURL((url) => url.pathname.includes(draft.draftId), { timeout: 10000 });
  await showWarp(t3);
  await refocusWarp(t3);
}

const draftRow = (t3, draft) => t3.page.locator(`[data-testid=sidebar-draft-row][data-sidebar-row="draft:${draft.draftId}"]`);
/** The text a draft's sidebar row shows, or null with no row */
const rowText = async (t3, draft) => ((await draftRow(t3, draft).count()) ? (await draftRow(t3, draft).innerText()).replace(/\s+/g, ' ').trim() : null);

/** Discards a draft with its sidebar row's X, as a person would, and returns when */
async function discardDraft(t3, draft) {
  const row = draftRow(t3, draft);
  await row.hover();
  const at = Date.now();
  await row.getByLabel('Discard draft').click();
  return at;
}

const undoDiscard = (t3) => t3.page.locator('button', { hasText: /undo$/i }).first().click();

/** Opens a page in the bench Chrome with T3's frame messages and Warp's thread messages recorded,
 * and its draft closes watched */
async function openDraftPage(chrome, route, { page: given, before } = {}) {
  const page = given ?? (await openBackgroundPage(chrome, chrome.browser.contexts()[0]));
  if (before) await page.addInitScript(before.fn, before.arg);
  await page.addInitScript(recordFrameMessages);
  const closes = watchCloses(page);
  const t3 = await openT3(chrome, route, { page, init: recordThreadSwitches });
  return { t3, closes };
}

/** The page's two warp-ready messages since `from`: the first without a tab id, the second with
 * the one its sessionStorage holds */
async function readyText(t3, from = 0) {
  await within(10000, async () => (await frameMessages(t3)).slice(from).filter((m) => m.type === 'warp-ready').length >= 2);
  const ready = (await frameMessages(t3)).slice(from).filter((m) => m.type === 'warp-ready');
  const tabId = await pageTabId(t3);
  return { ok: ready.length === 2 && ready[0].tabId === null && ready[1].tabId === tabId, text: `warp-ready ${ready.map((m) => m.tabId ?? 'without an id').join(', then ')}, sessionStorage ${tabId}`, tabId: ready[1]?.tabId ?? null };
}

/** Creates throwaway projects in folders under BENCH_OUT_DIR, with threads, and removes them and
 * the bench Chrome's drafts in them at the end */
async function withDraftProjects(chrome, run) {
  const label = crypto.randomBytes(2).toString('hex');
  const projects = [];
  const threadIds = [];
  const made = {
    label,
    async project(name) {
      const project = { name, id: crypto.randomUUID(), title: `bench drafts ${label} ${name}`, root: path.join(OUT_DIR, `drafts-${label}-${name}`) };
      await t3Rpc(chrome, 'projects.mutate', {
        type: 'project.create',
        commandId: crypto.randomUUID(),
        projectId: project.id,
        title: project.title,
        workspaceRoot: project.root,
        createWorkspaceRootIfMissing: true,
      });
      projects.push(project);
      return project;
    },
    /** A thread in `project` with the model of the existing thread `from` */
    async thread(project, name, from) {
      const { thread } = await t3Rpc(chrome, 'orchestration.getThreadProjection', { threadId: from });
      const id = crypto.randomUUID();
      await t3Dispatch(chrome, {
        type: 'thread.create',
        createdBy: 'user',
        creationSource: 'web',
        threadId: id,
        projectId: project.id,
        title: `bench drafts ${label} ${name}`,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        branch: null,
        worktreePath: null,
      });
      threadIds.push(id);
      return { name, id, key: id };
    },
    /** A thread made outside `thread`, like a sent draft, to delete at the end */
    adopt: (id) => threadIds.push(id),
  };
  try {
    return await run(made);
  } finally {
    for (const page of chrome.browser.contexts()[0].pages()) {
      if (page.url().startsWith(T3_ORIGIN) || page.url() === 'about:blank') await page.close().catch(() => {});
    }
    for (const id of threadIds) await t3Dispatch(chrome, { type: 'thread.delete', threadId: id }).catch(() => {});
    // Drafts the run left in the projects, from a static page on the origin so no T3 page saves
    // its store meanwhile
    const page = await openBackgroundPage(chrome, chrome.browser.contexts()[0]);
    await page.goto(`${T3_ORIGIN}/api/warp/bundle/assets/client/wasm/warp.js`);
    const left = await page.evaluate(
      ([storeKey, projectIds]) => {
        const saved = JSON.parse(localStorage.getItem(storeKey) ?? 'null');
        if (!saved?.state) return [];
        const { draftThreadsByThreadKey = {}, draftsByThreadKey = {}, logicalProjectDraftThreadKeyByLogicalProjectKey = {} } = saved.state;
        const ours = Object.keys(draftThreadsByThreadKey).filter((key) => projectIds.includes(draftThreadsByThreadKey[key].projectId));
        for (const key of ours) {
          delete draftThreadsByThreadKey[key];
          delete draftsByThreadKey[key];
        }
        for (const [logical, key] of Object.entries(logicalProjectDraftThreadKeyByLogicalProjectKey)) {
          if (ours.includes(key)) delete logicalProjectDraftThreadKeyByLogicalProjectKey[logical];
        }
        if (ours.length) localStorage.setItem(storeKey, JSON.stringify(saved));
        return ours;
      },
      [COMPOSER_DRAFTS_KEY, projects.map((project) => project.id)],
    );
    await page.close();
    if (left.length) console.log(`removed ${left.length} draft(s) the run left in its projects: ${left.join(', ')}`);
    for (const project of projects) {
      await t3Rpc(chrome, 'projects.mutate', { type: 'project.delete', commandId: crypto.randomUUID(), projectId: project.id, force: true }).catch(() => {});
    }
  }
}

/** The drafts scenario's checks */
async function draftsChecks(chrome, made) {
  // Any thread on the dev server, for a model to copy
  const probe = await openT3(chrome, '/');
  const from = (await probe.page.locator(`${THREAD_ROW}[data-sidebar-row]`).evaluateAll((rows) => rows.map((row) => row.dataset.sidebarRow)))
    .map((row) => row.split(':').at(-1))
    .find((id) => /^[0-9a-f-]{36}$/.test(id));
  await probe.page.close();
  if (!from) throw new Error('need a thread on the dev server to copy a model from');
  const p = await made.project('P');
  const q = await made.project('Q');
  const tp = await made.thread(p, 'TP', from);
  const tq = await made.thread(q, 'TQ', from);
  const list = (keys) => `[${keys.map((key) => names.get(key) ?? key.slice(0, 8)).join(', ')}]`;
  const names = new Map([[tp.key, 'TP'], [tq.key, 'TQ']]);
  const nameDraft = (draft, label) => {
    draft.name = label;
    names.set(draft.key, label);
    return draft;
  };

  const a = await openDraftPage(chrome, `/${environmentId()}/${tp.id}`);
  const { t3 } = a;
  const { page } = t3;
  await assertFrames(page);
  await findRows(t3, [tp, tq]);
  // The frame loads once Warp is first shown
  await showWarp(t3);
  let warp = await attachWarpFrame(t3);
  const ready = await readyText(t3);
  // Warp's first thread on a page, shown once
  const startShown = async (t3) => {
    await sleep(1000);
    return (await frameMessages(t3)).filter((m) => m.type === 'warp-thread-shown').map((m) => names.get(m.key) ?? m.key.slice(0, 8));
  };
  const startups = [`load ${(await startShown(t3)).join(', ')}`];
  await recordHookCalls(warp);
  const tabId = await tabIdOf(warp);
  tp.shell = await focusedPane(t3, warp, 'drafts-TP.txt');
  await showFocused(chrome, t3, warp, tq.row);
  tq.shell = await focusedPane(t3, warp, 'drafts-TQ.txt');
  const memoryBefore = (await usage([t3.rendererPid]))[t3.rendererPid];
  // Shells that no case may close: the threads', and listed drafts' while they're kept
  const controls = [tp, tq];
  const controlText = () => controls.map((c) => `${c.name} ${c.shell.pid} ${alive(c.shell.pid) ? 'alive' : 'gone'}`).join(', ');
  const othersKept = (label) => expect(`${label}: other drafts and threads keep their shells`, controls.every((c) => alive(c.shell.pid)), controlText());
  const closedLines = (from, key) => closedInLog(from).filter((line) => line.includes(key)).map((line) => line.replace(/^\S+ /, ''));

  // 4, second half. A new draft in Q shown in Warp and left before the 300 ms wait ends
  await gotoRow(t3, tq.row);
  const c = nameDraft(await newDraft(t3, q), 'C');
  await setPanelOpen(t3, true);
  const quickFrom = (await frameMessages(t3)).length;
  const quickSockets = (await snapshot(warp)).sockets.length;
  const toldBefore = await warp.frame.evaluate(() => window.__threadMessages.length);
  await showWarp(t3);
  await clickRow(t3, tp.row);
  await t3.page.waitForURL((url) => url.pathname.endsWith(tp.id), { timeout: 10000 });
  await sleep(1500);
  const told = await warp.frame.evaluate((from) => window.__threadMessages.slice(from), toldBefore);
  const toldC = told.some((m) => m.key === c.key);
  // From Warp being told C to being told the next thread
  const toldAt = told.findIndex((m) => m.key === c.key);
  const left = toldAt >= 0 && told[toldAt + 1] ? Math.round(told[toldAt + 1].epoch - told[toldAt].epoch) : null;
  const shownC = (await frameMessages(t3)).slice(quickFrom).filter((m) => m.type === 'warp-thread-shown').map((m) => m.key);
  const socketsC = (await socketsSince(warp, quickSockets)).filter((s) => s.thread === c.key).length;
  expect('a draft shown and left within 300 ms is not listed and gets no row',
    toldC && left !== null && left < 300 && !shownC.includes(c.key) && !(await draftList(t3)).includes(c.key) && (await rowText(t3, c)) === null && socketsC === 0,
    `Warp told the next thread ${left} ms after C, Warp ${toldC ? 'was told C' : 'was never told C'}, shown since: ${list(shownC)}, list ${list(await draftList(t3))}, C's row ${(await rowText(t3, c)) ?? 'none'}, ${socketsC} sockets for C`);

  // 1. A hidden draft discarded from its row: alive through the undo, closed after it
  await refocusWarp(t3);
  const showsFrom = (await frameMessages(t3)).length;
  const d1 = nameDraft(await newDraft(t3, p), 'D1');
  const shown1 = await showDraftWarp(t3, d1);
  d1.shell = await focusedPane(t3, warp, 'drafts-D1.txt');
  // The open draft's row is fixed when its route opens, before it's listed
  const rowOpen = await rowText(t3, d1);
  await showFocused(chrome, t3, warp, tp.row);
  await within(5000, async () => (await rowText(t3, d1)) !== null);
  const row1 = await rowText(t3, d1);
  expect('a draft shown in Warp is listed after the new-thread wait and gets an "Empty draft" row once left',
    shown1.listed !== null && /Empty draft/.test(row1 ?? ''),
    `warp-thread to warp-thread-shown ${shown1.wait} ms, listed ${shown1.listed} ms after, row while open "${rowOpen}", after leaving "${row1}", shell ${d1.shell.pid} on ${d1.shell.thread === d1.key ? 'D1' : d1.shell.thread}`);
  await gotoDraft(t3, d1);
  await showFocused(chrome, t3, warp, tp.row);
  await within(8000, () => fs.existsSync(blockFile(d1.shell.pane)));
  const shows = (await frameMessages(t3)).slice(showsFrom).filter((m) => m.type === 'warp-thread-shown').map((m) => m.key);
  expect('8. one warp-thread-shown per show', samePanes(shows, [d1.key, tp.key, d1.key, tp.key]), `shown ${list(shows)} for TP, D1, TP, D1, TP from TP`);
  const sockets = (await snapshot(warp)).sockets.filter((s) => s.path === '/api/warp/pty');
  expect('8. every pane asks for its shell with page=<tab id>', sockets.length > 0 && sockets.every((s) => s.page === tabId),
    `${sockets.length} sockets, pages ${[...new Set(sockets.map((s) => s.page))].join(', ')}, tab id ${tabId}`);
  const wrongLog = logSize();
  const wrong = await closeDraftRoute(chrome, d1.key, 'benchnotthispage');
  await sleep(500);
  expect("8. the daemon's shells carry the page tag: a close for another page closes nothing",
    wrong === 204 && alive(d1.shell.pid) && closedLines(wrongLog, d1.key).some((line) => line.includes('closing 0 shell')),
    `route answered ${wrong}, D1's ${d1.shell.pid} ${alive(d1.shell.pid) ? 'alive' : 'gone'}, daemon: ${closedLines(wrongLog, d1.key).join('; ') || 'nothing'}`);
  const log1 = logSize();
  const at1 = await discardDraft(t3, d1);
  await within(5000, async () => (await rowText(t3, d1)) === null);
  await sleep(Math.max(0, at1 + 4600 - Date.now()));
  const during1 = alive(d1.shell.pid);
  const died1 = (await within(10000, async () => !alive(d1.shell.pid))) === null ? null : Date.now() - at1;
  await within(5000, async () => !(await draftList(t3)).includes(d1.key));
  const close1 = a.closes.filter((close) => close.thread === d1.key);
  expect('1. a discarded draft keeps its shell through the 5 s undo and closes after it',
    during1 && died1 !== null && died1 >= 5000 && close1.length === 1 && close1[0].page === tabId && close1[0].status === 204,
    `shell ${d1.shell.pid} ${during1 ? 'alive' : 'gone'} at 4.6 s, ${died1 === null ? 'alive 15 s after' : `gone ${died1} ms after the click`}. Closes: ${close1.map((close) => `${close.t - at1} ms, page ${close.page === tabId ? 'this tab' : close.page}, ${close.status}`).join('; ') || 'none'}. Daemon: ${closedLines(log1, d1.key).join('; ') || 'nothing'}`);
  expect('1. it leaves the list and its blocks are gone', !(await draftList(t3)).includes(d1.key) && !fs.existsSync(blockFile(d1.shell.pane)),
    `list ${list(await draftList(t3))}, blocks file ${fs.existsSync(blockFile(d1.shell.pane)) ? 'still there' : 'gone'}`);
  othersKept('1');

  // The same for a draft discarded while Warp shows it
  const d1b = nameDraft(await newDraft(t3, p), 'D1b');
  await showDraftWarp(t3, d1b);
  d1b.shell = await focusedPane(t3, warp, 'drafts-D1b.txt');
  // Away and back, so the open draft has its row
  await showFocused(chrome, t3, warp, tp.row);
  await gotoDraft(t3, d1b);
  const shownSockets = (await snapshot(warp)).sockets.length;
  const at1b = await discardDraft(t3, d1b);
  await sleep(Math.max(0, at1b + 4600 - Date.now()));
  const during1b = alive(d1b.shell.pid);
  const died1b = (await within(10000, async () => !alive(d1b.shell.pid))) === null ? null : Date.now() - at1b;
  await sleep(3000);
  const again1b = (await socketsSince(warp, shownSockets)).filter((s) => s.thread === d1b.key).length;
  expect('1. a draft discarded while shown also closes after the undo, and no shell starts for it',
    during1b && died1b !== null && died1b >= 5000 && again1b === 0 && !(await draftList(t3)).includes(d1b.key),
    `shell ${d1b.shell.pid} ${during1b ? 'alive' : 'gone'} at 4.6 s, ${died1b === null ? 'alive 15 s after' : `gone ${died1b} ms after the click`}, ${again1b} sockets for it since, T3 went to ${new URL(page.url()).pathname.slice(0, 60)}`);
  othersKept('1, shown');

  // 2. Undo within 5 s
  await gotoRow(t3, tp.row);
  const d2 = nameDraft(await newDraft(t3, p), 'D2');
  await showDraftWarp(t3, d2);
  d2.shell = await focusedPane(t3, warp, 'drafts-D2.txt');
  d2.panes = await shownPanes(chrome, warp);
  await showFocused(chrome, t3, warp, tp.row);
  const at2 = await discardDraft(t3, d2);
  await sleep(1500);
  await undoDiscard(t3);
  const undone = Date.now() - at2;
  await sleep(Math.max(0, at2 + 9000 - Date.now()));
  const close2 = a.closes.filter((close) => close.thread === d2.key);
  const row2 = await rowText(t3, d2);
  await gotoDraft(t3, d2);
  const back2 = await panesOnceSaved(chrome, warp, (panes) => samePanes(panes, d2.panes));
  const typed2 = await focusedPane(t3, warp, 'drafts-D2-back.txt');
  expect('2. undo within 5 s keeps the draft, its row, its Warp tabs and its shell, and nothing closes',
    close2.length === 0 && alive(d2.shell.pid) && (await draftList(t3)).includes(d2.key) && /Empty draft/.test(row2 ?? '') && typed2.pid === d2.shell.pid && samePanes(back2, d2.panes),
    `undone ${undone} ms after the click, ${close2.length} closes 9 s after, row "${row2}", list ${list(await draftList(t3))}, typing ran in ${typed2.pid} (was ${d2.shell.pid}), panes ${back2.length === d2.panes.length && samePanes(back2, d2.panes) ? 'same' : 'changed'}`);
  othersKept('2');

  // 4. The empty draft D2 survives a new draft in its project and a reload
  controls.push(d2);
  await gotoRow(t3, tp.row);
  const reused = await newDraft(t3, p);
  expect('4. "New thread" in its project reopens the empty listed draft', reused.draftId === d2.draftId && alive(d2.shell.pid),
    `opened ${reused.draftId === d2.draftId ? 'D2' : reused.draftId}, D2's ${d2.shell.pid} ${alive(d2.shell.pid) ? 'alive' : 'gone'}`);
  // A draft with text in Q moved to P takes P's draft slot, which drops an empty draft without
  // Warp shells
  await gotoRow(t3, tq.row);
  const moved = nameDraft(await newDraft(t3, q), 'C2');
  await page.locator('[data-testid=composer-editor]').click();
  await page.keyboard.type('bench draft text');
  await page.locator('[data-draft-project-trigger]').click();
  await page.getByLabel('Search projects').fill(p.title);
  await page.getByRole('option', { name: p.title }).first().click();
  await sleep(1500);
  const movedTo = await page.evaluate(
    ([storeKey, draftId]) => JSON.parse(localStorage.getItem(storeKey) ?? '{}').state?.draftThreadsByThreadKey?.[draftId]?.projectId ?? null,
    [COMPOSER_DRAFTS_KEY, moved.draftId],
  );
  const kept4 = await page.evaluate(
    ([storeKey, draftId]) => Boolean(JSON.parse(localStorage.getItem(storeKey) ?? '{}').state?.draftThreadsByThreadKey?.[draftId]),
    [COMPOSER_DRAFTS_KEY, d2.draftId],
  );
  expect("4. a draft moved into its project doesn't drop it", movedTo === p.id && kept4 && /Empty draft/.test((await rowText(t3, d2)) ?? '') && alive(d2.shell.pid),
    `C2 ${movedTo === p.id ? 'moved to P' : `in ${movedTo}`}, D2 ${kept4 ? 'saved' : 'gone from the store'}, row "${await rowText(t3, d2)}", shell ${alive(d2.shell.pid) ? 'alive' : 'gone'}`);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid=composer-editor], [data-testid=sidebar-row-card]').first().waitFor({ timeout: 60000 });
  const reloaded = await readyText(t3);
  startups.push(`reload ${(await startShown(t3)).join(', ')}`);
  await draftRow(t3, d2).waitFor({ timeout: 10000 }).catch(() => {});
  const row4 = await rowText(t3, d2);
  await gotoDraft(t3, d2);
  warp = await attachWarpFrame(t3, { prompt: false });
  const typed4 = await focusedPane(t3, warp, 'drafts-D2-reload.txt');
  expect('4 and 7. after a reload the tab keeps its id and list, and D2 its row and shell',
    reloaded.tabId === tabId && (await draftList(t3)).includes(d2.key) && /Empty draft/.test(row4 ?? '') && typed4.pid === d2.shell.pid,
    `${reloaded.text} (was ${tabId}), list ${list(await draftList(t3))}, row "${row4}", typing ran in ${typed4.pid} (D2's ${d2.shell.pid})`);
  expect('8. warp-ready comes without and then with the tab id, on load and on reload', ready.ok && reloaded.ok, `load: ${ready.text}. Reload: ${reloaded.text}`);

  // 3. A reload during the undo closes the shell at startup
  controls.splice(controls.indexOf(d2), 1);
  await gotoRow(t3, tp.row);
  const at3 = await discardDraft(t3, d2);
  await sleep(1500);
  const reloadAt = Date.now();
  await page.reload({ waitUntil: 'domcontentloaded' });
  const died3 = (await within(15000, async () => !alive(d2.shell.pid))) === null ? null : Date.now() - reloadAt;
  await page.locator('[data-testid=composer-editor], [data-testid=sidebar-row-card]').first().waitFor({ timeout: 60000 });
  await within(5000, async () => !(await draftList(t3)).includes(d2.key));
  const close3 = a.closes.filter((close) => close.thread === d2.key);
  expect('3. a reload during the undo closes the shell at startup',
    died3 !== null && close3.length === 1 && close3[0].t >= reloadAt && close3[0].status === 204 && !(await draftList(t3)).includes(d2.key),
    `reloaded ${reloadAt - at3} ms after the click, shell ${d2.shell.pid} ${died3 === null ? 'alive 15 s after' : `gone ${died3} ms after the reload`}. Closes: ${close3.map((close) => `${close.t - reloadAt} ms after the reload, ${close.status}`).join('; ') || 'none'}`);
  await showWarp(t3);
  warp = await attachWarpFrame(t3, { prompt: false });
  othersKept('3');

  // 5. A sent draft keeps its shell, and leaves the list once T3's server knows its thread
  await gotoRow(t3, tp.row);
  const d5 = nameDraft(await newDraft(t3, p), 'D5');
  await showDraftWarp(t3, d5);
  const shown5 = Date.now();
  d5.shell = await focusedPane(t3, warp, 'drafts-D5.txt');
  made.adopt(d5.key);
  const log5 = logSize();
  await page.locator('[data-testid=composer-editor]').click();
  await page.keyboard.type('Reply with the single word OK. Do not run any tools.');
  // Sent within 3 s of its show, the draft is closed by the show's settle timer (SHOWN_SETTLE_MS
  // in warpDraftCleanup.ts) instead of the sweep this checks
  await sleep(Math.max(0, 3300 - (Date.now() - shown5)));
  await page.keyboard.press('Enter');
  const sentAt = Date.now();
  const promoted = await within(30000, async () => page.url().includes(d5.key));
  await sleep(3000);
  const aliveSent = alive(d5.shell.pid);
  const reload5 = Date.now();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid=composer-editor], [data-testid=sidebar-row-card]').first().waitFor({ timeout: 60000 });
  const dropped5 = await within(15000, async () => !(await draftList(t3)).includes(d5.key));
  const close5 = a.closes.filter((close) => close.thread === d5.key);
  await showWarp(t3);
  warp = await attachWarpFrame(t3, { prompt: false });
  await refocusWarp(t3);
  const typed5 = await focusedPane(t3, warp, 'drafts-D5-sent.txt');
  expect('5. a sent draft becomes a thread and keeps its shell, and the sweep drops it from the list',
    promoted !== null && aliveSent && dropped5 !== null && close5.some((close) => close.t >= reload5 && close.status === 204) && typed5.pid === d5.shell.pid && closedLines(log5, d5.key).every((line) => line.includes('closing 0 shell')),
    `route became the thread ${promoted === null ? 'never' : `${promoted} ms after Enter`}, shell ${aliveSent ? 'alive' : 'gone'} 3 s after, ${dropped5 === null ? 'still listed' : `dropped ${dropped5} ms after the reload`}. Closes: ${close5.map((close) => `${close.t - sentAt} ms after the send, ${close.status}`).join('; ') || 'none'}. Typing ran in ${typed5.pid} (was ${d5.shell.pid}). Daemon: ${closedLines(log5, d5.key).join('; ') || 'nothing'}`);
  othersKept('5');

  // 6. One draft in two browser tabs, each with its own shell
  await gotoRow(t3, tp.row);
  const d6 = nameDraft(await newDraft(t3, p), 'D6');
  await showDraftWarp(t3, d6);
  d6.shell = await focusedPane(t3, warp, 'drafts-D6-a.txt');
  await showFocused(chrome, t3, warp, tp.row);
  await sleep(500);
  const b = await openDraftPage(chrome, new URL(d6.url).pathname);
  await showDraftWarp(b.t3, d6, { fresh: true });
  const warpB = await attachWarpFrame(b.t3, { prompt: false });
  startups.push(`second tab ${(await startShown(b.t3)).join(', ')}`);
  await refocusWarp(b.t3);
  const b6 = await focusedPane(b.t3, warpB, 'drafts-D6-b.txt');
  const tabB = await pageTabId(b.t3);
  const at6 = await discardDraft(t3, d6);
  await sleep(Math.max(0, at6 + 4600 - Date.now()));
  const during6 = alive(d6.shell.pid);
  const died6 = (await within(10000, async () => !alive(d6.shell.pid))) === null ? null : Date.now() - at6;
  await sleep(2000);
  expect('6. discarding in one browser tab closes only that tab\'s shell',
    b6.pid !== d6.shell.pid && tabB !== tabId && during6 && died6 !== null && alive(b6.pid) && (await draftList(b.t3)).includes(d6.key),
    `shells ${d6.shell.pid} (this tab) and ${b6.pid} (tab ${tabB}), ${died6 === null ? 'this tab\'s alive 15 s after' : `this tab's gone ${died6} ms after the click`}, the other tab's ${alive(b6.pid) ? 'alive' : 'gone'} and its list ${list(await draftList(b.t3))}`);
  // Opened on the draft, so its row shows once the tab leaves it
  await gotoRow(b.t3, tp.row);
  const atB = await discardDraft(b.t3, d6);
  const diedB = (await within(15000, async () => !alive(b6.pid))) === null ? null : Date.now() - atB;
  await within(3000, () => b.closes.every((close) => close.status !== null));
  const closeB = b.closes.filter((close) => close.thread === d6.key);
  expect('6. discarding it in the other tab then closes that one', diedB !== null && diedB >= 5000 && closeB.length === 1 && closeB[0].page === tabB,
    `${b6.pid} ${diedB === null ? 'alive 15 s after' : `gone ${diedB} ms after the click`}, closes from that tab ${closeB.map((close) => `page ${close.page === tabB ? 'its own' : close.page}, ${close.status}`).join('; ') || 'none'}`);
  await b.t3.page.close();
  othersKept('6');

  // 7. A duplicated tab: sessionStorage copied before load while this tab holds its lock
  await gotoRow(t3, tp.row);
  const d7 = nameDraft(await newDraft(t3, p), 'D7');
  await showDraftWarp(t3, d7);
  d7.shell = await focusedPane(t3, warp, 'drafts-D7.txt');
  await showFocused(chrome, t3, warp, tp.row);
  const copySession = (entries) => {
    if (window.parent !== window || sessionStorage.length) return;
    for (const [key, value] of entries) sessionStorage.setItem(key, value);
  };
  const sessionOf = (t3) => t3.page.evaluate(() => Object.entries(sessionStorage));
  // Discarded here first, so the copy starts with D7 listed and gone from the saved store: a copy
  // that closed with this tab's id would end D7's shell before the undo
  const log7 = logSize();
  const at7 = await discardDraft(t3, d7);
  await sleep(500);
  const copied = await sessionOf(t3);
  const copiedList = JSON.parse(copied.find(([key]) => key === 'warp:drafts')?.[1] ?? '[]');
  const dup = await openDraftPage(chrome, `/${environmentId()}/${tp.id}`, { before: { fn: copySession, arg: copied } });
  const loaded7 = Date.now() - at7;
  if (loaded7 < 4700) await undoDiscard(t3);
  const dupReady = await readyText(dup.t3);
  await sleep(Math.max(0, at7 + 9000 - Date.now()));
  const dupList = await draftList(dup.t3);
  expect('7. a duplicated tab gets a new tab id and drops the copied list',
    dupReady.ok && dupReady.tabId !== tabId && copiedList.includes(d7.key) && !dupList.some((key) => copiedList.includes(key)),
    `${dupReady.text} (original ${tabId}), copied list ${list(copiedList)}, its list now ${list(dupList)}`);
  expect("7. it closes nothing of the original's, even for a draft gone from the store",
    loaded7 < 4700 && alive(d7.shell.pid) && dup.closes.length === 0 && closedLines(log7, d7.key).length === 0 && a.closes.every((close) => close.thread !== d7.key),
    `copy loaded ${loaded7} ms after the discard${loaded7 < 4700 ? ', then undone here' : ', too late to undo'}, D7's ${d7.shell.pid} ${alive(d7.shell.pid) ? 'alive' : 'gone'} 9 s after, ${dup.closes.length} closes from the copy, daemon: ${closedLines(log7, d7.key).join('; ') || 'nothing'}`);
  await dup.t3.page.close();
  // A second copy shows D7 with its own shell and discards it
  const copied2 = await sessionOf(t3);
  const dup2 = await openDraftPage(chrome, new URL(d7.url).pathname, { before: { fn: copySession, arg: copied2 } });
  const dup2Ready = await readyText(dup2.t3);
  const listed7 = await showDraftWarp(dup2.t3, d7, { fresh: true });
  const warpDup = await attachWarpFrame(dup2.t3, { prompt: false });
  startups.push(`copy ${(await startShown(dup2.t3)).join(', ')}`);
  await refocusWarp(dup2.t3);
  const c7 = await focusedPane(dup2.t3, warpDup, 'drafts-D7-copy.txt');
  const c7Page = (await snapshot(warpDup)).sockets.filter((s) => s.pane === c7.pane).at(-1)?.page;
  await gotoRow(dup2.t3, tp.row);
  const atC = await discardDraft(dup2.t3, d7);
  const diedC = (await within(15000, async () => !alive(c7.pid))) === null ? null : Date.now() - atC;
  await sleep(2000);
  const dupMessages = await frameMessages(dup2.t3);
  expect("7. discarding the draft in a copy closes only the copy's shell",
    dup2Ready.tabId !== tabId && c7Page === dup2Ready.tabId && diedC !== null && diedC >= 5000 && alive(d7.shell.pid) && dup2.closes.every((close) => close.page === dup2Ready.tabId),
    `copy's messages ${dupMessages.map((m) => `${m.type.replace('warp-', '')} ${m.tabId ?? (m.key ? names.get(m.key) ?? m.key.slice(0, 8) : '')}`).join(', ')}, listed ${listed7.listed === null ? 'never' : `${listed7.listed} ms after shown`}. Copy's tab ${dup2Ready.tabId}, its shell ${c7.pid} on page ${c7Page} ${diedC === null ? 'alive 15 s after' : `gone ${diedC} ms after the click`}, the original's ${d7.shell.pid} ${alive(d7.shell.pid) ? 'alive' : 'gone'}, closes ${dup2.closes.map((close) => `page ${close.page}, ${close.status}`).join('; ') || 'none'}`);
  await dup2.t3.page.close();
  const atA7 = await discardDraft(t3, d7);
  const diedA7 = (await within(15000, async () => !alive(d7.shell.pid))) === null ? null : Date.now() - atA7;
  expect('7. the original then discards it and closes its own', diedA7 !== null, `${d7.shell.pid} ${diedA7 === null ? 'alive 15 s after' : `gone ${diedA7} ms after the click`}`);
  othersKept('7');

  // 9. Removing a project with a listed draft closes its shells right away
  await gotoRow(t3, tq.row);
  const d9 = nameDraft(await newDraft(t3, q), 'D9');
  await showDraftWarp(t3, d9);
  d9.shell = await focusedPane(t3, warp, 'drafts-D9.txt');
  controls.splice(controls.indexOf(tq), 1);
  await gotoRow(t3, tp.row);
  await draftRow(t3, d9).click({ button: 'right' });
  await page.locator('[data-testid=context-menu-item-project-settings]').click();
  await page.getByRole('button', { name: 'Remove project' }).click();
  const dialog = page.locator('[role=alertdialog]').last();
  await dialog.waitFor({ timeout: 5000 });
  const at9 = Date.now();
  await dialog.getByRole('button', { name: /Confirm|Remove/ }).last().click();
  const died9 = (await within(15000, async () => !alive(d9.shell.pid))) === null ? null : Date.now() - at9;
  const tqDied = await within(15000, async () => !alive(tq.shell.pid));
  await within(5000, async () => !(await draftList(t3)).includes(d9.key));
  const close9 = a.closes.filter((close) => close.thread === d9.key);
  expect("9. removing a project closes its listed draft's shells right away",
    died9 !== null && died9 < 4000 && close9.length === 1 && close9[0].status === 204 && !(await draftList(t3)).includes(d9.key),
    `D9's ${d9.shell.pid} ${died9 === null ? 'alive 15 s after' : `gone ${died9} ms after the confirm`}, closes ${close9.map((close) => `${close.t - at9} ms, ${close.status}`).join('; ') || 'none'}, TQ's ${tq.shell.pid} ${tqDied === null ? 'alive' : 'gone'} with its thread`);
  othersKept('9');

  expect('8. a page that starts on a thread reports it shown once', startups.every((text) => !text.includes(',')), startups.join('; '));

  // Clean up C2, the draft with text
  await page.goto(new URL(`/${environmentId()}/${tp.id}`, T3_ORIGIN).toString(), { waitUntil: 'domcontentloaded' });
  await draftRow(t3, moved).waitFor({ timeout: 15000 }).catch(() => {});
  if (await draftRow(t3, moved).count()) {
    await discardDraft(t3, moved);
    await sleep(6000);
  }
  const memoryAfter = (await usage([t3.rendererPid]))[t3.rendererPid];
  console.log(`renderer ${t3.rendererPid}: ${round((memoryBefore?.footprint ?? 0) / MB)} MB before, ${round((memoryAfter?.footprint ?? 0) / MB)} MB after`);
  await page.close();
  return { tabId, drafts: [...names.entries()].map(([key, label]) => ({ label, key })) };
}

/** The draftshown scenario's checks */
async function draftShownChecks(chrome, made) {
  const probe = await openT3(chrome, '/');
  const from = (await probe.page.locator(`${THREAD_ROW}[data-sidebar-row]`).evaluateAll((rows) => rows.map((row) => row.dataset.sidebarRow)))
    .map((row) => row.split(':').at(-1))
    .find((id) => /^[0-9a-f-]{36}$/.test(id));
  await probe.page.close();
  if (!from) throw new Error('need a thread on the dev server to copy a model from');
  const p = await made.project('P');
  const tp = await made.thread(p, 'TP', from);
  const names = new Map([[tp.key, 'TP']]);
  const nameOf = (key) => names.get(key) ?? key?.slice(0, 8) ?? 'none';
  const list = (items) => `[${items.join(', ')}]`;
  const shownKeys = async (t3, from = 0) =>
    (await frameMessages(t3)).slice(from).filter((m) => m.type === 'warp-thread-shown').map((m) => nameOf(m.key));

  // 1. A duplicated tab, its first thread shown once
  const a = await openDraftPage(chrome, `/${environmentId()}/${tp.id}`);
  const { t3 } = a;
  const { page } = t3;
  await assertFrames(page);
  await findRows(t3, [tp]);
  await showWarp(t3);
  let warp = await attachWarpFrame(t3);
  await readyText(t3);
  await sleep(1000);
  const tabId = await pageTabId(t3);
  const context = chrome.browser.contexts()[0];
  await context.addInitScript(recordFrameMessages);
  const [duplicate] = await Promise.all([context.waitForEvent('page'), page.evaluate(() => window.open(location.href))]);
  await duplicate.waitForLoadState('domcontentloaded');
  const copiedId = await duplicate.evaluate(() => sessionStorage.getItem('warp:tab-id'));
  const dup = { page: duplicate, cdp: await context.newCDPSession(duplicate), chrome, rendererPid: t3.rendererPid };
  await duplicate.locator('[data-testid=warp-slot]').waitFor({ timeout: 30000 }).catch(() => {});
  if (!(await duplicate.locator('[data-testid=warp-slot]').isVisible())) await showWarp(dup);
  const dupReady = await readyText(dup);
  await sleep(3000);
  const dupShown = await shownKeys(dup);
  expect('a duplicated tab posts one warp-thread-shown for its first thread',
    copiedId === tabId && dupReady.tabId !== tabId && dupShown.length === 1 && dupShown[0] === 'TP',
    `copied ${copiedId === tabId ? "the original's id" : copiedId}, ${dupReady.text}, shown ${dupShown.join(', ') || 'nothing'}`);
  await duplicate.close();

  // 2. Reload Warp on the same thread posts it once more
  const beforeReload = (await frameMessages(t3)).length;
  const shownBefore = await shownKeys(t3);
  const oldFrame = warp.frame;
  await warpTabMenu(t3, 'reload-warp');
  await within(10000, () => oldFrame.isDetached());
  warp = await attachWarpFrame(t3, { prompt: false });
  await waitAdopted(warp, 1);
  await sleep(3000);
  const shownAfter = await shownKeys(t3, beforeReload);
  expect('Reload Warp on the same thread posts warp-thread-shown once more',
    shownAfter.length === 1 && shownAfter[0] === 'TP', `before ${shownBefore.join(', ')}, after the reload ${shownAfter.join(', ') || 'nothing'}`);

  // 3. A draft with text discarded during the 300 ms wait
  await refocusWarp(t3);
  tp.shell = await focusedPane(t3, warp, 'draftshown-TP.txt');
  const rounds = [];
  // Ms into the wait, BENCH_OFFSETS as a comma-separated list. T3's route change reaches the host
  // page within a few ms of the click, so only a click at about 300 ms races Warp's show
  const offsets = (process.env.BENCH_OFFSETS || '200,298,299,300,300,300,301,301').split(',').map(Number);
  for (const offset of offsets) {
    await gotoRow(t3, tp.row);
    await setPanelOpen(t3, false);
    const d = await newDraft(t3, p);
    names.set(d.key, `D@${offset}`);
    await setPanelOpen(t3, false);
    await page.locator('[data-testid=composer-editor]').click();
    await page.keyboard.type(`bench draft ${offset}`);
    // The open draft's row is fixed when its route opens, so it gets one only when opened again
    await gotoRow(t3, tp.row);
    await draftRow(t3, d).waitFor({ timeout: 10000 });
    await draftRow(t3, d).click();
    await page.waitForURL((url) => url.pathname.includes(d.draftId), { timeout: 10000 });
    await setPanelOpen(t3, false);
    await sleep(500);
    const log = logSize();
    const msgFrom = (await frameMessages(t3)).length;
    const socketsFrom = (await snapshot(warp)).sockets.length;
    const closesFrom = a.closes.length;
    // Clicks the row's discard button `offset` ms after the frame gets the draft's key
    const clicked = page.evaluate(
      async ([key, draftId, offset]) => {
        const frame = [...document.querySelectorAll('iframe')].find((f) => new URL(f.src, location.href).pathname.startsWith('/api/warp/'));
        const now = () => performance.timeOrigin + performance.now();
        const started = now();
        let told = null;
        while (told === null && now() - started < 10000) {
          told = frame?.contentWindow?.__threadMessages?.findLast((m) => m.key === key)?.epoch ?? null;
          if (told === null) await new Promise((resolve) => setTimeout(resolve, 0));
        }
        if (told === null) return null;
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, told + offset - now())));
        const button = document.querySelector(`[data-testid=sidebar-draft-row][data-sidebar-row="draft:${draftId}"] [aria-label="Discard draft"]`);
        if (!button) return { told, at: null };
        button.click();
        return { told, at: now() };
      },
      [d.key, d.draftId, offset],
    );
    await showWarp(t3);
    const click = await clicked;
    if (!click?.at) {
      rounds.push({ offset, error: click ? 'no discard button' : 'Warp never got the key' });
      continue;
    }
    await sleep(9000);
    const shown = (await frameMessages(t3)).slice(msgFrom).find((m) => m.type === 'warp-thread-shown' && m.key === d.key) ?? null;
    const sockets = (await snapshot(warp)).sockets.slice(socketsFrom).filter((s) => s.path === '/api/warp/pty');
    const dSockets = sockets.filter((s) => s.thread === d.key);
    const lines = fs.readFileSync(daemonLog, 'utf8').slice(log).split('\n').filter(Boolean);
    const closing = lines.filter((line) => line.includes(`of thread ${d.key}`)).map((line) => line.replace(/^\S+ /, ''));
    const closedAt = lines.find((line) => line.includes(`of thread ${d.key}`) && !line.includes('closing 0 '))?.split(' ')[0] ?? null;
    const spawned = lines.map((line) => / session (\d+): /.exec(line)?.[1]).filter(Boolean).map(Number);
    const closes = a.closes.slice(closesFrom).filter((close) => close.thread === d.key);
    const others = [...new Set(sockets.filter((s) => s.thread !== d.key).map((s) => s.pane))];
    rounds.push({
      offset,
      clickMs: Math.round(click.at - click.told),
      shownMs: shown ? Math.round(shown.epoch - click.told) : null,
      closedAfterShownMs: shown && closedAt ? Math.round(Date.parse(closedAt) - shown.epoch) : null,
      closedAfterClickMs: closedAt ? Math.round(Date.parse(closedAt) - click.at) : null,
      dSockets: dSockets.length,
      closing,
      closes: closes.map((close) => `${Math.round(close.t - click.at)} ms, ${close.status}`),
      spawned,
      alive: spawned.filter(alive),
      others: others.length,
      listed: (await draftList(t3)).includes(d.key),
      route: new URL(page.url()).pathname,
    });
    console.log(`  discard ${offset} ms into the wait: ${JSON.stringify(rounds.at(-1))}`);
  }
  const raced = rounds.filter((round) => round.shownMs != null && round.shownMs >= round.clickMs);
  // A shell spawned since and still alive is fine only for another draft T3 moved to after the discard
  const leaks = rounds.filter((round) => round.dSockets > 0 && round.alive.length > round.others);
  expect('a draft discarded during the 300 ms wait and shown anyway has no shell left once it closes',
    raced.length > 0 && raced.every((round) => round.closedAfterShownMs !== null) && leaks.length === 0 && rounds.every((round) => !round.listed),
    `${raced.length ? '' : 'inconclusive, no round was shown after its discard: '}${raced.length} of ${rounds.length} rounds shown after the discard. ${rounds.map((round) => round.error ? `${round.offset}: ${round.error}` : `${round.offset}: clicked ${round.clickMs} ms after the key, shown ${round.shownMs ?? 'never'}, closed ${round.closedAfterShownMs ?? '-'} ms after shown (${round.closedAfterClickMs ?? '-'} after the click), ${round.dSockets} sockets for it, alive since ${list(round.alive)}, listed ${round.listed}`).join('; ')}`);
  expect('other threads keep their shells', alive(tp.shell.pid), `TP ${tp.shell.pid} ${alive(tp.shell.pid) ? 'alive' : 'gone'}`);
  await page.close();
  return { tabId, rounds };
}

/** Records the frame's browser notifications and the warp-open-thread messages T3 gets */
async function recordNotifications(t3, warp) {
  await warp.frame.evaluate(() => {
    window.__benchNotes = [];
    const Native = window.Notification;
    window.Notification = class extends Native {
      constructor(title, options) {
        super(title, options);
        window.__benchNotes.push(this);
      }
    };
  });
  await t3.page.evaluate(() => {
    window.__benchOpened = [];
    window.__benchFocus = [];
    window.addEventListener('message', (event) => {
      if (event.data?.type === 'warp-open-thread') window.__benchOpened.push(event.data.key);
    });
    // Where T3's focus went, for the checks' details: each focusin with its ms since the log was
    // cleared, and with ~ a change of the active element seen with no focusin
    window.__benchFocusStart = performance.now();
    const describe = (target) => {
      const testid = target?.closest?.('[data-testid]')?.dataset.testid;
      if (testid) return testid;
      const label = target?.getAttribute?.('aria-label') || target?.title || target?.textContent?.trim().slice(0, 24);
      return `${target?.tagName ?? 'nothing'}${label ? `[${label}]` : ''}`;
    };
    const at = () => Math.round(performance.now() - window.__benchFocusStart);
    let seen = document.activeElement;
    document.addEventListener('focusin', (event) => {
      seen = event.target;
      window.__benchFocus.push(`${describe(event.target)}@${at()}`);
    });
    setInterval(() => {
      if (document.activeElement === seen) return;
      seen = document.activeElement;
      window.__benchFocus.push(`~${describe(seen)}@${at()}`);
    }, 20);
  });
}

const openedKeys = (t3) => t3.page.evaluate(() => [...window.__benchOpened]);

/** Starts a command in the focused pane that prints an OSC 9 notification with `body` once the
 * bench creates its trigger file. Returns `notify()`, which creates it */
async function armNotification(t3, warp, body) {
  const trigger = path.join(OUT_DIR, `notify-${crypto.randomBytes(3).toString('hex')}`);
  await startInFocusedPane(t3, warp, `until [ -e ${trigger} ]; do sleep 0.1; done; printf '\\e]9;${body}\\a'`);
  return () => fs.writeFileSync(trigger, '');
}

/** Takes the focus from Warp, so its window isn't the active one and it sends browser
 * notifications instead of toasts */
async function blurWarp(t3) {
  await t3.page.evaluate(() => document.activeElement?.blur());
  await sleep(300);
}

/** Waits for the browser notification with `body` and returns its index, or -1 */
async function browserNote(warp, body, ms = 15000) {
  let index = -1;
  await within(ms, async () => {
    index = await warp.frame.evaluate((body) => window.__benchNotes.findIndex((note) => note.body === body), body);
    return index >= 0;
  });
  return index;
}

/** Clears the log of T3's focus moves, right before a click */
const clearFocusLog = (t3) =>
  t3.page.evaluate(() => {
    window.__benchFocus = [];
    window.__benchFocusStart = performance.now();
  });

async function clickNote(t3, warp, index) {
  await clearFocusLog(t3);
  await warp.frame.evaluate((index) => window.__benchNotes[index].dispatchEvent(new Event('click')), index);
}

/** Where T3 is and what Warp shows: the route's thread, whether Warp's slot shows, and the shown
 * thread in the saved layout */
async function whereShown(chrome, t3, warp) {
  const layout = await savedLayout(chrome, await tabIdOf(warp));
  return {
    route: new URL(t3.page.url()).pathname.split('/').at(-1),
    slot: await t3.page.locator('[data-testid=warp-slot]').isVisible(),
    shown: layout?.activeGroup ?? null,
  };
}

/** What has T3's focus a second after a notification click, before the bench gives Warp any focus
 * back, and where it moved since the click: 'Warp' when its frame has it and the composer never
 * did. T3 focuses the composer of a thread with no messages a frame after its route opens, unless
 * the click asked for Warp's focus */
async function focusAfterClick(t3) {
  await sleep(1000);
  const moves = await t3.page.evaluate(() => window.__benchFocus.join(' > '));
  // Typing meant for the notified shell, like a password, must never reach the composer
  if (moves.includes('composer-editor')) return `the composer for a while (moves: ${moves})`;
  if ((await frameState(t3))?.focused) return `Warp (moves: ${moves || 'none'})`;
  return t3.page.evaluate((moves) => {
    const active = document.activeElement;
    return `${active?.closest('[data-testid]')?.dataset.testid ?? active?.tagName ?? 'nothing'} (moves: ${moves || 'none'})`;
  }, moves);
}

/** The notify scenario's checks */
async function notifyChecks(chrome, made) {
  await chrome.system.send('Browser.grantPermissions', { origin: T3_ORIGIN, permissions: ['notifications'] });
  const { t3, warp, e, openedShelf } = await openWithControl(chrome);
  const { page } = t3;
  await recordNotifications(t3, warp);
  const threads = await made.create(e.key, ['N', 'W', 'A', 'U', 'U1', 'U2', 'U3', 'U4', 'U5', 'U6']);
  await findRows(t3, threads);
  const [n, w, a, u, ...fillers] = threads;
  const show = (thread) => showFocused(chrome, t3, warp, thread.row);
  const names = new Map([e, ...threads].map((thread) => [thread.key, thread.name]));
  const named = (key) => names.get(key) ?? key;
  const place = (where) => `route ${named(where.route)}, Warp ${where.slot ? 'shown' : 'not shown'} on ${named(where.shown)}`;
  const landedOn = (where, thread) => where.route === thread.key && where.slot && where.shown === thread.key;

  // 1. A browser notification from a hidden thread. N's command runs in its first pane, and a
  // split then takes N's focus
  await show(n);
  n.shell = await focusedPane(t3, warp, 'notify-N.txt');
  let notify = await armNotification(t3, warp, 'bench-notify-hidden');
  await openWarpTab(t3, warp, 'Meta+d');
  const split = await focusedPane(t3, warp, 'notify-N-split.txt');
  await show(e);
  await blurWarp(t3);
  notify();
  let index = await browserNote(warp, 'bench-notify-hidden');
  const before = await whereShown(chrome, t3, warp);
  expect("a hidden thread's notification shows while another thread is shown",
    index >= 0 && before.shown === e.key && (await openedKeys(t3)).length === 0,
    `${index >= 0 ? 'a browser notification' : 'no browser notification in 15 s'}, ${place(before)}`);
  if (index >= 0) {
    await clickNote(t3, warp, index);
    let where = null;
    const took = await within(10000, async () => landedOn((where = await whereShown(chrome, t3, warp)), n));
    const focus = await focusAfterClick(t3);
    const typed = focus.startsWith('Warp') ? await whereTyped(t3, warp, 'notify-N-after.txt') : null;
    expect('its click opens the thread in T3 with Warp shown, focused, and the notified pane focused in it',
      took !== null && (await openedKeys(t3)).join() === n.key && focus.startsWith('Warp') && typed?.pid === n.shell.pid,
      `${took === null ? 'not there in 10 s' : `there ${took} ms after the click`}: ${place(where)}, T3 got ${(await openedKeys(t3)).map(named).join(', ') || 'nothing'}, focus in ${focus}, typing ran in ${typed?.pid ?? 'nothing'} (notified pane ${n.shell.pid}, split ${split.pid})`);
  }

  // 2. The shown thread's own notification asks T3 for its thread too, which T3 is already on
  notify = await armNotification(t3, warp, 'bench-notify-shown');
  await openWarpTab(t3, warp);
  let opensBefore = (await openedKeys(t3)).length;
  const urlBefore = page.url();
  await blurWarp(t3);
  notify();
  index = await browserNote(warp, 'bench-notify-shown');
  if (index >= 0) await clickNote(t3, warp, index);
  const shownFocus = await focusAfterClick(t3);
  const shownWhere = await whereShown(chrome, t3, warp);
  const shownTyped = shownFocus.startsWith('Warp') ? await whereTyped(t3, warp, 'notify-N-shown.txt') : null;
  expect("the shown thread's notification click focuses its pane, and T3 stays on the thread",
    index >= 0 && (await openedKeys(t3)).slice(opensBefore).join() === n.key && page.url() === urlBefore && landedOn(shownWhere, n) && shownFocus.startsWith('Warp') && shownTyped?.pid === n.shell.pid,
    `${index >= 0 ? 'clicked' : 'no browser notification in 15 s'}, ${place(shownWhere)}, T3 got ${(await openedKeys(t3)).slice(opensBefore).map(named).join(', ') || 'nothing'}, URL ${page.url() === urlBefore ? 'unchanged' : 'changed'}, focus in ${shownFocus}, typing ran in ${shownTyped?.pid ?? 'nothing'} (notified pane ${n.shell.pid})`);

  // 2b. The same while T3 is on a thread without Warp: T3 goes back to the shown thread
  notify = await armNotification(t3, warp, 'bench-notify-back');
  await openWarpTab(t3, warp);
  await gotoRow(t3, w.row);
  const awayShown = (await frameState(t3))?.shown;
  opensBefore = (await openedKeys(t3)).length;
  notify();
  index = await browserNote(warp, 'bench-notify-back');
  if (index >= 0) await clickNote(t3, warp, index);
  let backWhere = null;
  const backTook = await within(10000, async () => landedOn((backWhere = await whereShown(chrome, t3, warp)), n));
  const backFocus = await focusAfterClick(t3);
  const backTyped = backFocus.startsWith('Warp') ? await whereTyped(t3, warp, 'notify-N-back.txt') : null;
  expect('from a thread without Warp, the shown thread\'s notification click goes back to it with Warp focused',
    awayShown === false && index >= 0 && backTook !== null && (await openedKeys(t3)).slice(opensBefore).join() === n.key && backFocus.startsWith('Warp') && backTyped?.pid === n.shell.pid,
    `Warp ${awayShown ? 'still showed' : 'hidden'} on W, ${index >= 0 ? 'clicked' : 'no browser notification in 15 s'}, ${place(backWhere)} ${backTook === null ? 'after 10 s' : `${backTook} ms after the click`}, T3 got ${(await openedKeys(t3)).slice(opensBefore).map(named).join(', ') || 'nothing'}, focus in ${backFocus}, typing ran in ${backTyped?.pid ?? 'nothing'} (notified pane ${n.shell.pid})`);

  // 3. A toast from a hidden thread while Warp has the focus, clicked on Warp's canvas, where
  // Warp draws toasts at the top middle of its tab content
  notify = await armNotification(t3, warp, 'bench-notify-toast');
  await show(e);
  notify();
  await sleep(1500);
  const frame = (await frameState(t3)).rect;
  const toastShot = path.join(OUT_DIR, 'notify-toast.png');
  await page.screenshot({ path: toastShot, clip: frame });
  const toastNotes = await warp.frame.evaluate(() => window.__benchNotes.filter((note) => note.body === 'bench-notify-toast').length);
  await clearFocusLog(t3);
  await page.mouse.click(frame.x + frame.width / 2, frame.y + TOAST_Y);
  let toastWhere = null;
  const toastTook = await within(10000, async () => landedOn((toastWhere = await whereShown(chrome, t3, warp)), n));
  const toastFocus = await focusAfterClick(t3);
  const toastTyped = toastFocus.startsWith('Warp') ? await whereTyped(t3, warp, 'notify-N-toast.txt') : null;
  expect('a toast from a hidden thread opens it when clicked, with Warp and the notified pane focused',
    toastNotes === 0 && toastTook !== null && (await openedKeys(t3)).at(-1) === n.key && toastFocus.startsWith('Warp') && toastTyped?.pid === n.shell.pid,
    `${toastNotes} browser notifications for it, ${place(toastWhere)} ${toastTook === null ? 'after 10 s' : `${toastTook} ms after the click`}, focus in ${toastFocus}, typing ran in ${toastTyped?.pid ?? 'nothing'} (notified pane ${n.shell.pid}). Toast in ${toastShot}`);

  // 4. A notification from a thread archived since
  await show(a);
  a.shell = await focusedPane(t3, warp, 'notify-A.txt');
  notify = await armNotification(t3, warp, 'bench-notify-archived');
  await show(e);
  await blurWarp(t3);
  notify();
  index = await browserNote(warp, 'bench-notify-archived');
  await t3Dispatch(chrome, { type: 'thread.archive', threadId: a.id });
  await within(10000, async () => !alive(a.shell.pid));
  const opensArchived = (await openedKeys(t3)).length;
  if (index >= 0) await clickNote(t3, warp, index);
  await sleep(2000);
  const archivedWhere = await whereShown(chrome, t3, warp);
  expect("an archived thread's notification click does nothing",
    index >= 0 && !alive(a.shell.pid) && (await openedKeys(t3)).length === opensArchived && landedOn(archivedWhere, e),
    `${index >= 0 ? 'clicked' : 'no browser notification in 15 s'} after A's shell ${alive(a.shell.pid) ? 'stayed up' : 'ended'}, ${place(archivedWhere)}, T3 got ${(await openedKeys(t3)).slice(opensArchived).map(named).join(', ') || 'nothing'}`);

  // 5. A notification from a thread unloaded since, whose panel T3 had closed
  await show(u);
  u.shell = await focusedPane(t3, warp, 'notify-U.txt');
  notify = await armNotification(t3, warp, 'bench-notify-unloaded');
  await setPanelOpen(t3, false);
  await show(e);
  await blurWarp(t3);
  notify();
  index = await browserNote(warp, 'bench-notify-unloaded');
  for (const filler of fillers) await show(filler);
  const unloaded = (await savedLayout(chrome, await tabIdOf(warp)))?.groups?.[u.key]?.unloaded === true;
  await blurWarp(t3);
  if (index >= 0) await clickNote(t3, warp, index);
  let unloadedWhere = null;
  const unloadedTook = await within(10000, async () => landedOn((unloadedWhere = await whereShown(chrome, t3, warp)), u));
  const unloadedFocus = await focusAfterClick(t3);
  const unloadedTyped = unloadedFocus.startsWith('Warp') ? await whereTyped(t3, warp, 'notify-U-after.txt') : null;
  expect("an unloaded thread's notification click opens it with its panel, focused, and the same shell",
    index >= 0 && unloaded && unloadedTook !== null && (await openedKeys(t3)).at(-1) === u.key && unloadedFocus.startsWith('Warp') && unloadedTyped?.pid === u.shell.pid,
    `${index >= 0 ? 'clicked' : 'no browser notification in 15 s'} with U ${unloaded ? 'unloaded' : 'not unloaded'}, ${place(unloadedWhere)}, focus in ${unloadedFocus}, typing ran in ${unloadedTyped?.pid ?? 'nothing'} (U's ${u.shell.pid})`);

  expect('other threads keep their shells', alive(e.shell.pid) && alive(n.shell.pid), `E ${e.shell.pid} ${alive(e.shell.pid) ? 'alive' : 'gone'}, N ${n.shell.pid} ${alive(n.shell.pid) ? 'alive' : 'gone'}`);
  await closeShelf(page, openedShelf);
  await page.close();
}

/** Warp's toast, from the top of its frame: below the tab bar, 16 px into the tab content */
const TOAST_Y = 70;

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
