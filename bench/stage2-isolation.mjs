import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const inside = (root, candidate) => candidate.startsWith(`${root}${path.sep}`);

// Resolve existing ancestors too, so a missing leaf cannot hide a symlink escape. The native
// realpath also gives the disk's own letter case, so ~/.T3 is the live ~/.t3
export function canonical(file) {
  const absolute = path.resolve(file);
  if (fs.existsSync(absolute)) return fs.realpathSync.native(absolute);
  return path.join(canonical(path.dirname(absolute)), path.basename(absolute));
}

export function safeStateDir(stateDir, sandbox) {
  const state = canonical(stateDir);
  const live = canonical(path.join(os.homedir(), '.t3'));
  if (state === live || inside(live, state)) throw new Error('refusing real T3 home');
  if (sandbox && !inside(canonical(sandbox), state)) throw new Error('state escaped runner sandbox');
  return state;
}

export function localOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || Number(url.port) < 49152 || url.href !== `${url.origin}/`) {
    throw new Error('Stage 2 needs an explicit high-port 127.0.0.1 HTTP origin');
  }
  return url.origin;
}

export function readRun(runFile, { runtime = true } = {}) {
  const file = canonical(runFile);
  const run = JSON.parse(fs.readFileSync(file, 'utf8'));
  const sandbox = canonical(run.sandbox);
  if (run.version !== 1 || run.kind !== 'warp-stage2' || canonical(path.join(sandbox, 'run.json')) !== file) {
    throw new Error('not a runner-created Stage 2 manifest');
  }
  if (fs.statSync(sandbox).mode & 0o077) throw new Error('runner sandbox must be private');
  process.kill(run.runnerPid, 0);
  if (canonical(run.baseDir) !== path.join(sandbox, 't3') || safeStateDir(run.stateDir, sandbox) !== path.join(sandbox, 't3/userdata')) {
    throw new Error('unexpected runner state path');
  }
  localOrigin(run.proxyOrigin);
  localOrigin(run.serverOrigin);
  if (run.serverOrigin === run.proxyOrigin) throw new Error('proxy must have its own origin');
  if (canonical(run.controlSocket) !== path.join(sandbox, 'control.sock')) throw new Error('control socket escaped sandbox');
  if (runtime) {
    const stateFile = path.join(run.stateDir, 'server-runtime.json');
    if (!inside(sandbox, canonical(stateFile))) throw new Error('runtime file escaped sandbox');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!Number.isSafeInteger(run.serverPid) || run.serverPid <= 0 || state.pid !== run.serverPid || state.origin !== run.serverOrigin || state.port !== Number(new URL(run.serverOrigin).port) || state.startedAt !== run.startedAt) {
      throw new Error('server runtime does not match runner-captured identity');
    }
    process.kill(run.serverPid, 0);
  }
  return run;
}

export function stage2BenchRun(env = process.env) {
  if (env.BENCH_STAGE2_SANDBOX && !env.BENCH_STAGE2_RUN_FILE) throw new Error('Stage 2 requires its runner manifest');
  if (!env.BENCH_STAGE2_RUN_FILE) return null;
  if (!env.BENCH_T3_ORIGIN || !env.BENCH_T3_STATE_DIR) throw new Error('Stage 2 requires explicit proxy origin and state directory');
  const run = readRun(env.BENCH_STAGE2_RUN_FILE);
  if (localOrigin(env.BENCH_T3_ORIGIN) !== run.proxyOrigin || canonical(env.BENCH_T3_STATE_DIR) !== canonical(run.stateDir)) {
    throw new Error('bench origin/state do not match the runner');
  }
  return run;
}
