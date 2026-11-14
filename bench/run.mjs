// Measurement scenarios for Warp in a browser page. Usage:
//   node bench/run.mjs <scenario> [bundle dir]
// The bundle dir defaults to $WARP_BUNDLE. With BENCH_TARGET=t3 the scenarios drive T3's host page
// on the dev origin instead (see t3.mjs), which serves the bundle it was started with. See
// bench/README.md for what each scenario reports
import fs from 'node:fs';
import path from 'node:path';
import {
  MB,
  OUT_DIR,
  REPO,
  connectChrome,
  cpuOver,
  newPane,
  openWarp,
  pageNow,
  round,
  runCommand,
  sample,
  save,
  sleep,
  snapshot,
  startServer,
  table,
  usage,
  watchPeaks,
} from './lib.mjs';
import { T3_ORIGIN, checkT3, daemonPid, setT3Settings, t3ServerPid } from './t3.mjs';

const FLOOD = path.join(REPO, 'bench/flood.py');
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];
const T3 = process.env.BENCH_TARGET === 't3';

/** On T3 the PTY host is panelwarp's daemon, which T3 starts on first use and keeps running, so
 * the server columns are the daemon's, not T3's server. Its shells inherit the environment the
 * daemon started with, so start it fresh from a dev server with ZDOTDIR pointing at an empty
 * config to compare with the standalone page: a running daemon survives dev server restarts.
 * Shells of closed pages stay detached for 10 minutes and count among its children */
const t3Server = {
  get pid() {
    return daemonPid();
  },
  pageUrl: `${T3_ORIGIN}/api/warp/`,
  stop() {},
};

async function withServer(bundle, options, body) {
  if (T3) return body(t3Server);
  const server = await startServer(bundle, options);
  try {
    return await body(server);
  } finally {
    server.stop();
    await sleep(500);
  }
}

/** Short names for the long paths, so each typed command stays small */
async function setUpPane(warp, socket) {
  await runCommand(warp, socket, `F=${FLOOD} D=${OUT_DIR}`);
}

let floodId = 0;
/** Runs flood.py in the pane on `socket` and reports how the page kept up. With `hide`, the
 * output starts after a delay and `hide` runs first, so the pane is not on screen */
async function flood(warp, server, socket, { lines, mode = 'plain', rateKb = 0, hide, during }) {
  const done = `flood-${process.pid}-${++floodId}.json`;
  const before = await sample(warp, server.pid, 'before');
  const stopPeaks = watchPeaks(warp, server.pid);
  // On T3 the server columns are the PTY daemon's, and T3's own server proxies every frame
  const t3Pid = T3 ? t3ServerPid() : null;
  const t3MB = async () => (t3Pid ? ((await usage([t3Pid]))[t3Pid]?.footprint ?? 0) / MB : 0);
  const t3Before = await t3MB();
  let t3Peak = t3Before;
  const t3Watch = t3Pid && setInterval(async () => (t3Peak = Math.max(t3Peak, await t3MB())), 300);
  const since = await pageNow(warp);
  const rate = rateKb ? ` --rate-kb ${rateKb}` : '';
  const command = `${hide ? 'sleep 2; ' : ''}python3 $F --lines ${lines} --mode ${mode}${rate} --done $D/${done}`;
  const taskSeconds = async () => {
    const { metrics } = await warp.cdp.send('Performance.getMetrics');
    return metrics.find((metric) => metric.name === 'TaskDuration').value;
  };
  await warp.cdp.send('Performance.enable');
  let tasksBefore;
  const messagesBefore = (await snapshot(warp)).sockets[socket].rxMessages;
  const result = await runCommand(warp, socket, command, {
    afterStart: async () => {
      tasksBefore = await taskSeconds();
      if (hide) await hide();
      if (during) await during();
    },
  });
  const tasksAfter = await taskSeconds();
  await sleep(1500);
  const peaks = await stopPeaks();
  if (t3Watch) clearInterval(t3Watch);
  const [page, busyEnd, after] = [
    await snapshot(warp, since),
    await warp.page.evaluate((t) => window.__bench.busyEnd(t), since),
    await sample(warp, server.pid, 'after'),
  ];
  const producer = JSON.parse(fs.readFileSync(path.join(OUT_DIR, done), 'utf8'));
  const producerStart = producer.start * 1000 - page.timeOrigin;
  const producerEnd = producer.end * 1000 - page.timeOrigin;
  const drained = Math.max(result.finished.t, busyEnd);
  const seconds = (after.t - before.t) / 1000;
  const frames = await warp.page.evaluate(
    ([from, to]) => window.__bench.frameTimes.filter((t) => t >= from && t <= to).length,
    [producerStart, drained],
  );
  return {
    mode,
    lines,
    hidden: Boolean(hide),
    MB: producer.bytes / MB,
    producerSec: producer.end - producer.start,
    deliveredSec: (result.finished.t - producerStart) / 1000,
    drainedSec: (drained - producerStart) / 1000,
    behindSec: (drained - producerEnd) / 1000,
    MBps: producer.bytes / MB / ((drained - producerStart) / 1000),
    fps: frames / ((drained - producerStart) / 1000),
    // Share of the delivery time the page's main thread spent running tasks
    mainBusyPct: ((tasksAfter - tasksBefore) / ((result.finished.t - producerStart) / 1000)) * 100,
    messageKB: producer.bytes / 1024 / (page.sockets[socket].rxMessages - messagesBefore),
    longTaskMs: page.longTasks.total,
    longTaskMax: page.longTasks.max,
    gapsOver100: page.frames.over100,
    gapMax: page.frames.max,
    wasmGrowMB: after.wasmMB - before.wasmMB,
    rendererGrowMB: after.rendererMB - before.rendererMB,
    rendererPeakMB: peaks.rendererMB,
    serverPeakMB: peaks.serverMB,
    ...(t3Pid ? { t3ServerMB: t3Before, t3ServerPeakMB: t3Peak } : {}),
    rendererCpuPct: ((after.rendererCpu - before.rendererCpu) / seconds) * 100,
    gpuCpuPct: ((after.gpuCpu - before.gpuCpu) / seconds) * 100,
    serverCpuPct: ((after.serverCpu - before.serverCpu) / seconds) * 100,
  };
}

const scenarios = {
  /** Checks that typing and hooks work, and saves a screenshot to look at */
  async smoke({ chrome, bundle }) {
    await withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      console.log('prompt', warp.prompt);
      console.log('command', await runCommand(warp, 0, 'echo bench-smoke'));
      console.log('new tab', await newPane(warp));
      console.log('split', await newPane(warp, 'Meta+d'));
      await sleep(500);
      const shot = path.join(OUT_DIR, 'smoke.png');
      await warp.page.screenshot({ path: shot });
      table([await sample(warp, server.pid, 'smoke')]);
      console.log(`screenshot ${shot}`);
      await warp.page.close();
    });
  },

  /** Time from navigation to each load phase and to the first usable prompt. Cold drops every
   * cache first. Runs with an empty zsh config, then with the user's own. On T3 only the config
   * the dev server's shells get */
  async load({ chrome, bundle }) {
    const runs = [];
    for (const shell of T3 ? ['empty'] : ['empty', 'user']) {
      await withServer(bundle, { userShell: shell === 'user' }, async (server) => {
        const plan = shell === 'empty' ? [...Array(5).fill('cold'), ...Array(12).fill('warm')] : Array(8).fill('warm');
        for (const kind of plan) {
          const warp = await openWarp(chrome, server.pageUrl, { cold: kind === 'cold' });
          await sleep(3000);
          const page = await snapshot(warp);
          const socket = page.sockets[0];
          const hook = (name) => socket.hooks.find((h) => h.name === name && !h.inBand)?.t ?? null;
          const m = page.marks;
          const wasm = page.resources.find((r) => r.name === 'warp_bg.wasm' && r.decodedBodySize > 0);
          runs.push({
            kind,
            shell,
            source: m.cacheHit ? 'cache' : 'network',
            downloaded: wasm?.responseEnd ?? null,
            compiled: m.compileEnd,
            instantiated: m.instantiateEnd,
            initialized: m.initialized,
            canvasFrame: m.canvasFrame,
            socketOpen: socket.open,
            initShell: hook('InitShell'),
            bootstrapped: hook('Bootstrapped'),
            prompt: warp.prompt.t,
            promptFrame: warp.prompt.frame,
            wasmMB: page.wasmBytes / MB,
            longTaskMs: page.longTasks.total,
            longTaskMax: page.longTasks.max,
          });
          await warp.page.close();
          await sleep(1000);
        }
      });
    }
    table(runs);
    const summary = [];
    for (const [kind, shell] of [['cold', 'empty'], ['warm', 'empty'], ['warm', 'user']]) {
      const group = runs.filter((r) => r.kind === kind && r.shell === shell);
      const row = { kind, shell, runs: group.length };
      for (const key of ['downloaded', 'compiled', 'initialized', 'canvasFrame', 'socketOpen', 'bootstrapped', 'promptFrame']) {
        const values = group.map((r) => r[key]).filter((v) => v !== null);
        row[key] = values.length ? `${Math.round(median(values))} (${Math.round(Math.min(...values))}-${Math.round(Math.max(...values))})` : '';
      }
      summary.push(row);
    }
    console.table(summary);
    return { runs, summary };
  },

  /** Memory and idle CPU as idle tabs are added, closed and added again. Warp keeps a closed tab
   * for 60 s so the close can be undone, so the run waits that out before adding tabs again */
  async tabs({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      const rows = [];
      const opened = [];
      const open = async (batch, tabs) => opened.push({ batch, tabs, ...(await newPane(warp)) });
      await sleep(5000);
      rows.push({ ...(await sample(warp, server.pid, '1 tab')), ...(await cpuOver(warp, server.pid, 10000)) });
      for (let tabs = 2; tabs <= 20; tabs++) {
        await open('first', tabs);
        if ([2, 3, 5, 10, 15, 20].includes(tabs)) {
          await sleep(4000);
          rows.push(await sample(warp, server.pid, `${tabs} tabs`));
        }
      }
      Object.assign(rows[rows.length - 1], await cpuOver(warp, server.pid, 10000));
      for (let i = 0; i < 19; i++) {
        await warp.page.keyboard.press('Meta+w');
        await sleep(300);
      }
      await sleep(5000);
      rows.push(await sample(warp, server.pid, 'closed 19'));
      await sleep(70000);
      rows.push({ ...(await sample(warp, server.pid, 'closed 19, 75 s later')), ...(await cpuOver(warp, server.pid, 10000)) });
      for (let tabs = 2; tabs <= 20; tabs++) await open('second', tabs);
      await sleep(4000);
      rows.push(await sample(warp, server.pid, '20 tabs again'));
      table(rows);
      table(opened.map(({ socket, ...row }) => row));
      await warp.page.screenshot({ path: path.join(OUT_DIR, 'tabs.png') });
      await warp.page.close();
      return { rows, opened };
    });
  },

  /** Where the time goes when a tab is opened with many tabs already open: the page's main
   * thread, the PTY host or the shells */
  async newtab({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      await warp.cdp.send('Performance.enable');
      const taskSeconds = async () => {
        const { metrics } = await warp.cdp.send('Performance.getMetrics');
        return metrics.find((metric) => metric.name === 'TaskDuration').value;
      };
      await sleep(3000);
      const rows = [];
      for (let tabs = 2; tabs <= 30; tabs++) {
        const before = { tasks: await taskSeconds(), ...(await sample(warp, server.pid, '')) };
        const opened = await newPane(warp);
        const after = { tasks: await taskSeconds(), ...(await sample(warp, server.pid, '')) };
        const page = await snapshot(warp, before.t);
        rows.push({
          tabs,
          ms: opened.ms,
          initShell: opened.initShell,
          bootstrapped: opened.bootstrapped,
          mainThreadMs: (after.tasks - before.tasks) * 1000,
          longFrameMs: page.longFrames.total,
          frameGapMax: page.frames.max,
          serverCpuMs: (after.serverCpu - before.serverCpu) * 1000,
          shellsCpuMs: (after.shellsCpu - before.shellsCpu) * 1000,
          rxKB: page.sockets[opened.socket].rxBytes / 1024,
          txKB: page.sockets[opened.socket].txBytes / 1024,
          messages: page.sockets[opened.socket].rxMessages,
        });
        await sleep(1500);
      }
      table(rows);
      await warp.page.close();
      return { rows };
    });
  },

  /** What the shells of the other tabs are asked to do when a tab is opened, switched to or
   * closed: bytes sent to and from each existing shell, and the hooks it printed */
  async fanout({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      for (let tabs = 2; tabs <= 5; tabs++) await newPane(warp);
      await sleep(4000);
      const rows = [];
      const observe = async (label, action) => {
        const before = await snapshot(warp);
        const shells = await sample(warp, server.pid, '');
        await action();
        await sleep(3000);
        const after = await snapshot(warp);
        const shellsAfter = await sample(warp, server.pid, '');
        before.sockets.forEach((socket, i) => {
          rows.push({
            action: label,
            socket: i,
            txBytes: after.sockets[i].txBytes - socket.txBytes,
            rxBytes: after.sockets[i].rxBytes - socket.rxBytes,
            hooks: after.sockets[i].hooks.slice(socket.hooks.length).map((h) => h.name).join(' '),
          });
        });
        rows.push({ action: label, socket: 'all shells', hooks: `${round((shellsAfter.shellsCpu - shells.shellsCpu) * 1000)} ms CPU` });
      };
      await observe('nothing', () => sleep(1));
      await observe('new tab', () => newPane(warp));
      await observe('switch to tab 1', () => warp.page.keyboard.press('Meta+1'));
      await observe('switch to tab 3', () => warp.page.keyboard.press('Meta+3'));
      await observe('close tab 3', () => warp.page.keyboard.press('Meta+w'));
      table(rows);
      await warp.page.close();
      return { rows };
    });
  },

  /** Whether switching tabs leaves anything behind: memory before and after many switches
   * between 10 idle tabs */
  async churn({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      for (let tabs = 2; tabs <= 10; tabs++) await newPane(warp);
      await sleep(5000);
      const rows = [await sample(warp, server.pid, '10 tabs')];
      for (let round = 1; round <= 4; round++) {
        for (let i = 0; i < 100; i++) {
          await warp.page.keyboard.press(`Meta+${(i % 8) + 1}`);
          await sleep(250);
        }
        await sleep(3000);
        rows.push(await sample(warp, server.pid, `${round * 100} switches`));
      }
      table(rows.map(({ label, wasmMB, rendererMB, jsHeapMB, serverMB, shellsMB, rendererCpu, shellsCpu }) => ({ label, wasmMB, rendererMB, jsHeapMB, serverMB, shellsMB, rendererCpu, shellsCpu })));
      await warp.page.close();
      return { rows };
    });
  },

  /** Memory as one tab is split into more panes */
  async splits({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      const rows = [];
      const splitMs = [];
      await sleep(5000);
      rows.push(await sample(warp, server.pid, '1 pane'));
      for (let panes = 2; panes <= 6; panes++) {
        splitMs.push((await newPane(warp, 'Meta+d')).ms);
        await sleep(4000);
        rows.push(await sample(warp, server.pid, `${panes} panes`));
      }
      table(rows);
      console.log('split to prompt ms', splitMs.map((ms) => round(ms)));
      await warp.page.screenshot({ path: path.join(OUT_DIR, 'splits.png') });
      await warp.page.close();
      return { rows, splitMs };
    });
  },

  /** Memory kept for output. Wasm memory only grows, and space freed by one block is reused by
   * the next, so each series runs long enough for the growth per block to settle */
  async scrollback({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      await setUpPane(warp, 0);
      await sleep(3000);
      const rows = [await sample(warp, server.pid, 'start')];
      const step = async (label, options) => {
        const result = await flood(warp, server, 0, options);
        rows.push({ ...(await sample(warp, server.pid, label)), outputMB: result.MB, drainedSec: result.drainedSec });
        const row = rows[rows.length - 1];
        console.log(label, round(row.wasmMB), round(row.rendererMB));
      };
      const clear = async (label) => {
        await warp.page.keyboard.press('Meta+k');
        await sleep(3000);
        rows.push(await sample(warp, server.pid, label));
      };
      await step('10k lines', { lines: 10000 });
      await step('50k lines', { lines: 50000 });
      await step('200k lines', { lines: 200000 });
      for (let i = 1; i <= 30; i++) await step(`plain 50k x${i}`, { lines: 50000 });
      await clear('cleared');
      for (let i = 1; i <= 30; i++) await step(`plain 50k again x${i}`, { lines: 50000 });
      await clear('cleared');
      for (let i = 1; i <= 12; i++) await step(`ansi 50k x${i}`, { lines: 50000, mode: 'ansi' });
      table(rows.map(({ label, wasmMB, rendererMB, outputMB, drainedSec }) => ({ label, wasmMB, rendererMB, outputMB, drainedSec })));
      await warp.page.close();
      return { rows };
    });
  },

  /** Memory kept per block of coloured output, from a fresh page */
  async ansi({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      await setUpPane(warp, 0);
      await sleep(3000);
      const rows = [await sample(warp, server.pid, 'start')];
      for (let i = 1; i <= 14; i++) {
        const result = await flood(warp, server, 0, { lines: 50000, mode: 'ansi' });
        rows.push({ ...(await sample(warp, server.pid, `ansi 50k x${i}`)), outputMB: result.MB, drainedSec: result.drainedSec });
      }
      table(rows.map(({ label, wasmMB, rendererMB, outputMB, drainedSec }) => ({ label, wasmMB, rendererMB, outputMB, drainedSec })));
      await warp.page.close();
      return { rows };
    });
  },

  /** CPU use of an idle page, with the probe's frame clock on and off, for 1 tab and 20 */
  async idle({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      const rows = [];
      const measure = async (label) => {
        for (const clock of [true, false]) {
          await warp.page.evaluate((on) => window.__bench.setFrameLoop(on), clock);
          await sleep(2000);
          rows.push({ label, frameClock: clock, ...(await cpuOver(warp, server.pid, 20000)) });
        }
        await warp.page.evaluate(() => window.__bench.setFrameLoop(true));
      };
      await sleep(5000);
      await measure('1 tab');
      for (let tabs = 2; tabs <= 20; tabs++) await newPane(warp);
      await sleep(5000);
      await measure('20 tabs');
      table(rows);
      await warp.page.close();
      return { rows };
    });
  },

  /** Whether one pane's history stays within its memory budget: a long run of full blocks from
   * a fresh page, plain then coloured */
  async budget({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      await setUpPane(warp, 0);
      await sleep(3000);
      const rows = [await sample(warp, server.pid, 'start')];
      const series = async (mode, count) => {
        for (let i = 1; i <= count; i++) {
          await flood(warp, server, 0, { lines: 50000, mode });
          if (i % 5 === 0) {
            rows.push(await sample(warp, server.pid, `${mode} 50k x${i}`));
            const row = rows[rows.length - 1];
            console.log(row.label, round(row.wasmMB), round(row.rendererMB));
          }
        }
      };
      await series('plain', 70);
      await series('ansi', 30);
      table(rows.map(({ label, wasmMB, rendererMB }) => ({ label, wasmMB, rendererMB })));
      await warp.page.screenshot({ path: path.join(OUT_DIR, 'budget.png') });
      await warp.page.close();
      return { rows };
    });
  },

  /** Whether short blocks are counted at what they hold: 1,200 one line commands in a pane
   * with an 8 MB history budget */
  async short({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl, { settings: { MaximumHistoryMemoryMb: 8 } });
      await sleep(3000);
      const rows = [await sample(warp, server.pid, 'start')];
      for (let i = 1; i <= 12; i++) {
        for (let n = 0; n < 100; n++) await runCommand(warp, 0, `echo ${n}`);
        await sleep(1000);
        rows.push(await sample(warp, server.pid, `${i * 100} commands`));
        const row = rows[rows.length - 1];
        console.log(row.label, round(row.wasmMB), round(row.rendererMB));
      }
      table(rows.map(({ label, wasmMB, rendererMB }) => ({ label, wasmMB, rendererMB })));
      await warp.page.screenshot({ path: path.join(OUT_DIR, 'short.png') });
      await warp.page.close();
      return { rows };
    });
  },

  /** Whether the history of all panes together stays under the page limit: four tabs take
   * turns printing full blocks under a 64 MB limit, 72 blocks in all */
  async pages({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl, { settings: { MaximumTotalHistoryMemoryMb: 64 } });
      await setUpPane(warp, 0);
      for (let pane = 1; pane < 4; pane++) {
        await newPane(warp);
        await setUpPane(warp, pane);
      }
      await sleep(3000);
      const rows = [await sample(warp, server.pid, 'start')];
      for (let turn = 1; turn <= 6; turn++) {
        for (let pane = 0; pane < 4; pane++) {
          await warp.page.keyboard.press(`Meta+${pane + 1}`);
          await sleep(300);
          for (let i = 0; i < 3; i++) await runCommand(warp, pane, `python3 $F --lines 50000 --done $D/pages-${process.pid}.json`);
        }
        await sleep(1500);
        rows.push(await sample(warp, server.pid, `${turn * 3} blocks in each of 4 tabs`));
        const row = rows[rows.length - 1];
        console.log(row.label, round(row.wasmMB), round(row.rendererMB));
      }
      table(rows.map(({ label, wasmMB, rendererMB }) => ({ label, wasmMB, rendererMB })));
      await warp.page.screenshot({ path: path.join(OUT_DIR, 'pages.png') });
      await warp.page.close();
      return { rows };
    });
  },

  /** Memory kept per short command block */
  async blocks({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      await sleep(3000);
      const rows = [await sample(warp, server.pid, 'start')];
      const run = async (count, label) => {
        for (let i = 0; i < count; i++) await runCommand(warp, 0, `echo ${i}`);
        await sleep(1000);
        rows.push(await sample(warp, server.pid, label));
      };
      for (let i = 1; i <= 4; i++) await run(100, `${i * 100} blocks`);
      await warp.page.keyboard.press('Meta+k');
      await sleep(3000);
      rows.push(await sample(warp, server.pid, 'cleared'));
      for (let i = 1; i <= 2; i++) await run(100, `${i * 100} blocks after clear`);
      table(rows.map(({ label, wasmMB, rendererMB, jsHeapMB }) => ({ label, wasmMB, rendererMB, jsHeapMB })));
      await warp.page.close();
      return { rows };
    });
  },

  /** How the page keeps up with fast and steady output, in the visible pane and in a tab that
   * is not on screen */
  async flood({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      await setUpPane(warp, 0);
      await newPane(warp);
      await setUpPane(warp, 1);
      await warp.page.keyboard.press('Meta+1');
      await sleep(3000);
      const idle = await cpuOver(warp, server.pid, 10000);
      console.log('idle', idle);
      const results = [];
      const toSecondTab = () => warp.page.keyboard.press('Meta+2');
      const toFirstTab = async () => {
        await warp.page.keyboard.press('Meta+1');
        await sleep(1000);
      };
      const cases = [
        { lines: 500000 },
        { lines: 500000, hide: toSecondTab },
        { lines: 200000, mode: 'ansi' },
        { lines: 200000, mode: 'ansi', hide: toSecondTab },
        { lines: 300000, mode: 'progress' },
        { lines: 300000, mode: 'progress', hide: toSecondTab },
        { lines: 12500, rateKb: 50 },
        { lines: 12500, rateKb: 50, hide: toSecondTab },
      ];
      for (const options of cases) {
        for (let repeat = 0; repeat < 2; repeat++) {
          results.push({ rateKb: options.rateKb ?? 0, ...(await flood(warp, server, 0, options)) });
          await toFirstTab();
          await warp.page.keyboard.press('Meta+k');
          await sleep(1500);
        }
      }
      table(results);
      await warp.page.close();
      return { idle, results };
    });
  },

  /** A flood that lasts long enough to show how far the page falls behind and how much the
   * PTY host buffers meanwhile */
  async sustained({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      await setUpPane(warp, 0);
      await sleep(3000);
      const results = [];
      for (const lines of [1000000, 4000000]) results.push(await flood(warp, server, 0, { lines }));
      table(results);
      await warp.page.close();
      return { results };
    });
  },

  /** Typing latency in the visible tab while other tabs print, and CPU for several tabs with
   * steady dev server style output */
  async busy({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      const rows = [];
      const typeProbe = async (label) => {
        const since = await pageNow(warp);
        const stop = Date.now() + 15000;
        const before = await sample(warp, server.pid, label);
        while (Date.now() < stop) {
          await warp.page.keyboard.type('a');
          await sleep(120);
        }
        const after = await sample(warp, server.pid, label);
        for (let i = 0; i < 200; i++) await warp.page.keyboard.press('Backspace');
        const latency = await warp.page.evaluate((t) => window.__bench.keyToFrame(t), since);
        const page = await snapshot(warp, since);
        const seconds = (after.t - before.t) / 1000;
        rows.push({
          label,
          keys: latency.length,
          keyMedian: median(latency),
          keyP95: percentile(latency, 0.95),
          keyMax: Math.max(...latency),
          longTaskMs: page.longTasks.total,
          gapsOver50: page.frames.over50,
          rendererCpuPct: ((after.rendererCpu - before.rendererCpu) / seconds) * 100,
          gpuCpuPct: ((after.gpuCpu - before.gpuCpu) / seconds) * 100,
          serverCpuPct: ((after.serverCpu - before.serverCpu) / seconds) * 100,
        });
      };
      // Tabs 1 to 5 print, tab 6 is where the typing happens
      for (let tab = 0; tab < 5; tab++) {
        if (tab > 0) await newPane(warp);
        await setUpPane(warp, tab);
      }
      await newPane(warp);
      await sleep(3000);
      await typeProbe('idle');
      const start = async (tabs, command) => {
        for (let tab = 0; tab < tabs; tab++) {
          await warp.page.keyboard.press(`Meta+${tab + 1}`);
          await sleep(300);
          await warp.page.keyboard.type(command.replace('ID', `busy-${process.pid}-${tab}`));
          await sleep(300);
          await warp.page.keyboard.press('Enter');
        }
        await warp.page.keyboard.press('Meta+6');
        await sleep(1500);
      };
      const steady = 'python3 $F --lines 25000 --rate-kb 50 --done $D/ID.json';
      await start(1, steady);
      await typeProbe('1 hidden tab at 50 KB/s');
      await sleep(25000);
      await start(5, steady);
      await typeProbe('5 hidden tabs at 50 KB/s');
      await sleep(25000);
      await start(1, 'python3 $F --lines 3000000 --done $D/ID.json');
      await typeProbe('1 hidden tab flooding');
      table(rows);
      await warp.page.close();
      return { rows };
    });
  },

  /** Time to switch between tabs that hold output */
  async switch({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const warp = await openWarp(chrome, server.pageUrl);
      for (let tab = 0; tab < 4; tab++) {
        if (tab > 0) await newPane(warp);
        await setUpPane(warp, tab);
        await flood(warp, server, tab, { lines: 20000, mode: tab % 2 ? 'ansi' : 'plain' });
      }
      await sleep(2000);
      const since = await pageNow(warp);
      for (let i = 0; i < 40; i++) {
        await warp.page.keyboard.press(`Meta+${(i % 4) + 1}`);
        await sleep(400);
      }
      // Each press is two key events, the modifier then the digit. The digit is the switch
      const latency = (await warp.page.evaluate((t) => window.__bench.keyToFrame(t), since)).filter((_, i) => i % 2 === 1);
      const page = await snapshot(warp, since);
      const result = {
        switches: latency.length,
        median: median(latency),
        p95: percentile(latency, 0.95),
        max: Math.max(...latency),
        longTaskMs: page.longTasks.total,
        longTaskMax: page.longTasks.max,
        frameGapMax: page.frames.max,
      };
      table([result]);
      await warp.page.close();
      return result;
    });
  },

  /** Pass or fail checks for the fixes the measurements led to. Fails the run if one regresses */
  async check({ chrome, bundle }) {
    return withServer(bundle, {}, async (server) => {
      const checks = [];
      const expect = (name, ok, detail) => {
        checks.push({ name, ok, detail });
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${detail}`);
      };
      let warp = await openWarp(chrome, server.pageUrl);
      await sleep(2000);
      // Static data is held for the page's whole life. The grammars alone were 48 MB of it
      const fresh = await sample(warp, server.pid, '');
      expect('a fresh page starts under 45 MB of wasm memory', fresh.wasmMB < 45, `${round(fresh.wasmMB)} MB with one tab`);
      for (let tabs = 2; tabs <= 6; tabs++) await newPane(warp);
      await sleep(4000);
      // An idle pane holds about ten grids the size of the screen. Blank rows must not hold cells
      const idleTabMB = ((await sample(warp, server.pid, '')).wasmMB - fresh.wasmMB) / 5;
      expect('an idle tab keeps under 2.2 MB', idleTabMB < 2.2, `${round(idleTabMB, 2)} MB per tab`);

      // A tab event must not make the other shells run anything
      const traffic = async (action) => {
        const before = await snapshot(warp);
        await action();
        await sleep(2500);
        const after = await snapshot(warp);
        return before.sockets.reduce((sum, socket, i) => sum + after.sockets[i].txBytes - socket.txBytes, 0);
      };
      expect('switching tabs sends nothing to the shells', (await traffic(() => warp.page.keyboard.press('Meta+2'))) === 0, 'bytes sent to open shells');
      const openedBefore = warp.sockets;
      const sentOnOpen = await traffic(() => newPane(warp));
      expect('opening a tab sends nothing to the older shells', sentOnOpen === 0, `${sentOnOpen} bytes sent to ${openedBefore} older shells`);
      const sentOnClose = await traffic(() => warp.page.keyboard.press('Meta+w'));
      expect('closing a tab sends nothing to the shells', sentOnClose === 0, `${sentOnClose} bytes`);

      // Switching tabs must not grow memory
      const beforeSwitches = await sample(warp, server.pid, '');
      for (let i = 0; i < 100; i++) {
        await warp.page.keyboard.press(`Meta+${(i % 5) + 1}`);
        await sleep(150);
      }
      await sleep(2000);
      const afterSwitches = await sample(warp, server.pid, '');
      const switchGrowth = afterSwitches.wasmMB - beforeSwitches.wasmMB;
      expect('100 tab switches keep wasm memory flat', switchGrowth < 5, `${round(switchGrowth)} MB grown, limit 5`);

      // The PTY host must not queue a flood, and must send it in frames worth parsing
      await warp.page.keyboard.press('Meta+1');
      await sleep(500);
      await setUpPane(warp, 0);
      const flooded = await flood(warp, server, 0, { lines: 1000000 });
      expect('a flood reaches the page in large frames', flooded.messageKB > 8, `${round(flooded.messageKB)} KB per frame`);
      expect('the page keeps up with the program', flooded.behindSec < 1.5, `${round(flooded.behindSec)} s behind after ${round(flooded.MB)} MB`);
      expect('the PTY host does not queue the flood', flooded.serverPeakMB < 130, `${round(flooded.serverPeakMB)} MB at its peak`);

      // One pane's history must stay within its memory budget, 128 MB by default. Without it
      // 40 full blocks hold about 210 MB
      const fullBlock = `python3 $F --lines 50000 --done $D/check-${process.pid}.json`;
      const beforeHistory = await sample(warp, server.pid, '');
      for (let i = 0; i < 40; i++) await runCommand(warp, 0, fullBlock);
      await sleep(1500);
      const afterHistory = await sample(warp, server.pid, '');
      const historyGrowth = afterHistory.wasmMB - beforeHistory.wasmMB;
      expect('40 full blocks stay within the history budget', historyGrowth < 165, `${round(historyGrowth)} MB grown, limit 165`);

      // The prompt still works after all of the above
      const prompt = await runCommand(warp, 0, 'echo still-works');
      expect('commands still run', prompt.finished.t > prompt.started.t, 'ran a command after the checks');
      await warp.page.screenshot({ path: path.join(OUT_DIR, 'check.png') });
      await warp.page.close();

      // All panes together must stay within the page limit, here 32 MB. Without it 18 full
      // blocks over three tabs hold about 95 MB, each tab well inside its own budget
      warp = await openWarp(chrome, server.pageUrl, { settings: { MaximumTotalHistoryMemoryMb: 32 } });
      await setUpPane(warp, 0);
      await sleep(2000);

      // Saving a finished block for the host must not copy its output many times over. The
      // first block of coloured output used to grow the page by about 80 MB
      const beforeColour = await sample(warp, server.pid, '');
      await runCommand(warp, 0, `${fullBlock} --mode ansi`);
      await sleep(1500);
      const colourGrowth = (await sample(warp, server.pid, '')).wasmMB - beforeColour.wasmMB;
      expect('a full block of coloured output grows the page by under 30 MB', colourGrowth < 30, `${round(colourGrowth)} MB grown`);

      for (let pane = 1; pane < 3; pane++) {
        await newPane(warp);
        await setUpPane(warp, pane);
      }
      await sleep(2000);
      const beforeTotal = await sample(warp, server.pid, '');
      for (let pane = 0; pane < 3; pane++) {
        await warp.page.keyboard.press(`Meta+${pane + 1}`);
        await sleep(300);
        for (let i = 0; i < 6; i++) await runCommand(warp, pane, fullBlock);
      }
      await sleep(1500);
      const afterTotal = await sample(warp, server.pid, '');
      const totalGrowth = afterTotal.wasmMB - beforeTotal.wasmMB;
      expect('three tabs stay within the limit on all history', totalGrowth < 60, `${round(totalGrowth)} MB grown, limit 60`);
      await warp.page.close();

      // Short commands, on a fresh page so space freed earlier cannot hide their growth. Warp's
      // own hidden commands must not pile up, and the 6 MB budget must hold, which it only
      // does if short blocks are counted at about what they take. Without it 500 hold 14 MB
      warp = await openWarp(chrome, server.pageUrl, { settings: { MaximumHistoryMemoryMb: 6 } });
      await sleep(2000);
      const beforeCommands = await sample(warp, server.pid, '');
      for (let i = 0; i < 150; i++) await runCommand(warp, 0, `echo ${i}`);
      await sleep(1000);
      const perCommand = (((await sample(warp, server.pid, '')).wasmMB - beforeCommands.wasmMB) * 1024) / 150;
      expect('a short command keeps under 45 KB', perCommand < 45, `${round(perCommand)} KB per command`);
      for (let i = 150; i < 500; i++) await runCommand(warp, 0, `echo ${i}`);
      await sleep(1000);
      const commandGrowth = (await sample(warp, server.pid, '')).wasmMB - beforeCommands.wasmMB;
      expect('500 short commands stay within a 6 MB budget', commandGrowth < 9, `${round(commandGrowth)} MB grown, limit 9`);
      await warp.page.close();
      const failed = checks.filter((check) => !check.ok);
      if (failed.length) throw new Error(`${failed.length} of ${checks.length} checks failed`);
      console.log(`all ${checks.length} checks passed`);
      return { checks };
    });
  },
};

const [name, bundleArg] = process.argv.slice(2);
// On T3 the bundle is the one the dev server serves, and the argument only labels the run
const bundle = T3 ? bundleArg || 't3' : bundleArg || process.env.WARP_BUNDLE;
if (!scenarios[name] || !bundle) {
  console.error(`usage: node bench/run.mjs <${Object.keys(scenarios).join('|')}> [bundle dir]`);
  process.exit(2);
}
const chrome = await connectChrome();
if (T3) await checkT3(chrome);
// A run that failed leaves its page open, and a second Warp page would skew the numbers
const stalePages = () =>
  chrome.browser
    .contexts()[0]
    .pages()
    .filter((page) => page.url().startsWith('http://127.0.0.1:') || page.url().startsWith(T3_ORIGIN));
for (const page of stalePages()) await page.close();
let failed = false;
try {
  const started = Date.now();
  const result = await scenarios[name]({ chrome, bundle: path.resolve(bundle) });
  if (result) save(name, { scenario: name, target: T3 ? 't3' : 'standalone', bundle, chrome: chrome.version, seconds: round((Date.now() - started) / 1000), result });
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  for (const page of stalePages()) await page.close().catch(() => {});
  // A scenario's history limits would otherwise stay in T3's settings files
  if (T3) await setT3Settings(chrome, { MaximumHistoryMemoryMb: null, MaximumTotalHistoryMemoryMb: null }).catch(() => {});
  await chrome.browser.close().catch(() => {});
}
process.exit(failed ? 1 : 0);
