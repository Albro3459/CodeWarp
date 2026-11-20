const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const TOML = require('smol-toml');

const { SettingsStore } = require('../settingsStore');

const bindings = '"editor_view:insert_autosuggestion": ctrl-space\n';

function fixture(t) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'panelwarp-store-')), 'settings');
  const logs = [];
  const store = new SettingsStore({ dir, log: (message) => logs.push(message) });
  const events = [];
  const waiting = [];
  store.subscribe((changes, origin) => {
    events.push({ changes, origin });
    waiting.shift()?.();
  });
  t.after(() => {
    store.close();
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });
  const file = (name) => path.join(dir, name);
  return {
    store,
    dir,
    logs,
    events,
    file,
    readFile: (name) => fs.readFileSync(file(name), 'utf8'),
    writeFile: (name, text) => fs.writeFileSync(file(name), text),
    /** Resolves on the next event; fails after 3 s so a missed fs.watch event can't hang the test. */
    nextEvent() {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no settings event within 3 s')), 3000);
        waiting.push(() => {
          clearTimeout(timer);
          resolve(events.at(-1));
        });
      });
    },
  };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('load returns null for an empty folder and the entries after a save', async (t) => {
  const f = fixture(t);
  assert.equal(await f.store.load(), null);
  await f.store.save({ FontSize: '"14"', SomeState: '{"a":1}' });
  assert.deepEqual(await f.store.load(), { FontSize: '"14"', SomeState: '{"a":1}' });
});

test('settings, keybindings and other entries each land in their file and round-trip', async (t) => {
  const f = fixture(t);
  const entries = { FontSize: '"14"', CustomKeybindings: JSON.stringify(bindings), SomeState: '{"a":1}' };
  await f.store.save(entries);
  assert.equal(TOML.parse(f.readFile('settings.toml')).appearance.text.font_size, 14);
  assert.match(f.readFile('settings.toml'), /^# Warp's settings for T3 Code/);
  assert.equal(f.readFile('keybindings.yaml'), bindings);
  assert.deepEqual(JSON.parse(f.readFile('entries.json')), { SomeState: '{"a":1}' });
  assert.deepEqual(fs.readdirSync(f.dir).sort(), ['entries.json', 'keybindings.yaml', 'settings.toml']);
  const fresh = new SettingsStore({ dir: f.dir });
  t.after(() => fresh.close());
  assert.deepEqual(await fresh.load(), entries);
});

test('removing a setting drops it from settings.toml and removing keybindings resets them', async (t) => {
  const f = fixture(t);
  await f.store.save({ FontSize: '"14"', CustomKeybindings: JSON.stringify(bindings) });
  await f.store.save({ FontSize: null, CustomKeybindings: null });
  assert.equal(TOML.parse(f.readFile('settings.toml')).appearance, undefined);
  assert.match(f.readFile('keybindings.yaml'), /^# Warp's keybindings for T3 Code/);
  assert.deepEqual(await f.store.load(), {});
});

test('saves run one at a time in call order', async (t) => {
  const f = fixture(t);
  const first = f.store.save({ FontSize: '"14"', SomeState: '"one"' });
  const second = f.store.save({ FontSize: '"16"', SomeState: '"two"' });
  await Promise.all([first, second]);
  assert.equal(TOML.parse(f.readFile('settings.toml')).appearance.text.font_size, 16);
  assert.deepEqual(JSON.parse(f.readFile('entries.json')), { SomeState: '"two"' });
  assert.deepEqual(f.events.map((event) => event.changes.FontSize), ['"14"', '"16"']);
});

test('subscribers get saves with their origin', async (t) => {
  const f = fixture(t);
  const origin = { socket: 1 };
  await f.store.save({ FontSize: '"14"' }, origin);
  assert.deepEqual(f.events, [{ changes: { FontSize: '"14"' }, origin }]);
});

test('an edit to settings.toml reaches subscribers without an origin', { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  await f.store.save({ FontSize: '"14"', SomeState: '"kept"' });
  await pause(300);
  f.events.length = 0;
  const edited = f.nextEvent();
  f.writeFile('settings.toml', '[appearance.text]\nfont_size = 19\n');
  assert.deepEqual(await edited, { changes: { FontSize: '"19"' }, origin: undefined });
});

test("the store's own save does not come back as a disk edit", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  await f.store.save({ FontSize: '"14"', CustomKeybindings: JSON.stringify(bindings), SomeState: '"x"' }, 'tab');
  await pause(500);
  assert.deepEqual(f.events.map((event) => event.origin), ['tab']);
});

test('a broken settings.toml keeps the last settings and still applies keybindings', { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  await f.store.save({ FontSize: '"14"' });
  await pause(300);
  f.events.length = 0;
  const edited = f.nextEvent();
  fs.writeFileSync(f.file('settings.toml'), '[broken');
  f.writeFile('keybindings.yaml', bindings);
  assert.deepEqual(await edited, { changes: { CustomKeybindings: JSON.stringify(bindings) }, origin: undefined });
  assert.deepEqual(await f.store.load(), { FontSize: '"14"', CustomKeybindings: JSON.stringify(bindings) });
  assert.match(f.logs.join('\n'), /settings\.toml/);
});

test('close stops disk edits from reaching subscribers', { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  await f.store.save({ FontSize: '"14"' });
  await pause(300);
  f.events.length = 0;
  f.store.close();
  f.writeFile('settings.toml', '[appearance.text]\nfont_size = 19\n');
  await pause(500);
  assert.deepEqual(f.events, []);
});

test('an edit just before a save reaches subscribers before the save', { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  await f.store.save({ FontSize: '"14"' });
  await pause(300);
  f.events.length = 0;
  f.writeFile('settings.toml', '[appearance.text]\nfont_size = 19\n');
  await f.store.save({ ZoomLevel: '"110"' }, 'tab');
  assert.deepEqual(f.events, [
    { changes: { FontSize: '"19"' }, origin: undefined },
    { changes: { ZoomLevel: '"110"' }, origin: 'tab' },
  ]);
  const doc = TOML.parse(f.readFile('settings.toml'));
  assert.equal(doc.appearance.text.font_size, 19);
  assert.equal(doc.appearance.window.zoom_level, 110);
  await pause(300);
  assert.equal(f.events.length, 2);
});

test('a save of another entry keeps a hand edit to entries.json', async (t) => {
  const f = fixture(t);
  await f.store.save({ SomeState: '"one"' });
  f.writeFile('entries.json', '{"SomeState": "\\"edited\\""}\n');
  await f.store.save({ OtherState: '"two"' }, 'tab');
  assert.deepEqual(JSON.parse(f.readFile('entries.json')), { OtherState: '"two"', SomeState: '"edited"' });
  assert.deepEqual(f.events.slice(1), [
    { changes: { SomeState: '"edited"' }, origin: undefined },
    { changes: { OtherState: '"two"' }, origin: 'tab' },
  ]);
});

test('a broken settings.toml fails the first load and is kept over after a good one', async (t) => {
  const f = fixture(t);
  f.writeFile('settings.toml', '[broken');
  await assert.rejects(f.store.load(), /settings\.toml/);
  f.writeFile('settings.toml', '[appearance.text]\nfont_size = 14\n');
  assert.deepEqual(await f.store.load(), { FontSize: '"14"' });
  f.writeFile('settings.toml', '[broken');
  f.writeFile('keybindings.yaml', bindings);
  assert.deepEqual(await f.store.load(), { FontSize: '"14"', CustomKeybindings: JSON.stringify(bindings) });
});

test('keybindings that are not a JSON string are not saved or sent', async (t) => {
  const f = fixture(t);
  await f.store.save({ CustomKeybindings: JSON.stringify(bindings) });
  f.events.length = 0;
  await f.store.save({ CustomKeybindings: '{not json' });
  await f.store.save({ CustomKeybindings: '42' });
  assert.deepEqual(f.events, []);
  assert.equal(f.readFile('keybindings.yaml'), bindings);
  assert.deepEqual(await f.store.load(), { CustomKeybindings: JSON.stringify(bindings) });
});

test('a __proto__ key is ignored', async (t) => {
  const f = fixture(t);
  await f.store.save(JSON.parse('{"__proto__": "\\"x\\"", "SomeState": "\\"one\\""}'), 'tab');
  assert.deepEqual(f.events, [{ changes: { SomeState: '"one"' }, origin: 'tab' }]);
  assert.deepEqual(JSON.parse(f.readFile('entries.json')), { SomeState: '"one"' });
  const entries = await f.store.load();
  assert.equal(Object.hasOwn(entries, '__proto__'), false);
  assert.equal(Object.getPrototypeOf(entries), Object.prototype);
});

test('removing a prototype-named key sends null', async (t) => {
  const f = fixture(t);
  await f.store.save({ constructor: '"x"' });
  await f.store.save({ constructor: null }, 'tab');
  assert.deepEqual(f.events.at(-1), { changes: { constructor: null }, origin: 'tab' });
  assert.equal(Object.hasOwn(await f.store.load(), 'constructor'), false);
  assert.deepEqual(JSON.parse(f.readFile('entries.json')), {});
});

test('a deleted folder works again on the next save', { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  await f.store.save({ FontSize: '"14"' });
  fs.rmSync(f.dir, { recursive: true, force: true });
  await pause(300);
  await f.store.save({ ZoomLevel: '"110"' });
  assert.deepEqual(await f.store.load(), { ZoomLevel: '"110"' });
  await pause(300);
  f.events.length = 0;
  const edited = f.nextEvent();
  f.writeFile('settings.toml', '[appearance.text]\nfont_size = 19\n');
  assert.deepEqual(await edited, { changes: { FontSize: '"19"', ZoomLevel: null }, origin: undefined });
});

test('a save over the 2 MiB total keeps the old values, and removals make room', async (t) => {
  const f = fixture(t);
  const big = 'x'.repeat(1536 * 1024);
  const more = 'y'.repeat(1024 * 1024);
  await f.store.save({ Big: big });
  f.events.length = 0;
  await f.store.save({ More: more, FontSize: '"14"' }, 'tab');
  assert.deepEqual(f.events, [{ changes: { FontSize: '"14"' }, origin: 'tab' }]);
  assert.match(f.logs.join('\n'), /2 MiB.*More/);
  assert.deepEqual(Object.keys(JSON.parse(f.readFile('entries.json'))), ['Big']);
  await f.store.save({ Big: null }, 'tab');
  assert.deepEqual(f.events.at(-1), { changes: { Big: null }, origin: 'tab' });
  await f.store.save({ More: more }, 'tab');
  assert.deepEqual(f.events.at(-1), { changes: { More: more }, origin: 'tab' });
  assert.deepEqual(await f.store.load(), { FontSize: '"14"', More: more });
});

test('entries.json values that are not strings are dropped', async (t) => {
  const f = fixture(t);
  await f.store.save({ SomeState: '"one"' });
  f.events.length = 0;
  f.writeFile('entries.json', '{"SomeState": "\\"two\\"", "Obj": {"a": 1}, "Num": 5}\n');
  assert.deepEqual(await f.store.load(), { SomeState: '"two"' });
  assert.match(f.logs.join('\n'), /entries\.json.*Obj, Num/);
  await f.store.load();
  assert.deepEqual(f.events, [{ changes: { SomeState: '"two"' }, origin: undefined }]);
});

test('writeFile replaces a settings file the editor read and hands subscribers the change at once', async (t) => {
  const f = fixture(t);
  await f.store.save({ FontSize: '"14"' });
  const read = f.readFile('settings.toml');
  f.events.length = 0;
  const edited = '[appearance.text]\nfont_size = 19\n';
  assert.deepEqual(await f.store.writeFile('settings.toml', edited, read), { status: 'saved' });
  assert.equal(f.readFile('settings.toml'), edited);
  assert.deepEqual(f.events, [{ changes: { FontSize: '"19"' }, origin: undefined }]);
  const header = f.readFile('keybindings.yaml');
  assert.deepEqual(await f.store.writeFile('keybindings.yaml', bindings, header), { status: 'saved' });
  assert.deepEqual(f.events.at(-1), { changes: { CustomKeybindings: JSON.stringify(bindings) }, origin: undefined });
  // A retry whose first answer was lost finds its own text there
  const count = f.events.length;
  assert.deepEqual(await f.store.writeFile('keybindings.yaml', bindings, header), { status: 'saved' });
  assert.equal(f.events.length, count);
});

test('writeFile compares the file without a leading BOM, which T3 drops when it reads', async (t) => {
  const f = fixture(t);
  await f.store.load();
  f.writeFile('keybindings.yaml', `\uFEFF${bindings}`);
  const edited = `${bindings}"workspace:toggle_command_palette": none\n`;
  assert.deepEqual(await f.store.writeFile('keybindings.yaml', edited, bindings), { status: 'saved' });
  assert.equal(f.readFile('keybindings.yaml'), edited);
  assert.deepEqual(await f.store.writeFile('keybindings.yaml', bindings, `\uFEFF${edited}`), {
    status: 'conflict',
    current: edited,
  });
});

test('writeFile refuses a file that takes the entries over 2 MiB', async (t) => {
  const f = fixture(t);
  await f.store.load();
  const large = `# ${'x'.repeat(2 * 1024 * 1024)}\n${bindings}`;
  const refused = await f.store.writeFile('keybindings.yaml', large, '');
  assert.equal(refused.status, 'invalid');
  assert.match(refused.message, /2 MiB/);
  assert.equal(fs.existsSync(f.file('keybindings.yaml')), false);
});

test('writeFile reads a missing file as empty', async (t) => {
  const f = fixture(t);
  await f.store.load();
  assert.deepEqual(await f.store.writeFile('keybindings.yaml', bindings, ''), { status: 'saved' });
  assert.equal(f.readFile('keybindings.yaml'), bindings);
});

test('writeFile refuses a file that changed since the editor read it, and TOML that does not parse', async (t) => {
  const f = fixture(t);
  await f.store.save({ FontSize: '"14"' });
  const read = f.readFile('settings.toml');
  await f.store.save({ FontSize: '"16"' });
  const current = f.readFile('settings.toml');
  f.events.length = 0;
  assert.deepEqual(await f.store.writeFile('settings.toml', '[appearance.text]\nfont_size = 19\n', read), {
    status: 'conflict',
    current,
  });
  const invalid = await f.store.writeFile('settings.toml', '[broken', current);
  assert.equal(invalid.status, 'invalid');
  assert.match(invalid.message, /./);
  // Warp parses keybindings.yaml itself
  const header = f.readFile('keybindings.yaml');
  assert.deepEqual(await f.store.writeFile('keybindings.yaml', ': [', header), { status: 'saved' });
  assert.equal(f.readFile('settings.toml'), current);
  assert.throws(() => f.store.writeFile('entries.json', '{}', ''), /not a settings file/);
  assert.throws(() => f.store.writeFile('../settings.toml', '', ''), /not a settings file/);
});
