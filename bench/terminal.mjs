// Step 7 of docs/warp-surface-plan.md: Warp in T3 is only a terminal (done-when item 11). Drives
// Warp in the dev T3 page and prints PASS or FAIL lines. Usage:
//   node bench/terminal.mjs [screenshot dir]
// What only shows on Warp's canvas (the palette, the settings sidebar, the tab bar, the block menu,
// the Warpify footer) goes to screenshots in the given folder, for a person to look at. Keep that
// folder out of the repo: screenshots show the user's name and host. The dev server must serve a
// bundle built with terminal_only. Never presses Enter unless Warp has the focus
import fs from 'node:fs';
import path from 'node:path';
import { OUT_DIR, connectChrome, pageNow, round, runCommand, save, sleep } from './lib.mjs';
import { T3_ORIGIN, attachWarpFrame, checkT3, openT3 } from './t3.mjs';

const checks = [];
function expect(name, ok, detail) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`);
}

const shots = process.argv[2] ? path.resolve(process.argv[2]) : null;
const out = (name) => path.join(OUT_DIR, name);
const fresh = (name) => fs.rmSync(out(name), { force: true });
const lines = (name) => (fs.existsSync(out(name)) ? fs.readFileSync(out(name), 'utf8').trim().split('\n') : []);

// Host hooks Warp's AI and agent features would call (app/src/platform/wasm.rs). T3's host page
// defines none of them, so spies count any attempt
const HOST_HOOKS = [
  'warpPanelGenerateCommands',
  'warpPanelNextCommand',
  'warpPanelPromptSuggestion',
  'warpPanelAgentConversations',
  'warpPanelAgentConversationSummary',
  'warpPanelOpenAgentConversation',
  'warpPanelStoreApiKey',
];

const chrome = await connectChrome();
let failed = false;
try {
  await checkT3(chrome);
  for (const page of chrome.browser.contexts()[0].pages()) if (page.url().startsWith(T3_ORIGIN)) await page.close();
  const t3 = await openT3(chrome, '/');
  const { page } = t3;
  // Only Warp's frame: T3's own page is not under test here
  const requests = [];
  page.on('request', (request) => {
    if (request.frame() !== page.mainFrame()) requests.push(request.url());
  });
  await page.locator('[data-testid=sidebar-row-card]').first().click();
  await sleep(1500);
  if ((await page.locator('[data-right-panel-toggle]').getAttribute('aria-pressed')) !== 'true') {
    await page.locator('[data-right-panel-toggle]').click();
    await sleep(700);
  }
  const warpTab = page.locator('[data-right-panel-tab-list]').getByText('Warp', { exact: true });
  if (await warpTab.isVisible()) await warpTab.click();
  else if (await page.locator('[aria-label="Open a surface"]').isVisible()) await page.keyboard.press('w');
  else {
    await page.locator('[aria-label="Add panel surface"]').click();
    await page.getByRole('menuitem', { name: /Warp/ }).click();
  }
  const warp = await attachWarpFrame(t3, { prompt: false });
  const frameEl = page.locator('[data-testid=warp-frame]');
  await frameEl.focus();
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('data-testid') === 'warp-frame');
  const guard = async () => {
    if (!(await focused())) throw new Error('Warp does not have the focus');
  };
  await warp.frame.evaluate((hooks) => {
    window.__hostCalls = [];
    for (const hook of hooks) {
      window[hook] = (...args) => {
        window.__hostCalls.push(hook);
        return Promise.reject(new Error('not in T3'));
      };
    }
  }, HOST_HOOKS);

  // The pane's socket: the newest one that has shown a prompt
  const paneSocket = () =>
    warp.frame.evaluate(() => {
      const sockets = window.__bench.sockets;
      for (let i = sockets.length - 1; i >= 0; i--) if (sockets[i].hooks.some((h) => h.name === 'Precmd')) return i;
      return 0;
    });
  await warp.frame.waitForFunction(() => window.__bench.sockets.some((s) => s.hooks.some((h) => h.name === 'Precmd')), null, { timeout: 60000 });
  let socket = await paneSocket();
  const run = (command) => runCommand(warp, socket, command, { guard });
  // Presses Enter until the shell gets the line (`hook` after `since`): Warp can miss an Enter that
  // lands while it is still reacting to the typing. Then waits for the next prompt
  const submit = async (since, hook = 'Preexec') => {
    let ran = false;
    for (let attempt = 0; attempt < 5 && !ran; attempt++) {
      await sleep(300);
      await guard();
      await page.keyboard.press('Enter');
      ran = await warp.frame
        .evaluate(([i, t, name]) => window.__bench.waitHook(i, name, t, 3000), [socket, since, hook])
        .then(() => true, () => false);
    }
    if (ran) await warp.frame.evaluate(([i, t]) => window.__bench.waitHook(i, 'Precmd', t, 10000), [socket, since]).catch(() => null);
    return ran;
  };
  await run(`D=${OUT_DIR}`);

  // Typing and a literal #: with the AI command search on, # at the start opens it instead
  const typed = await pageNow(warp);
  await guard();
  await page.keyboard.type('# a literal hash');
  // zsh sends no preexec for a comment, but the next prompt shows the line was run
  const hashRan = await submit(typed, 'Precmd');
  expect('# types a literal # (the shell gets the line)', hashRan, hashRan ? 'the line ran in the shell' : 'the shell never got it');
  await sleep(500);

  // A failed command, then the host hooks AI would call
  await run('false');
  await sleep(1500);
  const hostCalls = await warp.frame.evaluate(() => window.__hostCalls);
  expect('a failed command makes no host call', hostCalls.length === 0, hostCalls.join(', ') || 'none');

  // Shift-Enter for a second line, run as one command
  fresh('term-line1');
  fresh('term-line2');
  const multi = await pageNow(warp);
  await guard();
  await page.keyboard.type('echo one > $D/term-line1');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('echo two > $D/term-line2');
  await submit(multi);
  const preexecs = await warp.frame.evaluate(([i, t]) => window.__bench.sockets[i].hooks.filter((h) => h.name === 'Preexec' && !h.inBand && h.t > t).length, [socket, multi]);
  expect('Shift-Enter edits a second line, run as one command', lines('term-line1')[0] === 'one' && lines('term-line2')[0] === 'two' && preexecs === 1,
    `${lines('term-line1')[0] ?? '-'} / ${lines('term-line2')[0] ?? '-'}, ${preexecs} command`);

  // Tab completes a unique folder name
  const dir = out('term-tab-completion-unique');
  fs.mkdirSync(dir, { recursive: true });
  fresh('term-tab');
  const tabbed = await pageNow(warp);
  await guard();
  // Warp completes paths itself and doesn't expand $D
  await page.keyboard.type(`cd ${OUT_DIR}/term-tab-compl`);
  await sleep(500);
  await page.keyboard.press('Tab');
  await sleep(800);
  await page.keyboard.type(' && pwd > $D/term-tab; cd -');
  await submit(tabbed);
  await sleep(300);
  expect('Tab completes', lines('term-tab')[0] === fs.realpathSync(dir) || lines('term-tab')[0] === dir, `shell went to ${lines('term-tab')[0] ?? 'nowhere'}`);
  if (shots) await page.screenshot({ path: path.join(shots, 'term-1-after-tab.png') });

  // History: an autosuggestion accepted with the right arrow, then Ctrl-R
  fresh('term-history');
  await run('echo autosuggest-marker >> $D/term-history');
  const suggested = await pageNow(warp);
  await guard();
  await page.keyboard.type('echo autosugg');
  await sleep(800);
  await page.keyboard.press('ArrowRight');
  await submit(suggested);
  await sleep(300);
  expect('history autosuggestions complete a command', lines('term-history').length === 2, `${lines('term-history').length} of 2 lines`);
  const searched = await pageNow(warp);
  await guard();
  await page.keyboard.press('Control+r');
  await sleep(800);
  await page.keyboard.type('autosuggest-mark');
  await sleep(800);
  if (shots) await page.screenshot({ path: path.join(shots, 'term-2-ctrl-r.png') });
  // Enter picks the command into the input, and the next runs it
  await guard();
  await page.keyboard.press('Enter');
  await sleep(500);
  await submit(searched);
  await sleep(300);
  expect('Ctrl-R finds and runs a command from history', lines('term-history').length === 3, `${lines('term-history').length} of 3 lines`);

  // What only shows on the canvas
  if (shots) {
    await page.screenshot({ path: path.join(shots, 'term-3-tab-bar.png') });
    for (const search of ['agent', 'code', 'notebook', 'file', 'drive', 'ai']) {
      await guard();
      await page.keyboard.press('Meta+p');
      await sleep(800);
      await page.keyboard.type(search);
      await sleep(600);
      await page.screenshot({ path: path.join(shots, `term-4-palette-${search}.png`) });
      await page.keyboard.press('Escape');
      await sleep(400);
    }
    // Warp's settings open as a tab of their own, which Cmd+W closes
    await guard();
    await page.keyboard.press('Meta+Comma');
    await sleep(1200);
    await page.screenshot({ path: path.join(shots, 'term-5-settings.png') });
    // The settings search covers every page, the keyboard shortcuts included
    for (const search of ['agent', 'notebook', 'code review', 'drive']) {
      await page.keyboard.press('Meta+a');
      await page.keyboard.type(search);
      await sleep(700);
      await page.screenshot({ path: path.join(shots, `term-5-settings-${search.replace(' ', '-')}.png`) });
    }
    await page.keyboard.press('Meta+w');
    await sleep(800);
    await frameEl.focus();
    await page.keyboard.press('Meta+Shift+b');
    await page.keyboard.press('Meta+Alt+Shift+b');
    await sleep(500);
    await page.screenshot({ path: path.join(shots, 'term-6-no-side-panels.png') });
    // Warpify: a bash inside zsh, which should offer it without a "Use agent" button
    await run('cd $D');
    // Enter until bash starts: Warp can miss one that lands while it reacts to the typing
    const bashed = await pageNow(warp);
    await guard();
    // Warp offers Warpify only for a bare shell name (SUBSHELL_COMMAND_REGEXES in warpify/settings.rs)
    await page.keyboard.type('bash');
    for (let attempt = 0; attempt < 5; attempt++) {
      await sleep(300);
      await guard();
      await page.keyboard.press('Enter');
      const started = await warp.frame
        .evaluate(([i, t]) => window.__bench.waitHook(i, 'Preexec', t, 3000), [socket, bashed])
        .then(() => true, () => false);
      if (started) break;
    }
    await sleep(2500);
    await page.screenshot({ path: path.join(shots, 'term-7-warpify-bash.png') });
    await guard();
    await page.keyboard.type('exit');
    await page.keyboard.press('Enter');
    await warp.frame.evaluate(([i, t]) => window.__bench.waitHook(i, 'Precmd', t, 10000), [socket, bashed]).catch(() => null);
    // The block menu of the last block
    const box = await frameEl.boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 3, { button: 'right' });
    await sleep(800);
    await page.screenshot({ path: path.join(shots, 'term-8-block-menu.png') });
    await page.keyboard.press('Escape');
    console.log(`screenshots in ${shots}`);
  }

  const offOrigin = [...new Set(requests.filter((url) => !url.startsWith(`${T3_ORIGIN}/`) && !url.startsWith(`${T3_ORIGIN.replace(/^http/, 'ws')}/`) && !/^(data|blob):/.test(url)))];
  expect('nothing in Warp\'s frame goes off the dev origin', offOrigin.length === 0, offOrigin.join(', ') || `${requests.length} requests, all same-origin`);
  save('terminal', { scenario: 'terminal', chrome: chrome.version, checks });
  await page.close();
  failed = checks.some((check) => !check.ok);
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await chrome.browser.close().catch(() => {});
}
process.exit(failed ? 1 : 0);
