// Observe lazy daemon spawns without starting one before Warp is used
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
// The source launcher normally reads repo env files. Fixtures use no live configuration
const readFile = fs.readFileSync;
const repoRoot = process.env.BENCH_STAGE2_REPO_ROOT;
fs.readFileSync = function (file) {
  if (repoRoot && typeof file === 'string' && [path.join(repoRoot, '.env'), path.join(repoRoot, '.env.local')].includes(file)) return '';
  return readFile.apply(this, arguments);
};
const original = childProcess.spawn;
childProcess.spawn = function (command, args, options) {
  const child = original.apply(this, arguments);
  const stateFile = options?.env?.WARP_PANEL_STATE;
  const sandbox = process.env.BENCH_STAGE2_SANDBOX;
  if (sandbox && stateFile && args?.[0] === process.env.BENCH_STAGE2_DAEMON_SCRIPT && fs.realpathSync(path.dirname(stateFile)).startsWith(`${fs.realpathSync(sandbox)}${path.sep}`)) {
    const message = { type: 'stage2-daemon', pid: child.pid, stateFile, nonce: options.env.WARP_PANEL_NONCE };
    if (child.pid && process.connected) process.send(message);
    child.once('exit', () => {
      if (process.connected) process.send({ type: 'stage2-daemon-exit', pid: child.pid });
    });
  }
  return child;
};
syncBuiltinESMExports();
