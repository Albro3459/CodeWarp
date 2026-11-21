// Runs in the page before its own scripts. Records load phases, WebSocket traffic, the shell
// hooks Warp reads, long tasks and frame times on window.__bench. Hook values are never kept,
// only their names and arrival times. In T3 Code it runs in Warp's iframe under /api/warp/, and
// scripts that drive T3 skip T3's own page (see t3.mjs). It also runs in an iframe's first,
// empty document: when T3 touches the frame before it loads, the browser keeps that window for
// the host page, and init scripts don't run again. Its records then start there, minus the load
// phases read from the old document
(() => {
  const inFrame = window.parent !== window;
  if (window.__bench || (inFrame && !location.pathname.startsWith('/api/warp/') && location.href !== 'about:blank')) return;
  const now = () => performance.now();
  const bench = { marks: {}, sockets: [], leases: [], memory: null, longTasks: [], longFrames: [], frameTimes: [], keyTimes: [] };
  window.__bench = bench;
  const mark = (name) => {
    bench.marks[name] ??= now();
  };
  const waiters = new Set();
  const runWaiters = () => {
    for (const waiter of waiters) if (waiter()) waiters.delete(waiter);
  };

  // wasm compile and instantiate. The instance's memory is how much linear memory Warp holds
  const compileStreaming = WebAssembly.compileStreaming;
  WebAssembly.compileStreaming = function (source) {
    mark('compileStart');
    return compileStreaming.call(this, source).then((module) => {
      mark('compileEnd');
      return module;
    });
  };
  const instantiate = WebAssembly.instantiate;
  WebAssembly.instantiate = function (...args) {
    mark('instantiateStart');
    return instantiate.apply(this, args).then((result) => {
      mark('instantiateEnd');
      const instance = result instanceof WebAssembly.Instance ? result : result.instance;
      if (instance?.exports?.memory) bench.memory = instance.exports.memory;
      return result;
    });
  };

  const cacheMatch = Cache.prototype.match;
  Cache.prototype.match = function (...args) {
    mark('cacheMatchStart');
    return cacheMatch.apply(this, args).then((response) => {
      mark(response ? 'cacheHit' : 'cacheMiss');
      return response;
    });
  };

  // The loading overlay's status text and the canvas tell which phase the page host is in
  const observer = new MutationObserver(() => {
    const status = document.querySelector('#loading .status')?.textContent ?? '';
    if (status.startsWith('Downloading')) mark('downloadProgress');
    if (status.startsWith('Compiling')) mark('downloaded');
    if (status.startsWith('Starting your shell')) mark('initialized');
    if (document.querySelector('canvas') && !bench.marks.canvas) {
      mark('canvas');
      requestAnimationFrame(() => requestAnimationFrame(() => mark('canvasFrame')));
    }
    if (document.querySelector('#loading.done')) {
      mark('overlayHiding');
      observer.disconnect();
    }
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });

  // Hooks are `ESC P $ d <hex JSON> ESC \` or `ESC ] 9278 ; d ; <hex JSON> BEL`
  const OSC = [0x5d, 0x39, 0x32, 0x37, 0x38, 0x3b, 0x64, 0x3b];
  const MAX_HOOK_BYTES = 4 * 1024 * 1024;
  function hookStart(data, esc) {
    if (data[esc + 1] === 0x50 && data[esc + 2] === 0x24 && data[esc + 3] === 0x64) return { skip: 4, end: 'dcs' };
    if (OSC.every((byte, i) => data[esc + 1 + i] === byte)) return { skip: 9, end: 'osc' };
    return null;
  }
  function hookEnd(data, from, kind) {
    for (let i = from; i < data.length; i++) {
      if (kind === 'osc' && data[i] === 0x07) return { at: i, length: 1 };
      if (kind === 'dcs' && data[i] === 0x1b && data[i + 1] === 0x5c) return { at: i, length: 2 };
    }
    return null;
  }
  function parseHook(hex) {
    let json = '';
    for (let i = 0; i + 1 < hex.length; i += 2) {
      json += String.fromCharCode(parseInt(String.fromCharCode(hex[i], hex[i + 1]), 16));
    }
    const name = /"hook"\s*:\s*"(\w+)"/.exec(json)?.[1];
    if (!name) return null;
    const inBand =
      /"is_after_in_band_command"\s*:\s*true/.test(json) ||
      /"command"\s*:\s*"\s*warp_run_generator_command/.test(json);
    return { name, inBand };
  }
  function scan(socket, bytes, t) {
    let data = bytes;
    if (socket.carry) {
      data = new Uint8Array(socket.carry.length + bytes.length);
      data.set(socket.carry);
      data.set(bytes, socket.carry.length);
      socket.carry = null;
    }
    let pos = 0;
    for (;;) {
      const esc = data.indexOf(0x1b, pos);
      if (esc < 0) return;
      if (esc + 9 >= data.length) {
        socket.carry = data.slice(esc);
        return;
      }
      const start = hookStart(data, esc);
      if (!start) {
        pos = esc + 1;
        continue;
      }
      const end = hookEnd(data, esc + start.skip, start.end);
      if (!end) {
        if (data.length - esc > MAX_HOOK_BYTES) {
          pos = esc + 1;
          continue;
        }
        socket.carry = data.slice(esc);
        return;
      }
      const hook = parseHook(data.subarray(esc + start.skip, end.at));
      if (hook) socket.hooks.push({ ...hook, t });
      pos = end.at + end.length;
    }
  }

  // Counts each text in window.__benchWatch (set by a scenario, all the same length) in a socket's
  // output, to check what a shell's replay repeats
  const latin1 = new TextDecoder('latin1');
  function countWatched(socket, bytes) {
    const watch = window.__benchWatch;
    if (!watch?.length) return;
    const text = socket.watchTail + latin1.decode(bytes);
    for (const marker of watch) {
      for (let i = text.indexOf(marker); i >= 0; i = text.indexOf(marker, i + marker.length)) {
        socket.watched[marker] = (socket.watched[marker] ?? 0) + 1;
      }
    }
    socket.watchTail = text.slice(-(watch[0].length - 1));
  }

  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class extends NativeWebSocket {
    constructor(url, protocols) {
      super(url, protocols);
      // T3's host page also holds sockets for Warp's settings and its lease, which aren't a pane's.
      // A lease keeps when it opened and closed and each list it sent
      const pathname = new URL(url, location.href).pathname;
      if (pathname === '/api/warp/settings') return;
      if (pathname === '/api/warp/lease') {
        const lease = { created: now(), open: null, closed: null, sent: [] };
        this.__lease = lease;
        bench.leases.push(lease);
        this.addEventListener('open', () => (lease.open = now()));
        this.addEventListener('close', () => (lease.closed = now()));
        return;
      }
      const socket = {
        path: new URL(url).pathname,
        // The T3 thread the pane's shell is tagged with, from the host page's PTY URL
        thread: new URL(url).searchParams.get('thread'),
        // The browser tab whose layout lists it, from the same URL
        page: new URL(url).searchParams.get('page'),
        // The pane the socket asks the daemon for, and the shell a reconnect asks for
        pane: new URL(url).searchParams.get('pane'),
        session: new URL(url).searchParams.get('session'),
        created: now(),
        open: null,
        firstMessage: null,
        lastMessage: null,
        closed: null,
        rxBytes: 0,
        rxMessages: 0,
        txBytes: 0,
        control: [],
        hooks: [],
        carry: null,
        watched: {},
        watchTail: '',
      };
      this.__bench = socket;
      bench.sockets.push(socket);
      this.addEventListener('open', () => {
        socket.open = now();
      });
      this.addEventListener('close', () => {
        socket.closed = now();
      });
      this.addEventListener('message', (event) => {
        const t = now();
        socket.firstMessage ??= t;
        socket.lastMessage = t;
        socket.rxMessages++;
        const { data } = event;
        if (typeof data === 'string') {
          socket.control.push({ t, kind: data.slice(0, 12).replace(/[^a-z_]/gi, '') });
        } else if (data instanceof ArrayBuffer) {
          socket.rxBytes += data.byteLength;
          scan(socket, new Uint8Array(data), t);
          countWatched(socket, new Uint8Array(data));
        } else {
          socket.rxBytes += data.size;
          data.arrayBuffer().then((buffer) => {
            scan(socket, new Uint8Array(buffer), t);
            countWatched(socket, new Uint8Array(buffer));
            runWaiters();
          });
        }
        runWaiters();
      });
      runWaiters();
    }
    send(data) {
      if (this.__lease && typeof data === 'string' && data.startsWith('{"panes"')) {
        this.__lease.sent.push({ t: now(), panes: JSON.parse(data).panes });
      }
      if (this.__bench) this.__bench.txBytes += typeof data === 'string' ? data.length : (data.byteLength ?? data.size ?? 0);
      return super.send(data);
    }
  };

  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) bench.longTasks.push({ start: entry.startTime, duration: entry.duration });
    }).observe({ type: 'longtask', buffered: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        bench.longFrames.push({ start: entry.startTime, duration: entry.duration, blocking: entry.blockingDuration });
      }
    }).observe({ type: 'long-animation-frame', buffered: true });
  } catch {}

  // The frame clock costs a little CPU itself, so idle CPU is measured with it off
  let frameLoop = true;
  const tick = (t) => {
    bench.frameTimes.push(t);
    if (frameLoop) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // A frame callback asked for in an iframe's first, empty document is dropped when the host page
  // replaces that document. The window and its listeners stay, so the clock starts again there
  if (location.href === 'about:blank') {
    window.addEventListener('DOMContentLoaded', () => {
      if (frameLoop && location.href !== 'about:blank') requestAnimationFrame(tick);
    });
  }
  bench.setFrameLoop = (on) => {
    if (on && !frameLoop) requestAnimationFrame(tick);
    frameLoop = on;
  };

  window.addEventListener('keydown', () => bench.keyTimes.push(now()), true);

  /** For each key pressed after `since`, the time until the frame built in response was done:
   * the second frame callback after the key, so it is at most one refresh interval too long */
  bench.keyToFrame = (since = 0) =>
    bench.keyTimes
      .filter((key) => key >= since)
      .map((key) => {
        const first = bench.frameTimes.findIndex((t) => t > key);
        const done = bench.frameTimes[first + 1];
        return first < 0 || done === undefined ? null : done - key;
      })
      .filter((ms) => ms !== null);

  /** When the main thread last went busy after `since`: the end of the last long task or of
   * the last frame gap over 50 ms */
  bench.busyEnd = (since = 0) => {
    let end = since;
    for (const task of bench.longTasks) if (task.start >= since) end = Math.max(end, task.start + task.duration);
    for (let i = 1; i < bench.frameTimes.length; i++) {
      const t = bench.frameTimes[i];
      if (t >= since && t - bench.frameTimes[i - 1] > 50) end = Math.max(end, t);
    }
    return end;
  };

  const afterFrames = (value) =>
    new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve({ ...value, frame: now() }))),
    );

  /** Resolves with the first hook named `name` on socket `index` that arrived after `after`,
   * two frames later so the frame that drew it has been built */
  bench.waitHook = (index, name, after = 0, timeout = 120000) =>
    new Promise((resolve, reject) => {
      const check = () => {
        const hook = bench.sockets[index]?.hooks.find((h) => h.name === name && !h.inBand && h.t > after);
        if (!hook) return false;
        clearTimeout(timer);
        afterFrames(hook).then(resolve);
        return true;
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`no ${name} hook on socket ${index} after ${timeout} ms`));
      }, timeout);
      if (!check()) waiters.add(check);
    });

  const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? null;

  bench.snapshot = (since = 0) => {
    const tasks = bench.longTasks.filter((task) => task.start >= since);
    const frames = bench.longFrames.filter((frame) => frame.start >= since);
    const times = bench.frameTimes.filter((t) => t >= since);
    const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
    const sum = (list, key) => list.reduce((total, item) => total + item[key], 0);
    return {
      now: now(),
      timeOrigin: performance.timeOrigin,
      marks: { ...bench.marks },
      wasmBytes: bench.memory?.buffer.byteLength ?? null,
      jsHeap: performance.memory
        ? { used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize }
        : null,
      sockets: bench.sockets.map(({ carry, watchTail, ...socket }) => ({ ...socket, hooks: [...socket.hooks], watched: { ...socket.watched } })),
      longTasks: {
        count: tasks.length,
        total: sum(tasks, 'duration'),
        max: Math.max(0, ...tasks.map((task) => task.duration)),
      },
      longFrames: {
        count: frames.length,
        total: sum(frames, 'duration'),
        blocking: sum(frames, 'blocking'),
        max: Math.max(0, ...frames.map((frame) => frame.duration)),
      },
      frames: {
        count: times.length,
        median: percentile(gaps, 0.5),
        p95: percentile(gaps, 0.95),
        p99: percentile(gaps, 0.99),
        max: gaps[gaps.length - 1] ?? null,
        over50: gaps.filter((gap) => gap > 50).length,
        over100: gaps.filter((gap) => gap > 100).length,
      },
      resources: performance
        .getEntriesByType('resource')
        .filter((entry) => /warp(_bg\.wasm|\.js)(\?|$)/.test(entry.name))
        .map((entry) => ({
          name: new URL(entry.name).pathname.split('/').pop(),
          start: entry.startTime,
          responseStart: entry.responseStart,
          responseEnd: entry.responseEnd,
          transferSize: entry.transferSize,
          decodedBodySize: entry.decodedBodySize,
        })),
      screen: { dpr: devicePixelRatio, width: innerWidth, height: innerHeight },
    };
  };
})();
