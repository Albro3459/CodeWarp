const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const install = "gh release download -R Albro3459/panelwarp --pattern '*.vsix' --dir /tmp --clobber && "
  + 'code --install-extension /tmp/panelwarp-darwin-arm64.vsix --force';
const refusal = "the Warp checkout's patches differ from dev's warp-patches/:\n";

const patch = `From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001
From: Someone <someone@example.com>
Date: Mon, 1 Dec 2026 00:00:00 +0000
Subject: [PATCH 1/1] Change a

---
 a.txt | 1 +
 1 file changed, 1 insertion(+)

diff --git a/a.txt b/a.txt
index 1234567..89abcde 100644
--- a/a.txt
+++ b/a.txt
@@ -1 +1,2 @@
 old
+new line
`;

// Logs what it was asked and answers that only $RELEASED is released
const ghStub = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'release' && args[1] === 'view') {
  fs.appendFileSync(process.env.LOG, 'view ' + args.slice(2).join(' ') + '\n');
  process.exit(args[2] === process.env.RELEASED ? 0 : 1);
}
if (args[0] === 'release' && args[1] === 'create') {
  fs.writeFileSync(process.env.CREATE_ARGS, JSON.stringify(args));
  process.exit(0);
}
process.exit(1);
`;

// Like the real export, it gives every patch a new commit hash, counter and blob index line.
// $EXPORT_MODE makes the Warp checkout's patches differ from dev's
const exportStub = String.raw`#!/usr/bin/env node
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(__dirname, '..', 'warp-patches');
const hash = () => crypto.randomBytes(20).toString('hex');
fs.appendFileSync(process.env.LOG, 'export\n');
for (const name of fs.readdirSync(dir).filter((name) => /^0.*\.patch$/.test(name))) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8')
    .replace(/^From [0-9a-f]{40} /, 'From ' + hash() + ' ')
    .replace(/^Subject: \[PATCH \d+\/\d+\]/m, 'Subject: [PATCH 7/9]')
    .replace(/^index [0-9a-f]+\.\.[0-9a-f]+/m, 'index aaaaaaa..bbbbbbb'));
}
const file = path.join(dir, '0001-a.patch');
const mode = process.env.EXPORT_MODE;
if (mode === 'changed') fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('+new line', '+different line'));
if (mode === 'new') fs.writeFileSync(path.join(dir, '0002-b.patch'), 'From ' + hash() + ' Mon Sep 17 00:00:00 2001\n');
if (mode === 'uncommitted') fs.writeFileSync(path.join(dir, 'uncommitted.patch'), 'diff --git a/x b/x\n');
`;

// Like the real package.sh, it exports the patches again
const packageStub = String.raw`#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
scripts/export-warp-patches.sh
echo "package $* PACKAGE_VERSION=$PACKAGE_VERSION" >>"$LOG"
echo vsix >panelwarp-darwin-arm64.vsix
`;

// A pushed dev with the real release-fork.sh and fork-version.sh, and a local bare origin. Only gh,
// the Warp patch export and packaging are stubs, so nothing is built or released.
function fixture(t, { exportMode = 'same' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panelwarp-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  const createArgs = path.join(dir, 'create-args.json');
  const env = {
    ...process.env,
    PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    LOG: log,
    CREATE_ARGS: createArgs,
    EXPORT_MODE: exportMode,
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  const write = (file, text, mode) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text, { mode });
  };
  const commit = (file, message) => {
    write(file, `${message}\n`);
    git('add', file);
    git('commit', '-qm', message);
  };

  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), ghStub, { mode: 0o755 });
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '--bare', path.join(dir, 'origin.git')], { env });
  git('init', '-q', '-b', 'dev');
  for (const script of ['release-fork.sh', 'fork-version.sh']) {
    write(`scripts/${script}`, fs.readFileSync(path.join(root, 'scripts', script), 'utf8'), 0o755);
  }
  write('scripts/export-warp-patches.sh', exportStub, 0o755);
  write('scripts/package.sh', packageStub, 0o755);
  write('warp-patches/0001-a.patch', patch);
  write('warp-patches/UPSTREAM_COMMIT', '0000000000000000000000000000000000000000\n');
  write('package.json', '{ "version": "0.1.19" }\n');
  write('.gitignore', '*.vsix\n');
  git('add', '-A');
  git('commit', '-qm', 'Base');
  git('remote', 'add', 'origin', path.join(dir, 'origin.git'));
  git('push', '-q', 'origin', 'dev');

  return {
    git,
    write,
    commit,
    version: () => `0.1.19-fork.g${git('rev-parse', '--short', 'HEAD')}`,
    run: (released = '') => {
      const result = spawnSync('scripts/release-fork.sh', { cwd: repo, env: { ...env, RELEASED: released }, encoding: 'utf8' });
      return { code: result.status, out: result.stdout + result.stderr };
    },
    log: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''),
    created: () => (fs.existsSync(createArgs) ? JSON.parse(fs.readFileSync(createArgs, 'utf8')) : null),
  };
}

test('releases dev at HEAD with the install command and the changes since the last release', (t) => {
  const { git, commit, version, run, log, created } = fixture(t);
  git('tag', 'v0.1.19-fork.gbase');
  git('push', '-q', 'origin', 'v0.1.19-fork.gbase');
  // The script fetches the last release's tag itself
  git('tag', '-d', 'v0.1.19-fork.gbase');
  commit('c.txt', 'Second change');
  git('checkout', '-qb', 'feature');
  commit('d.txt', 'Feature inner commit');
  git('checkout', '-q', 'dev');
  git('merge', '-q', '--no-ff', 'feature', '-m', 'Merge feature into dev');
  git('push', '-q', 'origin', 'dev');

  const { code, out } = run();

  assert.equal(code, 0, out);
  assert.equal(log(), `view v${version()} -R Albro3459/panelwarp\nexport\nexport\n`
    + `package darwin-arm64 release-wasm PACKAGE_VERSION=${version()}\n`);
  assert.deepEqual(created(), [
    'release', 'create', `v${version()}`, '-R', 'Albro3459/panelwarp', '--target', git('rev-parse', 'HEAD'),
    '--title', `${version()} for Apple silicon Macs`,
    '--notes', `Build of dev at ${git('rev-parse', '--short', 'HEAD')} for Apple silicon Macs. Install or update with:

\`\`\`sh
${install}
\`\`\`

Then reload the VS Code window.

Changes since v0.1.19-fork.gbase:

- Merge feature into dev
- Second change`,
    '--latest', 'panelwarp-darwin-arm64.vsix',
  ]);
  assert.match(out, new RegExp(`released v${version()}; install it anywhere with:\n  .+--force\n$`));
  // The tracked patches are back, and the VSIX is ignored
  assert.equal(git('status', '--porcelain'), '');
});

test('the first release has no changes list', (t) => {
  const { run, created } = fixture(t);

  assert.equal(run().code, 0);
  assert.match(created()[10], /Then reload the VS Code window\.$/);
});

test('refuses uncommitted changes before anything else', (t) => {
  const { write, run, log, created } = fixture(t);
  write('notes.txt', 'draft\n');

  assert.deepEqual(run(), { code: 2, out: 'commit or stash your changes first\n' });
  assert.equal(log(), '');
  assert.equal(created(), null);
});

test("refuses a dev that isn't pushed", (t) => {
  const { commit, run, log, created } = fixture(t);
  commit('c.txt', 'Unpushed');

  assert.deepEqual(run(), { code: 2, out: 'check out dev as pushed to origin first\n' });
  assert.equal(log(), '');
  assert.equal(created(), null);
});

test("refuses a version that's already released", (t) => {
  const { version, run, log, created } = fixture(t);

  assert.deepEqual(run(`v${version()}`), { code: 2, out: `v${version()} is already released\n` });
  assert.equal(log(), `view v${version()} -R Albro3459/panelwarp\n`);
  assert.equal(created(), null);
});

test("refuses when the Warp checkout's patch content differs from dev's, and puts dev's back", (t) => {
  const { git, version, run, log, created } = fixture(t, { exportMode: 'changed' });

  assert.deepEqual(run(), { code: 2, out: `${refusal}-+new line\n++different line\n` });
  assert.equal(log(), `view v${version()} -R Albro3459/panelwarp\nexport\n`);
  assert.equal(created(), null);
  assert.equal(git('status', '--porcelain'), '');
});

test("refuses a patch or uncommitted Warp edits that dev doesn't have", (t) => {
  for (const [exportMode, file] of [['new', '0002-b.patch'], ['uncommitted', 'uncommitted.patch']]) {
    const { git, run, created } = fixture(t, { exportMode });

    assert.deepEqual(run(), { code: 2, out: `${refusal}warp-patches/${file}\n` });
    assert.equal(created(), null);
    // dev's patches are back, and the extra file stays to show what differs
    assert.equal(git('status', '--porcelain'), `?? warp-patches/${file}`);
  }
});
