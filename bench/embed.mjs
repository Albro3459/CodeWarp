// Step 3 of docs/warp-surface-plan.md: a throwaway iframe of /api/warp/ dropped into the dev T3
// page, kept apart from the surface so runs stay comparable with step 3's. Measures T3's own responsiveness (typing in the composer,
// switching threads) with no Warp, with an idle Warp and while Warp floods, and what a flooding
// iframe costs while hidden the way the surface hides it, with and without the host page holding
// its animation frames (decision 12). Usage:
//   node bench/embed.mjs
// Never presses Enter in T3's composer, so no agent turn starts. It first closes the Warp surface
// on the sidebar's first two threads, so T3 loads without Warp of its own
import os from 'node:os';
import path from 'node:path';
import { MB, OUT_DIR, REPO, connectChrome, processes, round, runCommand, save, sleep, table, usage } from './lib.mjs';
import { T3_ORIGIN, attachWarpFrame, checkT3, daemonPid, openT3 } from './t3.mjs';

const FLOOD = path.join(REPO, 'bench/flood.py');
const EMBED_URL = '/api/warp/?embed=1';
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];

/** Key-to-frame and long task records in T3's own page */
async function installT3Probe(t3) {
  await t3.page.evaluate(() => {
    const record = { keys: [], longTasks: [] };
    window.__t3bench = record;
    document.addEventListener(
      'keydown',
      () => {
        const t = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => record.keys.push(performance.now() - t)));
      },
      true,
    );
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) record.longTasks.push({ t: entry.startTime, ms: entry.duration });
    }).observe({ entryTypes: ['longtask'] });
  });
}

/** Counts WebGL draw calls in Warp's frame, to tell whether a hidden Warp keeps drawing */
const countDraws = () => {
  if (!location.pathname.startsWith('/api/warp/')) return;
  window.__draws = 0;
  for (const proto of [WebGLRenderingContext.prototype, WebGL2RenderingContext.prototype]) {
    for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements']) {
      const original = proto[name];
      if (!original) continue;
      proto[name] = function (...args) {
        window.__draws++;
        return original.apply(this, args);
      };
    }
  }
};

/** Drops the iframe on T3's page and answers its startup messages the way the surface does */
async function injectWarp(t3) {
  await t3.page.addInitScript(countDraws);
  await t3.page.evaluate(([cwd, url]) => {
    const iframe = document.createElement('iframe');
    iframe.src = url;
    iframe.style.cssText = 'position:fixed;top:48px;right:0;width:640px;height:calc(100vh - 48px);border:0;z-index:30';
    window.addEventListener('message', (e) => {
      if (e.source !== iframe.contentWindow || e.origin !== location.origin) return;
      if (e.data?.type !== 'warp-ready') return;
      iframe.contentWindow.postMessage({ type: 'warp-thread', cwd }, location.origin);
      iframe.contentWindow.postMessage({ type: 'warp-visibility', hidden: window.__warpHeld === true }, location.origin);
    });
    document.body.appendChild(iframe);
    window.__warpIframe = iframe;
  }, [os.homedir(), EMBED_URL]);
}

/** Hides the iframe as decision 2 does: keeps its size, moves it offscreen, no hit testing. With
 * `hold`, it also tells the page, which then holds Warp's animation frames (decision 12) */
const setHidden = (t3, hidden, { hold = true } = {}) =>
  t3.page.evaluate(
    ([hidden, hold]) => {
      const iframe = window.__warpIframe;
      iframe.style.visibility = hidden ? 'hidden' : 'visible';
      iframe.style.pointerEvents = hidden ? 'none' : 'auto';
      iframe.style.transform = hidden ? 'translateX(200vw)' : '';
      window.__warpHeld = hidden && hold;
      iframe.contentWindow.postMessage({ type: 'warp-visibility', hidden: window.__warpHeld }, location.origin);
    },
    [hidden, hold],
  );

/** Focuses Warp's canvas, and makes sure the keyboard is there before anything is typed: an Enter
 * in T3's composer would start an agent turn */
async function focusWarp(warp) {
  await warp.frame.locator('canvas').focus();
  await assertFocused(warp);
}

async function assertFocused(warp) {
  const focused = await warp.t3Page.evaluate(() => document.activeElement === window.__warpIframe);
  if (!focused) throw new Error('the injected Warp frame does not have the focus');
}

/** Closes the Warp surface on the sidebar's first two threads, so the next T3 page loads with no
 * Warp of its own */
async function closeWarpSurfaces(chrome) {
  const t3 = await openT3(chrome, '/');
  const rows = t3.page.locator('[data-testid=sidebar-row-card]');
  for (let i = 0; i < Math.min(2, await rows.count()); i++) {
    await rows.nth(i).click();
    await sleep(1500);
    const tab = t3.page.locator('[data-right-panel-tab-list]').getByText('Warp', { exact: true });
    if (!(await tab.isVisible())) continue;
    await tab.click({ button: 'right' });
    await t3.page.locator('[data-testid=context-menu-item-close]').click();
    await sleep(500);
  }
  await t3.page.close();
}

/** Types into T3's composer at a person's pace and reports key-to-frame times. Clears it after */
async function typeInComposer(t3, keys = 60) {
  const composer = t3.page.locator('[data-testid=composer-editor]');
  await composer.click();
  await t3.page.evaluate(() => {
    window.__t3bench.keys = [];
  });
  const text = 'the quick brown fox jumps over the lazy dog ';
  for (let i = 0; i < keys; i++) {
    await t3.page.keyboard.press(text[i % text.length] === ' ' ? 'Space' : text[i % text.length]);
    await sleep(70);
  }
  await sleep(300);
  const times = await t3.page.evaluate(() => window.__t3bench.keys);
  await t3.page.keyboard.press('Meta+a');
  await t3.page.keyboard.press('Backspace');
  return { keyMedian: median(times), keyP95: percentile(times, 0.95), keyMax: Math.max(...times), keys: times.length };
}

/** Clicks between two sidebar rows and reports the time from the click to the second frame after
 * the route changed, and the longest frame gap around it */
async function switchThreads(t3, switches = 10) {
  const rows = t3.page.locator('[data-testid=sidebar-row-card]');
  if ((await rows.count()) < 2) throw new Error('need two threads in the sidebar');
  const times = [];
  for (let i = 0; i < switches; i++) {
    times.push(
      await t3.page.evaluate(async (index) => {
        const row = document.querySelectorAll('[data-testid=sidebar-row-card]')[index];
        const before = location.href;
        const frames = [];
        let last = performance.now();
        let running = true;
        const tick = () => {
          const now = performance.now();
          frames.push(now - last);
          last = now;
          if (running) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        const t = performance.now();
        row.click();
        while (location.href === before && performance.now() - t < 5000) await new Promise((r) => setTimeout(r, 5));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const ms = performance.now() - t;
        await new Promise((r) => setTimeout(r, 300));
        running = false;
        return { ms, maxGap: Math.max(...frames) };
      }, i % 2),
    );
    await sleep(400);
  }
  const ms = times.map((t) => t.ms);
  return { switchMedian: median(ms), switchMax: Math.max(...ms), switchGapMax: Math.max(...times.map((t) => t.maxGap)) };
}

/** Main-thread time, renderer and GPU process CPU, and Warp's frame rate over `ms` */
async function cost(t3, warp, ms) {
  const taskSeconds = async () => {
    const { metrics } = await t3.cdp.send('Performance.getMetrics');
    return metrics.find((metric) => metric.name === 'TaskDuration').value;
  };
  await t3.cdp.send('Performance.enable');
  const [tasksBefore, procsBefore, warpNow, drawsBefore] = await Promise.all([
    taskSeconds(),
    processes(warp, daemonPid()),
    warp.frame.evaluate(() => performance.now()),
    warp.frame.evaluate(() => window.__draws),
  ]);
  const started = Date.now();
  await sleep(ms);
  const [tasksAfter, procsAfter, drawsAfter] = await Promise.all([
    taskSeconds(),
    processes(warp, daemonPid()),
    warp.frame.evaluate(() => window.__draws),
  ]);
  const seconds = (Date.now() - started) / 1000;
  const frames = await warp.frame.evaluate((t) => window.__bench.frameTimes.filter((f) => f >= t).length, warpNow);
  const pct = (key) => ((procsAfter[key].cpu - procsBefore[key].cpu) / seconds) * 100;
  return {
    mainBusyPct: ((tasksAfter - tasksBefore) / seconds) * 100,
    rendererPct: pct('renderer'),
    gpuPct: pct('gpu'),
    // The probe's own frame clock, so this is how often the hidden frame still gets animation frames
    rafPerSec: frames / seconds,
    drawsPerSec: (drawsAfter - drawsBefore) / seconds,
    rendererMB: procsAfter.renderer.footprint / MB,
  };
}

/** Starts a long command in Warp's pane and returns once it is running */
async function startInWarp(warp, command) {
  await focusWarp(warp);
  const typed = await warp.frame.evaluate(() => performance.now());
  await warp.page.keyboard.type(command);
  await sleep(300);
  await assertFocused(warp);
  await warp.page.keyboard.press('Enter');
  await warp.frame.evaluate(([t]) => window.__bench.waitHook(0, 'Preexec', t, 10000), [typed]);
}

async function stopInWarp(warp) {
  await focusWarp(warp);
  const pressed = await warp.frame.evaluate(() => performance.now());
  await warp.page.keyboard.press('Control+c');
  await warp.frame.evaluate(([t]) => window.__bench.waitHook(0, 'Precmd', t, 60000), [pressed]);
}

const chrome = await connectChrome();
let failed = false;
try {
  await checkT3(chrome);
  // A page left by a failed run would share the renderer and skew the numbers
  for (const page of chrome.browser.contexts()[0].pages()) if (page.url().startsWith(T3_ORIGIN)) await page.close();
  await closeWarpSurfaces(chrome);
  const t3 = await openT3(chrome, '/');
  if (await t3.page.locator('[data-testid=warp-frame]').count()) throw new Error('T3 loaded with its own Warp frame');
  await installT3Probe(t3);
  await sleep(3000);
  // The renderer with T3 alone, against Warp open further down (rendererMB)
  const aloneMB = (await usage([t3.rendererPid]))[t3.rendererPid]?.footprint / MB;
  const rows = [];
  const measure = async (label) => {
    const typing = await typeInComposer(t3);
    const switching = await switchThreads(t3);
    rows.push({ label, ...typing, ...switching });
  };
  await measure('no Warp');

  await injectWarp(t3);
  const warp = await attachWarpFrame(t3, { url: `${T3_ORIGIN}${EMBED_URL}` });
  warp.t3Page = t3.page;
  await focusWarp(warp);
  await runCommand(warp, 0, `F=${FLOOD} D=${OUT_DIR}`, { guard: () => assertFocused(warp) });
  await sleep(2000);
  await measure('Warp idle, visible');
  const costs = [{ label: 'idle, visible', ...(await cost(t3, warp, 5000)) }];
  await setHidden(t3, true, { hold: false });
  costs.push({ label: 'idle, hidden, frames run', ...(await cost(t3, warp, 5000)) });
  await setHidden(t3, true);
  costs.push({ label: 'idle, hidden, frames held', ...(await cost(t3, warp, 5000)) });
  await setHidden(t3, false);

  const flood = `python3 $F --lines 40000000 --mode plain --done $D/embed-flood.json`;
  await startInWarp(warp, flood);
  costs.push({ label: 'flood, visible', ...(await cost(t3, warp, 8000)) });
  await measure('Warp flooding, visible');
  await setHidden(t3, true, { hold: false });
  await sleep(1000);
  costs.push({ label: 'flood, hidden, frames run', ...(await cost(t3, warp, 8000)) });
  await measure('Warp flooding, hidden, frames run');
  await setHidden(t3, true);
  await sleep(1000);
  costs.push({ label: 'flood, hidden, frames held', ...(await cost(t3, warp, 8000)) });
  await measure('Warp flooding, hidden, frames held');
  // Shown again, Warp draws its latest state at once: the time to its first WebGL draw
  const [shown, drawsHeld] = await warp.frame.evaluate(() => [performance.now(), window.__draws]);
  await setHidden(t3, false);
  const redrawMs = await warp.frame.evaluate(
    ([t, draws]) =>
      new Promise((resolve) => {
        const check = () => {
          if (window.__draws > draws) resolve(performance.now() - t);
          else setTimeout(check, 1);
        };
        check();
      }),
    [shown, drawsHeld],
  );
  await stopInWarp(warp);

  const steady = `python3 $F --lines 400000 --mode plain --rate-kb 50 --done $D/embed-steady.json`;
  await startInWarp(warp, steady);
  costs.push({ label: '50 KB/s, visible', ...(await cost(t3, warp, 8000)) });
  await setHidden(t3, true, { hold: false });
  await sleep(1000);
  costs.push({ label: '50 KB/s, hidden, frames run', ...(await cost(t3, warp, 8000)) });
  await setHidden(t3, true);
  await sleep(1000);
  costs.push({ label: '50 KB/s, hidden, frames held', ...(await cost(t3, warp, 8000)) });
  await setHidden(t3, false);
  await stopInWarp(warp);
  await setHidden(t3, true);
  await sleep(2000);
  costs.push({ label: 'after, hidden, frames held', ...(await cost(t3, warp, 5000)) });

  table(rows);
  table(costs);
  const longTasks = await t3.page.evaluate(() => window.__t3bench.longTasks);
  console.log(`long tasks in T3's page: ${longTasks.length}, longest ${round(Math.max(0, ...longTasks.map((t) => t.ms)))} ms`);
  console.log(`first Warp draw after showing it mid-flood: ${round(redrawMs)} ms`);
  console.log(`renderer with T3 alone: ${round(aloneMB)} MB`);
  save('embed', { scenario: 'embed', chrome: chrome.version, rows, costs, longTasks, redrawMs, aloneMB });
  await t3.page.close();
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await chrome.browser.close().catch(() => {});
}
process.exit(failed ? 1 : 0);
