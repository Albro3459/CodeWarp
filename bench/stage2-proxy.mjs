import http from 'node:http';
import { Transform } from 'node:stream';
import { localOrigin } from './stage2-isolation.mjs';

class SlowOutput extends Transform {
  constructor(settings, counters) {
    super({ highWaterMark: 16 * 1024 });
    this.settings = settings;
    this.counters = counters;
  }

  _transform(chunk, _encoding, done) {
    let offset = 0;
    const send = () => {
      if (this.destroyed) return;
      const rate = Date.now() < this.settings.until ? this.settings.bytesPerSecond : 0;
      const end = rate ? Math.min(chunk.length, offset + Math.max(1, Math.floor(rate / 20))) : chunk.length;
      const part = chunk.subarray(offset, end);
      this.push(part);
      this.counters.ptyDownstreamBytes += part.length;
      offset = end;
      const next = offset === chunk.length ? done : send;
      if (!rate) next();
      else this.timer = setTimeout(next, Math.max(1, Math.ceil(part.length * 1000 / rate)));
    };
    send();
  }

  _destroy(error, done) {
    clearTimeout(this.timer);
    done(error);
  }
}

export async function startProxy(targetOrigin, port = 0) {
  const target = new URL(localOrigin(targetOrigin));
  const sockets = new Set();
  const upgrades = new Set();
  const slow = { bytesPerSecond: 0, until: 0 };
  const counters = { httpRequests: 0, upgrades: 0, ptyDownstreamBytes: 0 };
  const server = http.createServer((request, response) => {
    counters.httpRequests++;
    const upstream = http.request({ hostname: target.hostname, port: target.port, method: request.method, path: request.url, headers: request.headers }, (reply) => {
      response.writeHead(reply.statusCode, reply.rawHeaders);
      reply.pipe(response);
      reply.on('error', () => response.destroy());
    });
    upstream.setTimeout(30000, () => upstream.destroy(new Error('upstream deadline')));
    upstream.on('error', () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.on('aborted', () => upstream.destroy());
    response.on('close', () => upstream.destroy());
    request.pipe(upstream);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (request, downstream, head) => {
    const isPty = new URL(request.url, target).pathname === '/api/warp/pty';
    const upstream = http.request({ hostname: target.hostname, port: target.port, method: request.method, path: request.url, headers: request.headers });
    upstream.setTimeout(10000, () => upstream.destroy(new Error('upgrade deadline')));
    upstream.on('upgrade', (reply, socket, upstreamHead) => {
      upstream.setTimeout(0);
      socket.setTimeout(0);
      counters.upgrades++;
      const entry = { downstream, upstream: socket, isPty };
      upgrades.add(entry);
      const slowOutput = isPty ? new SlowOutput(slow, counters) : null;
      const close = () => {
        upgrades.delete(entry);
        downstream.destroy();
        socket.destroy();
        slowOutput?.destroy();
      };
      downstream.on('close', close);
      socket.on('close', close);
      socket.on('error', close);
      downstream.on('error', close);
      downstream.write(`HTTP/1.1 101 Switching Protocols\r\n${reply.rawHeaders.reduce((lines, value, i, all) => i % 2 ? lines : `${lines}${value}: ${all[i + 1]}\r\n`, '')}\r\n`);
      if (head.length) socket.write(head);
      if (slowOutput) {
        slowOutput.on('error', close);
        slowOutput.pipe(downstream);
        if (upstreamHead.length) slowOutput.write(upstreamHead);
        socket.pipe(slowOutput);
      } else {
        if (upstreamHead.length) downstream.write(upstreamHead);
        socket.pipe(downstream);
      }
      downstream.pipe(socket);
    });
    upstream.on('response', (reply) => {
      downstream.write(`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage}\r\nConnection: close\r\n\r\n`);
      reply.pipe(downstream);
    });
    upstream.on('error', () => downstream.destroy());
    downstream.on('error', () => upstream.destroy());
    downstream.on('close', () => upstream.destroy());
    upstream.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    counters,
    slow(bytesPerSecond, durationMs) {
      if (!Number.isInteger(bytesPerSecond) || bytesPerSecond < 0 || bytesPerSecond > 1024 * 1024 || !Number.isInteger(durationMs) || durationMs < 0 || durationMs > 120000) throw new Error('slow output needs 0..1048576 bytes/s and 0..120000 ms');
      Object.assign(slow, { bytesPerSecond, until: Date.now() + durationMs });
    },
    disconnect(ptyOnly = false) {
      for (const entry of upgrades) if (!ptyOnly || entry.isPty) entry.downstream.destroy();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      for (const entry of upgrades) entry.upstream.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
