// Functional checks for the Warp surface in the T3 dev server (docs/warp-surface-plan.md, stage 1).
// Each prints PASS or FAIL lines and exits non-zero if one fails. Usage:
//   node bench/surface.mjs <check>
// The dev server must run with T3CODE_WARP_BUNDLE_DIR and T3CODE_PANELWARP_DIR set, and the bench
// Chrome must hold a session on BENCH_T3_ORIGIN (see t3.mjs)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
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
  waitPrompt,
} from './lib.mjs';
import {
  T3_ORIGIN,
  T3_STATE_DIR,
  attachWarpFrame,
  checkT3,
  closeOtherBrowser,
  openOtherBrowser,
  openT3,
  t3Cookie,
  t3ServerPid,
} from './t3.mjs';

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

/** Opens a Warp tab with Cmd+T and waits for its prompt. Returns its socket's index in the probe's
 * records and the time from the press */
async function openWarpTab(t3, warp) {
  const from = (await snapshot(warp)).sockets.length;
  await assertWarpFocused(t3);
  const pressed = await pageNow(warp);
  await t3.page.keyboard.press('Meta+t');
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

/** Types a command into whichever Warp pane has the focus and waits for its block to finish.
 * Returns the socket the command ran on */
async function runInFocusedPane(t3, warp, command) {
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
    if (socket >= 0) {
      await warp.frame.evaluate(([i, t]) => window.__bench.waitHook(i, 'Precmd', t, 60000), [socket, typed]);
      return socket;
    }
  }
  throw new Error(`Warp did not run: ${command}`);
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

  /** Cmd+click on a path in Warp's output opens it in T3's file surface: a workspace file editable
   * at its line, by relative and absolute path, a file outside the workspace read-only, a folder in
   * the folder view. A path that doesn't exist never resolves, a plain click opens nothing, and
   * "Reveal in Explorer" opens the containing folder. Runs on a thread whose workspace has a
   * package.json, and closes the panel's other tabs */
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
  const answered = resolves.filter((e) => e.result);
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
  const opened = await within(10000, async () => {
    const state = await fileSurfaceState(t3);
    return state.active === 'settings.toml' && state.editable;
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
