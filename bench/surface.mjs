// Functional checks for the Warp surface in the T3 dev server (docs/warp-surface-plan.md, stage 1).
// Each prints PASS or FAIL lines and exits non-zero if one fails. Usage:
//   node bench/surface.mjs <check>
// The dev server must run with T3CODE_WARP_BUNDLE_DIR and T3CODE_PANELWARP_DIR set, and the bench
// Chrome must hold a session on BENCH_T3_ORIGIN (see t3.mjs)
import { connectChrome, openBackgroundPage, round, runCommand, save, sleep, snapshot, waitPrompt } from './lib.mjs';
import { T3_ORIGIN, checkT3 } from './t3.mjs';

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
      if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`);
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
};

const [name] = process.argv.slice(2);
if (!scenarios[name]) {
  console.error(`usage: node bench/surface.mjs <${Object.keys(scenarios).join('|')}>`);
  process.exit(2);
}
const chrome = await connectChrome();
let failed = false;
try {
  await checkT3(chrome);
  // Another page on the origin would write T3's own keys during the check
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
